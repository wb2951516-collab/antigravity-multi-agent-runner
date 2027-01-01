import fs from 'node:fs';
import path from 'node:path';
import { EXIT_GUARDRAIL, EXIT_OK, EXIT_QUOTA, EXIT_TIMEOUT } from './errors.js';
import { buildExecutorInvocation } from './config.js';
import {
  diffLinkedEnvSnapshots,
  ensureInfoExclude,
  getDiffForPaths,
  getDiffStatIncludingNew,
  getWorktreeChangeStatuses,
  getWorktreeChangedFiles,
  snapshotLinkedEnv,
  snapshotRefs,
  snapshotStatus,
} from './git.js';
import { checkScope } from './glob.js';
import { detectGateLoosening, evaluateGuardrails, evaluateMainRepo } from './guardrails.js';
import { detectQuotaExhaustion, parseExecutorOutput } from './parser.js';
import { runCommandWithTimeout, runShellTest } from './process.js';
import { renderReportMarkdown } from './report.js';
import {
  getAttemptPaths,
  getTaskPaths,
  listAllTasks,
  readMergeLog,
  writeRunJson,
  writeVerifiedZCodeFingerprint,
} from './state.js';
import {
  collectZCodeFingerprint,
  detectResumeFailure,
  inspectZCodeActualRoute,
  prepareZCodeLeanWorkspace,
  prepareZCodeModelOverride,
  resolveBasePersonalConfigPath,
} from './zcode.js';
import { ZCodeObserver, formatDurationCompact } from './zcode_observer.js';

export function renderWorkerRulesMarkdown({ worktreeLinks = [] } = {}) {
  const linksText =
    Array.isArray(worktreeLinks) && worktreeLinks.length > 0
      ? worktreeLinks.join(', ')
      : '(none configured)';
  return [
    '# AMR Worker Rules (Mandatory)',
    '',
    '1. Read `.amr/TASK_SPEC.md` first; edit ONLY files inside `allowed_paths`.',
    '2. Batch independent file reads (`Read`) in parallel instead of serial 1-by-1 calls to minimize round-trips and latency.',
    '3. Never run `git commit`; never launch persistent background processes (`runInBackground=true`, dev servers, or watchers).',
    '4. Never weaken tests: do NOT delete test files, add `skip`/`xfail`/`.only`/`.todo`, or modify test configs unless explicitly required by the spec.',
    `5. Keep shared linked directories strictly read-only (never install/upgrade packages): ${linksText}.`,
    '6. Finish by running the spec `test` command and concisely reporting changed files and test results.',
    '',
  ].join('\n');
}

export function buildShortPrompt(feedbackIndex = 0) {
  const base =
    '阅读 .amr/WORKER_RULES.md 与 .amr/TASK_SPEC.md 并严格执行；只修改 allowed_paths 内的文件；不要提交；不要启动不会自行退出的后台常驻进程。';
  if (feedbackIndex > 0) {
    return `${base}阅读 .amr/FEEDBACK-${feedbackIndex}.md 并修正。`;
  }
  return base;
}

