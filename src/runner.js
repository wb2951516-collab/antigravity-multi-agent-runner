import fs from 'node:fs';
import path from 'node:path';
import { EXIT_GUARDRAIL, EXIT_OK, EXIT_QUOTA, EXIT_TIMEOUT } from './errors.js';
import { buildExecutorInvocation } from './config.js';
import {
  ensureInfoExclude,
  getDiffStatIncludingNew,
  getWorktreeChangedFiles,
  snapshotRefs,
  snapshotStatus,
} from './git.js';
import { evaluateGuardrails, evaluateMainRepo } from './guardrails.js';
import { detectQuotaExhaustion, parseExecutorOutput } from './parser.js';
import { runCommandWithTimeout, runShellTest } from './process.js';
import { renderReportMarkdown } from './report.js';
import {
  getAttemptPaths,
  getTaskPaths,
  listAllTasks,
  readMergeLog,
  writeRunJson,
} from './state.js';
import {
  inspectZCodeActualRoute,
  prepareZCodeModelOverride,
  resolveBasePersonalConfigPath,
} from './zcode.js';

export function buildShortPrompt(feedbackIndex = 0) {
  const base = '阅读 .amr/TASK_SPEC.md 并严格执行；只修改 allowed_paths 内的文件；不要提交。';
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
  forceNewSessionReason = null,
}) {
  const taskPaths = getTaskPaths(repoRoot, spec.id);
  const attemptPaths = getAttemptPaths(repoRoot, spec.id, attemptNumber);
  fs.mkdirSync(attemptPaths.dir, { recursive: true });

  const prompt = buildShortPrompt(feedbackIndex);
  const invocation = buildExecutorInvocation(config, executorName, {
    prompt,
    cwd: runState.worktreePath,
    sessionId: sessionIdForResume,
    forceNewSessionReason,
  });

  // 确保 .amr/ 与该 CLI 声明的副产物目录写入仓库共享的 info/exclude
  ensureInfoExclude(repoRoot, '.amr/');
  for (const pat of invocation.ignoredArtifacts) {
    ensureInfoExclude(repoRoot, pat);
  }

  // 主仓库执行前快照
  const beforeRefs = snapshotRefs(repoRoot);
  const beforeStatus = snapshotStatus(repoRoot);

  // 标记运行中状态并落盘
  runState.lifecycle = 'RUNNING';
  runState.executor = executorName;
  runState.updatedAt = new Date().toISOString();
  writeRunJson(repoRoot, spec.id, runState);

  // 若档位声明了 zcode_model，则在临时目录生成覆写快照，原文件零改动
  const execEnv = { ...invocation.env };
  let cleanupZCodeOverride = () => {};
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

  // 执行无头 CLI
  let execRes;
  try {
    execRes = await runCommandWithTimeout({
      cmd: invocation.cmd,
      args: invocation.args,
      cwd: runState.worktreePath,
      env: execEnv,
      timeoutSec: spec.timeout_sec,
      logFile: attemptPaths.rawLogPath,
    });
  } finally {
    cleanupZCodeOverride();
  }

  // 复制最新 raw.log 到顶层
  if (fs.existsSync(attemptPaths.rawLogPath)) {
    fs.copyFileSync(attemptPaths.rawLogPath, taskPaths.rawLogPath);
  }

  // 解析输出：session id + traceId + 最终回复
  const parsed = parseExecutorOutput(execRes.stdout, invocation.cliCfg, execRes.stderr);
  const effectiveSessionId =
    parsed.sessionId || (!forceNewSessionReason && sessionIdForResume ? sessionIdForResume : null);

  // ZCode 实际命中模型回查（防静默 fallback 烧错额度池）
  let actualModel = null;
  let zcodeTraceError = '';
  if (invocation.cliName === 'zcode' && (parsed.traceId || effectiveSessionId)) {
    const route = inspectZCodeActualRoute({
      traceId: parsed.traceId,
      sessionId: effectiveSessionId,
    });
    if (route.providerId && route.modelId) {
      actualModel = { providerId: route.providerId, modelId: route.modelId };
    }
    zcodeTraceError = route.errorText || '';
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

  // 运行测试命令（若已配置且执行端未失败/未超时）
  let testResult = null;
  if (spec.test.command && execRes.exitCode === 0 && !execRes.timedOut) {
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

  // 护栏综合判定
  const expectedModel = invocation.zcodeModel
    ? { providerId: invocation.zcodeModel.providerId, modelId: invocation.zcodeModel.modelId }
    : null;

  const guardrails = evaluateGuardrails({
    changedFiles,
    allowedPaths: spec.allowed_paths,
    ignoredArtifacts: invocation.ignoredArtifacts,
    mainRepo,
    executorExitCode: execRes.exitCode,
    timedOut: execRes.timedOut,
    durationSec: execRes.durationSec,
    timeoutSec: spec.timeout_sec,
    testSpec: spec.test,
    testResult,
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

  const reportData = {
    taskId: spec.id,
    executor: executorName,
    attempt: attemptNumber,
    status: guardrails.status,
    checks: guardrails.checks,
    inScope: guardrails.inScope,
    outOfScope: guardrails.outOfScope,
    ignoredFiles: guardrails.ignoredFiles,
    unauthorizedRefs: guardrails.unauthorizedRefs,
    workspaceWarnings: guardrails.workspaceWarnings,
    diffStat,
    testFailureTail: guardrails.testFailureTail,
    finalReply: parsed.finalReply,
    session: sessionInfo,
    modelInfo,
    quota: quota.isQuotaExhausted ? quota : null,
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
  runState.ignoredArtifacts = invocation.ignoredArtifacts;
  runState.sessionId = effectiveSessionId;
  runState.sessionResumed = invocation.resumed;
  runState.sessionReason = invocation.sessionReason;
  runState.latestReport = reportData;
  runState.attempts.push(attemptRecord);
  runState.updatedAt = new Date().toISOString();

  writeRunJson(repoRoot, spec.id, runState);

  let exitCode = EXIT_OK;
  if (execRes.timedOut || testResult?.timedOut) {
    exitCode = EXIT_TIMEOUT;
  } else if (isQuotaPaused) {
    exitCode = EXIT_QUOTA;
  } else if (guardrails.status === 'FAIL') {
    exitCode = EXIT_GUARDRAIL;
  }

  return { exitCode, reportMd, reportData, runState };
}