export async function executeAttempt({
  repoRoot,
  config,
  spec,
  runState,
  executorName,
  attemptNumber,
  feedbackIndex = 0,
  sessionIdForResume = null,
  sessionResumeSource = null,
  forceNewSessionReason = null,
}) {
  const taskPaths = getTaskPaths(repoRoot, spec.id);
  const attemptPaths = getAttemptPaths(repoRoot, spec.id, attemptNumber);
  fs.mkdirSync(attemptPaths.dir, { recursive: true });

  // 统一下发极简执行端纪律文件到隔离 worktree/.amr/WORKER_RULES.md（随 .amr/ 自动被 exclude）
  const wtAmrDir = path.join(runState.worktreePath, '.amr');
  fs.mkdirSync(wtAmrDir, { recursive: true });
  fs.writeFileSync(
    path.join(wtAmrDir, 'WORKER_RULES.md'),
    renderWorkerRulesMarkdown({ worktreeLinks: runState.worktreeLinks || [] }),
    'utf8'
  );

  const prompt = buildShortPrompt(feedbackIndex);
  const specOptions = {
    toolsearch_mode: spec.toolsearch_mode,
    workflow_mode: spec.workflow_mode,
    lean_headless: spec.lean_headless,
    keep_plugins: spec.keep_plugins,
  };
  let invocation = buildExecutorInvocation(config, executorName, {
    prompt,
    cwd: runState.worktreePath,
    sessionId: sessionIdForResume,
    forceNewSessionReason,
    specOptions,
  });
  if (invocation.resumed && sessionResumeSource && sessionResumeSource !== 'run.json') {
    invocation.sessionReason = `${invocation.sessionReason}（来源: ${sessionResumeSource}）`;
  }

  const effectiveIgnoredArtifacts = [...invocation.ignoredArtifacts];
  if (invocation.cliName === 'zcode' && invocation.leanHeadless && !effectiveIgnoredArtifacts.includes('.zcode/')) {
    effectiveIgnoredArtifacts.push('.zcode/');
  }
  const linkExcludes = Array.isArray(runState.worktreeLinkExcludes)
    ? runState.worktreeLinkExcludes
    : (runState.worktreeLinks || []).flatMap((p) => [p, `${p}/`]);
  for (const pat of linkExcludes) {
    if (!effectiveIgnoredArtifacts.includes(pat)) {
      effectiveIgnoredArtifacts.push(pat);
    }
  }

  // 确保 .amr/ 与该 CLI 声明的副产物目录写入仓库共享的 info/exclude
  ensureInfoExclude(repoRoot, '.amr/');
  for (const pat of effectiveIgnoredArtifacts) {
    ensureInfoExclude(repoRoot, pat);
  }

  // 主仓库执行前快照 & worktree 执行前快照 & 共享联接目录只读基线指纹
  const beforeRefs = snapshotRefs(repoRoot);
  const beforeStatus = snapshotStatus(repoRoot);
  const beforeLinkedEnv = snapshotLinkedEnv(repoRoot, runState.worktreeLinks || []);
  const wtStatusBeforeExec = snapshotStatus(runState.worktreePath);

  // 标记运行中状态并落盘
  runState.lifecycle = 'RUNNING';
  runState.executor = executorName;
  runState.updatedAt = new Date().toISOString();
  writeRunJson(repoRoot, spec.id, runState);

  // 若档位声明了 zcode_model，则在临时目录生成覆写快照，原文件零改动
  const execEnv = { ...invocation.env };
  let cleanupZCodeOverride = () => {};
  let cleanupLeanWorkspace = () => {};
  let leanNote = null;
  if (invocation.zcodeModel) {
    const basePersonalConfigPath = resolveBasePersonalConfigPath(execEnv);
    const ov = prepareZCodeModelOverride({
      zcodeModel: invocation.zcodeModel,
      basePersonalConfigPath,
    });
    if (ov.overridePath) {
      execEnv.ZCODE_PERSONAL_PROVIDER_CONFIG_FILE = ov.overridePath;
      cleanupZCodeOverride = ov.cleanup;
    }
  }
  if (invocation.cliName === 'zcode' && invocation.leanHeadless) {
    const lean = await prepareZCodeLeanWorkspace({
      cmdArray: invocation.cliCfg.cmd,
      worktreePath: runState.worktreePath,
      keepPlugins: invocation.keepPlugins,
      env: execEnv,
    });
    cleanupLeanWorkspace = lean.cleanup;
    const keptText = lean.keptPlugins.length > 0 ? `，白名单保留 [${lean.keptPlugins.join(', ')}]` : '';
    leanNote = `无头精简模式: 已在隔离 worktree 临时禁用 ${lean.disabledPlugins.length} 个插件${keptText}`;
  }

  // 解析硬超时上限：任务书 > 配置 > ZCode 默认 0（不设硬上限，等其跑完再介入）/ 其他 CLI 沿用 timeout_sec
  const resolvedMaxTimeoutSec =
    spec.max_timeout_sec !== null && spec.max_timeout_sec !== undefined
      ? spec.max_timeout_sec
      : invocation.maxTimeoutSec !== null && invocation.maxTimeoutSec !== undefined
        ? invocation.maxTimeoutSec
        : invocation.cliName === 'zcode'
          ? 0
          : spec.timeout_sec;

  // 为 ZCode 采集 CLI 版本指纹
  let zcodeFingerprint = null;
  let zcodeLogDir = undefined;
  let bindTimeoutMs = 60_000;
  const quietProgress = process.env.AMR_QUIET_PROGRESS === '1';
  if (invocation.cliName === 'zcode') {
    zcodeFingerprint = await collectZCodeFingerprint({
      cmdArray: invocation.cliCfg.cmd,
      env: execEnv,
      cwd: runState.worktreePath,
    });
    zcodeLogDir = execEnv.ZCODE_LOG_DIR || process.env.ZCODE_LOG_DIR || undefined;
    const rawBindTimeout = Number(execEnv.AMR_OBSERVER_BIND_TIMEOUT_MS || process.env.AMR_OBSERVER_BIND_TIMEOUT_MS);
    bindTimeoutMs = Number.isFinite(rawBindTimeout) && rawBindTimeout > 0 ? rawBindTimeout : 60_000;
  }

  const runExecutorOnce = async (curInvocation, curSessionHint, preNote = null) => {
    let observer = null;
    let lastHeartbeatMs = Date.now();
    if (curInvocation.cliName === 'zcode') {
      observer = new ZCodeObserver({
        worktreePath: runState.worktreePath,
        ...(zcodeLogDir ? { logDir: zcodeLogDir } : {}),
        progressPath: taskPaths.progressPath,
        timelinePath: taskPaths.timelinePath,
        sessionIdHint: curInvocation.resumed ? curSessionHint : null,
        bindTimeoutMs,
        getChangedFilesCount: () => {
          try {
            return getWorktreeChangedFiles(runState.worktreePath, runState.baseSha).length;
          } catch {
            return 0;
          }
        },
        onEventLine: (line) => {
          if (!quietProgress) {
            process.stderr.write(`${line}\n`);
          }
        },
      });
      if (preNote) {
        observer.recordNote(preNote);
      }
      const capNote =
        resolvedMaxTimeoutSec === 0
          ? `软观察点 ${spec.timeout_sec}s，max_timeout_sec=0（不设硬上限，等待模型自然完成）`
          : `软观察点 ${spec.timeout_sec}s，硬上限 ${resolvedMaxTimeoutSec}s`;
      observer.recordNote(`启动执行端 ${executorName} (${capNote})`);
    }

    const res = await runCommandWithTimeout({
      cmd: curInvocation.cmd,
      args: curInvocation.args,
      cwd: runState.worktreePath,
      env: execEnv,
      timeoutSec: spec.timeout_sec,
      maxTimeoutSec: resolvedMaxTimeoutSec,
      softExtendSec: 300,
      pollIntervalMs: 2000,
      logFile: attemptPaths.rawLogPath,
      onTick: observer
        ? () => {
            const nowMs = Date.now();
            const snap = observer.poll(nowMs);
            // 长思考期间每 120 秒输出一次轻量心跳，确认进程仍在推进
            if (snap.phase === 'thinking' && nowMs - lastHeartbeatMs >= 120_000) {
              lastHeartbeatMs = nowMs;
              observer.recordNote(
                `心跳: iter=${snap.iteration} 深度思考中 (本轮已 ${formatDurationCompact(snap.currentCallElapsedSec)}，已改 ${snap.changedFilesCount} 个文件)`,
                nowMs
              );
            }
          }
        : null,
      shouldExtend: observer
        ? ({ elapsedSec }) => {
            const nowMs = Date.now();
            const snap = observer.poll(nowMs);
            if (snap.observerBlind) {
              const reason = `OBSERVER_BLIND（已运行 ${formatDurationCompact(elapsedSec)}），退回只等不杀模式`;
              observer.recordExtension(reason, nowMs);
              return { extend: true, reason };
            }
            if (resolvedMaxTimeoutSec === 0) {
              const reason = `已运行 ${formatDurationCompact(elapsedSec)}，当前阶段=${snap.phase} (iter=${snap.iteration})，max_timeout_sec=0 继续等待完成`;
              observer.recordExtension(reason, nowMs);
              return { extend: true, reason };
            }
            if (observer.isActive(nowMs)) {
              const reason = `当前仍活跃 (${snap.phase}, iter=${snap.iteration})，自动顺延`;
              observer.recordExtension(reason, nowMs);
              return { extend: true, reason };
            }
            return { extend: false };
          }
        : null,
      shouldFinishEarly: observer
        ? () => {
            const nowMs = Date.now();
            const snap = observer.poll(nowMs);
            if (snap.observerBlind) {
              return { finish: false };
            }
            if (observer.isTurnCompletedStuck(nowMs, 15_000)) {
              const reason = 'ZCode 已完成 turn.completed，但进程滞留超 15 秒（疑似后台子进程未释放），自动回收并继续验收';
              observer.recordNote(reason, nowMs);
              return { finish: true, reason };
            }
            return { finish: false };
          }
        : null,
    });

    const summary = observer ? observer.poll(Date.now()) : null;
    return { execRes: res, observerSummary: summary };
  };

  // 执行无头 CLI（若续跑 --resume 明确失败，自动原地回退为新会话重试一次并写明原因）
  let execRes;
  let observerSummary = null;
  let effectiveForceNewReason = forceNewSessionReason;
  try {
    const firstRun = await runExecutorOnce(invocation, sessionIdForResume, leanNote);
    execRes = firstRun.execRes;
    observerSummary = firstRun.observerSummary;

    if (invocation.resumed && execRes.exitCode !== 0 && !execRes.timedOut) {
      const firstTraceErr = observerSummary?.errorText || '';
      const firstQuota = detectQuotaExhaustion({
        stdout: execRes.stdout,
        stderr: execRes.stderr,
        exitCode: execRes.exitCode,
        zcodeTraceError: firstTraceErr,
      });
      const wtStatusAfterFirst = snapshotStatus(runState.worktreePath);
      const hadNewFileChanges = JSON.stringify(wtStatusAfterFirst) !== JSON.stringify(wtStatusBeforeExec);
      const resumeCheck = detectResumeFailure({
        stdout: execRes.stdout,
        stderr: execRes.stderr,
        exitCode: execRes.exitCode,
        zcodeTraceError: firstTraceErr,
        durationSec: execRes.durationSec,
        modelCallsStarted: observerSummary ? observerSummary.modelCallsStarted : 0,
        hadNewFileChanges,
        isQuotaExhausted: firstQuota.isQuotaExhausted,
      });

      if (resumeCheck.isResumeFailure) {
        const fallbackReason = `续接会话 ${sessionIdForResume} 失败（${resumeCheck.reason}），已自动回退为新会话`;
        effectiveForceNewReason = fallbackReason;
        invocation = buildExecutorInvocation(config, executorName, {
          prompt,
          cwd: runState.worktreePath,
          sessionId: null,
          forceNewSessionReason: fallbackReason,
          specOptions,
        });
        const fallbackRun = await runExecutorOnce(invocation, null, fallbackReason);
        execRes = fallbackRun.execRes;
        observerSummary = fallbackRun.observerSummary;
      }
    }
  } finally {
    cleanupLeanWorkspace();
    cleanupZCodeOverride();
  }

  // 归档 progress.json / timeline.log
  if (observerSummary) {
    if (fs.existsSync(taskPaths.progressPath)) {
      fs.copyFileSync(taskPaths.progressPath, attemptPaths.progressPath);
    }
    if (fs.existsSync(taskPaths.timelinePath)) {
      fs.copyFileSync(taskPaths.timelinePath, attemptPaths.timelinePath);
    }
  }

  // 复制最新 raw.log 到顶层
  if (fs.existsSync(attemptPaths.rawLogPath)) {
    fs.copyFileSync(attemptPaths.rawLogPath, taskPaths.rawLogPath);
  }

  // 解析输出：session id + traceId + 最终回复（若 stdout 因超时/自动收口为空，从观测器自动回填）
  const parsed = parseExecutorOutput(execRes.stdout, invocation.cliCfg, execRes.stderr);
  const effectiveSessionId =
    parsed.sessionId ||
    observerSummary?.sessionId ||
    (!effectiveForceNewReason && invocation.resumed && sessionIdForResume ? sessionIdForResume : null);
  const effectiveTraceId = parsed.traceId || observerSummary?.traceId || null;

  // ZCode 实际命中模型回查（防静默 fallback 烧错额度池）
  let actualModel = null;
  let zcodeTraceError = observerSummary?.errorText || '';
  if (invocation.cliName === 'zcode') {
    if (observerSummary?.providerId && observerSummary?.modelId) {
      actualModel = {
        providerId: observerSummary.providerId,
        modelId: observerSummary.modelId,
      };
    }
    if ((!actualModel || !zcodeTraceError) && (effectiveTraceId || effectiveSessionId)) {
      const route = inspectZCodeActualRoute({
        traceId: effectiveTraceId,
        sessionId: effectiveSessionId,
        ...(zcodeLogDir ? { logDir: zcodeLogDir } : {}),
      });
      if (!actualModel && route.providerId && route.modelId) {
        actualModel = { providerId: route.providerId, modelId: route.modelId };
      }
      if (!zcodeTraceError && route.errorText) {
        zcodeTraceError = route.errorText;
      }
    }
  }

  let effectiveFinalReply = parsed.finalReply;
  if (!effectiveFinalReply && execRes.completedGracefullyAfterTurn) {
    effectiveFinalReply =
      '(ZCode 已完成 turn.completed，但因残留子进程滞留被 amr 自动回收；stdout 未刷新，请结合 CHANGED、EXECUTION TIMELINE 与测试结果审核)';
  }

  // 额度耗尽 / 限流确定性检测
  const quotaBase = detectQuotaExhaustion({
    stdout: execRes.stdout,
    stderr: execRes.stderr,
    exitCode: execRes.exitCode,
    zcodeTraceError,
  });
  const quota = {
    ...quotaBase,
    fallbackExecutor: invocation.onQuotaFallback || null,
  };

  // worktree 改动文件（包含新文件、删除、以及若执行端擅自提交的文件）
  const changedFiles = getWorktreeChangedFiles(runState.worktreePath, runState.baseSha);
  const scopePreview = checkScope(changedFiles, spec.allowed_paths, effectiveIgnoredArtifacts);

  // 结果导向：只要未触发额度暂停，且（进程正常结束 或 allowed_paths 内存在改动），即执行 spec.test
  let testResult = null;
  const shouldRunTest =
    Boolean(spec.test.command) &&
    !quota.isQuotaExhausted &&
    ((execRes.exitCode === 0 && !execRes.timedOut) || scopePreview.inScope.length > 0);
  if (shouldRunTest) {
    const tr = await runShellTest(spec.test.command, runState.worktreePath, spec.timeout_sec);
    const combinedOutput = [tr.stdout, tr.stderr].filter(Boolean).join('\n');
    testResult = {
      exitCode: tr.exitCode,
      timedOut: tr.timedOut,
      durationSec: tr.durationSec,
      output: combinedOutput,
    };
  }

  // 主仓库执行后快照与校验（§12-1）
  const afterRefs = snapshotRefs(repoRoot);
  const afterStatus = snapshotStatus(repoRoot);
  const afterLinkedEnv = snapshotLinkedEnv(repoRoot, runState.worktreeLinks || []);
  const linkedEnvWarnings = diffLinkedEnvSnapshots(beforeLinkedEnv, afterLinkedEnv);
  const mergeLog = readMergeLog(repoRoot);
  const knownTaskIds = new Set(listAllTasks(repoRoot).map((t) => t.id));
  knownTaskIds.add(spec.id);

  const mainRepo = evaluateMainRepo({
    beforeRefs,
    afterRefs,
    beforeStatus,
    afterStatus,
    mergeLog,
    knownTaskIds,
  });
  if (linkedEnvWarnings.length > 0) {
    mainRepo.workspaceWarnings = [...mainRepo.workspaceWarnings, ...linkedEnvWarnings];
  }

  // 门禁放松确定性扫描（删除测试文件 / 新增 skip·xfail·only / 修改测试配置）
  const fullDiffText = getDiffForPaths(runState.worktreePath, [], runState.baseSha);
  const worktreeStatusEntries = getWorktreeChangeStatuses(runState.worktreePath, runState.baseSha);
  const gateCheck = detectGateLoosening({
    diffText: fullDiffText,
    statusEntries: worktreeStatusEntries,
  });

  // 护栏综合判定
  const expectedModel = invocation.zcodeModel
    ? { providerId: invocation.zcodeModel.providerId, modelId: invocation.zcodeModel.modelId }
    : null;

  const guardrails = evaluateGuardrails({
    changedFiles,
    allowedPaths: spec.allowed_paths,
    ignoredArtifacts: effectiveIgnoredArtifacts,
    mainRepo,
    executorExitCode: execRes.exitCode,
    timedOut: execRes.timedOut,
    durationSec: execRes.durationSec,
    timeoutSec: spec.timeout_sec,
    maxTimeoutSec: resolvedMaxTimeoutSec,
    extensionsCount: execRes.extensionsCount || 0,
    completedGracefullyAfterTurn: Boolean(execRes.completedGracefullyAfterTurn),
    testSpec: spec.test,
    testResult,
    baselineTest: runState.baselineTest || null,
    gateCheck,
    expectedModel,
    actualModel,
    quota,
  });

  // 变更统计（先 git add -N 纳入新文件）
  const diffStat = getDiffStatIncludingNew(runState.worktreePath, runState.baseSha);

  const sessionInfo = {
    id: effectiveSessionId,
    resumed: invocation.resumed,
    reason: invocation.sessionReason,
  };

  const modelInfo = expectedModel || actualModel ? { expected: expectedModel, actual: actualModel } : null;

  const telemetry = observerSummary
    ? {
        phase: observerSummary.phase,
        matchedEventCount: observerSummary.matchedEventCount || 0,
        observerBlind: Boolean(observerSummary.observerBlind),
        observerBlindReason: observerSummary.observerBlindReason || null,
        iteration: observerSummary.iteration,
        modelCallsStarted: observerSummary.modelCallsStarted,
        modelCallsCompleted: observerSummary.modelCallsCompleted,
        maxModelCallSec: observerSummary.maxModelCallSec,
        toolCallCount: observerSummary.toolCallCount,
        avgToolsPerCall: observerSummary.avgToolsPerCall ?? null,
        activeToolName: observerSummary.activeToolName,
        totalTokens: observerSummary.totalTokens,
        totalInputTokens: observerSummary.totalInputTokens ?? 0,
        totalCacheReadTokens: observerSummary.totalCacheReadTokens ?? 0,
        totalUncachedInputTokens: observerSummary.totalUncachedInputTokens ?? 0,
        cacheHitPct: observerSummary.cacheHitPct ?? null,
        peakInputTokens: observerSummary.peakInputTokens ?? 0,
        totalOutputTokens: observerSummary.totalOutputTokens ?? 0,
        totalReasoningChars: observerSummary.totalReasoningChars,
        mcpServerCount: observerSummary.mcpServerCount,
        mcpToolCount: observerSummary.mcpToolCount,
        leanHeadless: invocation.leanHeadless,
        toolsearchMode: invocation.toolsearchMode,
        workflowMode: invocation.workflowMode,
        usedBackgroundBash: observerSummary.usedBackgroundBash,
        turnCompleted: observerSummary.turnCompleted,
        extensionsCount: execRes.extensionsCount || 0,
        completedGracefullyAfterTurn: Boolean(execRes.completedGracefullyAfterTurn),
      }
    : null;

  let cliFingerprint = null;
  if (zcodeFingerprint) {
    const observerVerified = Boolean(
      observerSummary && !observerSummary.observerBlind && (observerSummary.matchedEventCount || 0) > 0
    );
    cliFingerprint = {
      cli: invocation.cliName,
      entryPath: zcodeFingerprint.entryPath,
      sha256: zcodeFingerprint.sha256,
      cliVersion: zcodeFingerprint.cliVersion,
      observerVerified,
    };
    if (observerVerified && zcodeFingerprint.sha256) {
      writeVerifiedZCodeFingerprint({
        entryPath: zcodeFingerprint.entryPath,
        sha256: zcodeFingerprint.sha256,
        cliVersion: zcodeFingerprint.cliVersion,
        verifiedAt: new Date().toISOString(),
        taskId: spec.id,
      });
    }
  }

  const reportData = {
    taskId: spec.id,
    executor: executorName,
    attempt: attemptNumber,
    status: guardrails.status,
    checks: guardrails.checks,
    baselineTest: runState.baselineTest || null,
    inScope: guardrails.inScope,
    outOfScope: guardrails.outOfScope,
    ignoredFiles: guardrails.ignoredFiles,
    unauthorizedRefs: guardrails.unauthorizedRefs,
    workspaceWarnings: guardrails.workspaceWarnings,
    diffStat,
    testFailureTail: guardrails.testFailureTail,
    finalReply: effectiveFinalReply,
    session: sessionInfo,
    modelInfo,
    quota: quota.isQuotaExhausted ? quota : null,
    telemetry,
  };

  const reportMd = renderReportMarkdown(reportData);
  fs.writeFileSync(attemptPaths.reportPath, reportMd, 'utf8');
  fs.writeFileSync(taskPaths.reportPath, reportMd, 'utf8');

  const isQuotaPaused = guardrails.status === 'PAUSED_QUOTA';
  const attemptRecord = {
    attempt: attemptNumber,
    executor: executorName,
    cli: invocation.cliName,
    startedAt: runState.updatedAt,
    finishedAt: new Date().toISOString(),
    exitCode: execRes.exitCode,
    timedOut: execRes.timedOut,
    completedGracefullyAfterTurn: Boolean(execRes.completedGracefullyAfterTurn),
    extensionsCount: execRes.extensionsCount || 0,
    quotaPaused: isQuotaPaused,
    durationSec: execRes.durationSec,
    testExitCode: testResult ? testResult.exitCode : null,
    testTimedOut: testResult ? testResult.timedOut : false,
    status: guardrails.status,
    checks: guardrails.checks,
    outOfScope: guardrails.outOfScope,
    unauthorizedRefs: guardrails.unauthorizedRefs,
    workspaceWarnings: guardrails.workspaceWarnings,
    session: sessionInfo,
    modelInfo,
    quota: quota.isQuotaExhausted ? quota : null,
    telemetry,
    cliFingerprint,
    mainRepoSnapshot: {
      beforeRefs,
      afterRefs,
      beforeStatus,
      afterStatus,
    },
  };

  runState.lifecycle = 'ACTIVE';
  runState.status = guardrails.status;
  runState.executor = executorName;
  runState.cli = invocation.cliName;
  runState.ignoredArtifacts = effectiveIgnoredArtifacts;
  runState.sessionId = effectiveSessionId;
  runState.sessionResumed = invocation.resumed;
  runState.sessionReason = invocation.sessionReason;
  if (cliFingerprint) {
    runState.cliFingerprint = cliFingerprint;
  }
  runState.latestReport = reportData;
  runState.attempts.push(attemptRecord);
  runState.updatedAt = new Date().toISOString();

  writeRunJson(repoRoot, spec.id, runState);

  let exitCode = EXIT_OK;
  if (
    guardrails.status === 'PASS' ||
    guardrails.status === 'PASS_RECOVERED' ||
    guardrails.status === 'UNVERIFIED'
  ) {
    exitCode = EXIT_OK;
  } else if (isQuotaPaused) {
    exitCode = EXIT_QUOTA;
  } else if (execRes.timedOut || testResult?.timedOut) {
    exitCode = EXIT_TIMEOUT;
  } else if (guardrails.status === 'FAIL') {
    exitCode = EXIT_GUARDRAIL;
  }

  return { exitCode, reportMd, reportData, runState };
}
