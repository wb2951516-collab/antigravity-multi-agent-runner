import fs from 'node:fs';
import { AmrError, EXIT_GUARDRAIL, EXIT_OK, EXIT_TIMEOUT, EXIT_VALIDATION } from '../errors.js';
import {
  getCurrentBranch,
  getHeadSha,
  getRepoRoot,
  getWorktreeChangedFiles,
  isWorkingTreeClean,
  removeWorktreeAndBranch,
  runGit,
} from '../git.js';
import { checkScope } from '../glob.js';
import { extractTailLines } from '../guardrails.js';
import { MIN_TEST_TIMEOUT_SEC, runShellTest } from '../process.js';
import {
  acquireMergeLock,
  appendMergeLog,
  readRunJson,
  releaseMergeLock,
  writeRunJson,
} from '../state.js';

export async function cmdMerge(taskId, options, cwd = process.cwd()) {
  if (!taskId) {
    throw new AmrError('缺少必填参数 <id>（用法：amr merge <id> [--ack-gate <reason>] [--force]）', EXIT_VALIDATION);
  }

  const repoRoot = getRepoRoot(cwd);
  const runState = readRunJson(repoRoot, taskId);
  if (!runState) {
    throw new AmrError(`未找到任务 "${taskId}"`, EXIT_VALIDATION);
  }
  if (runState.lifecycle === 'MERGED') {
    throw new AmrError(`任务 "${taskId}" 已合并，无需重复操作`, EXIT_VALIDATION);
  }
  if (runState.lifecycle === 'DISCARDED') {
    throw new AmrError(`任务 "${taskId}" 已丢弃，无法合并`, EXIT_VALIDATION);
  }
  if (!fs.existsSync(runState.worktreePath)) {
    throw new AmrError(`任务 "${taskId}" 的 worktree 不存在: ${runState.worktreePath}`, EXIT_VALIDATION);
  }

  // Step 1: 前置检查
  const isMergeableStatus = runState.status === 'PASS' || runState.status === 'PASS_RECOVERED';
  if (!isMergeableStatus && !options.force) {
    throw new AmrError(
      `任务 "${taskId}" 当前报告状态为 ${runState.status}（非 PASS/PASS_RECOVERED）。请修复后重试，或确认风险后使用 --force`,
      EXIT_VALIDATION
    );
  }
  const gateCheck = runState.latestReport?.checks?.gate || null;
  const ackGate = typeof options.ackGate === 'string' ? options.ackGate.trim() : '';
  if (gateCheck?.status === 'WARN' && !options.force && !ackGate) {
    const hitFiles = [...new Set((gateCheck.hits || []).map((h) => h.file).filter(Boolean))];
    const diffCmd =
      hitFiles.length > 0 ? `amr report ${taskId} --diff ${hitFiles.join(' ')}` : `amr report ${taskId} --diff`;
    throw new AmrError(
      `任务 "${taskId}" 触发门禁放松告警 (gate=WARN, 命中文件: ${hitFiles.join(', ') || '(见报告)'})。请先运行 "${diffCmd}" 审核完整 diff，确认无误后传入 --ack-gate "<会签理由>" 合并`,
      EXIT_VALIDATION
    );
  }
  if (!isWorkingTreeClean(repoRoot)) {
    throw new AmrError('主仓库工作区不干净，请先提交或暂存主仓库修改后再执行 amr merge', EXIT_VALIDATION);
  }
  const currentBranch = getCurrentBranch(repoRoot);
  if (currentBranch !== runState.baseBranch) {
    throw new AmrError(
      `主仓库当前分支为 "${currentBranch || '(detached)'}"，与任务基线分支 "${runState.baseBranch}" 不一致`,
      EXIT_VALIDATION
    );
  }

  acquireMergeLock(repoRoot, taskId);
  try {
    const wt = runState.worktreePath;
    const ignoredArtifacts = Array.isArray(runState.ignoredArtifacts) ? runState.ignoredArtifacts : [];

    // Step 2: 在 worktree 里只 git add 落在 allowed_paths 内的改动，然后提交
    runGit(wt, ['reset'], { allowFailure: true });
    const allChanged = getWorktreeChangedFiles(wt, runState.baseSha);
    const scope = checkScope(allChanged, runState.allowed_paths || [], ignoredArtifacts);

    if (scope.inScope.length === 0 && getHeadSha(wt) === runState.baseSha) {
      throw new AmrError(`任务 "${taskId}" 在 allowed_paths 内没有任何可合并改动`, EXIT_VALIDATION);
    }

    if (scope.inScope.length > 0) {
      runGit(wt, ['add', '-A', '--', ...scope.inScope]);
      const staged = runGit(wt, ['diff', '--cached', '--name-only']).stdout.trim();
      if (staged) {
        runGit(wt, ['-c', 'commit.gpgsign=false', 'commit', '-m', `amr(${taskId}): stage in-scope changes`]);
      }
    }

    // Step 3: 在 worktree 里 git merge <基线分支> 合入最新主分支，然后重跑测试
    const mergeMain = runGit(wt, ['-c', 'commit.gpgsign=false', 'merge', '--no-edit', runState.baseBranch], {
      allowFailure: true,
    });
    if (!mergeMain.ok) {
      runGit(wt, ['merge', '--abort'], { allowFailure: true });
      throw new AmrError(
        `在 worktree 合入最新 ${runState.baseBranch} 时发生冲突，已中止（主分支未改动）：\n${mergeMain.stderr || mergeMain.stdout}`,
        EXIT_GUARDRAIL
      );
    }

    if (runState.test?.command) {
      const retestTimeoutSec = Math.max(MIN_TEST_TIMEOUT_SEC, runState.timeout_sec || 1800);
      const retest = await runShellTest(runState.test.command, wt, retestTimeoutSec);
      if (retest.timedOut) {
        throw new AmrError(
          `合入最新 ${runState.baseBranch} 后重跑测试超时 (${retestTimeoutSec}s)，已中止（主分支未改动）`,
          EXIT_TIMEOUT
        );
      }
      if (retest.exitCode !== 0) {
        const tail = extractTailLines([retest.stdout, retest.stderr].filter(Boolean).join('\n'), 40);
        throw new AmrError(
          `合入最新 ${runState.baseBranch} 后重跑测试失败 (exit=${retest.exitCode})，已中止（主分支未改动）：\n${tail}`,
          EXIT_GUARDRAIL
        );
      }
    }

    // Step 4: 在主仓库执行 git merge --squash amr/<id> 并提交
    const oldMainSha = getHeadSha(repoRoot);
    const sq = runGit(repoRoot, ['merge', '--squash', runState.branch], { allowFailure: true });
    if (!sq.ok) {
      runGit(repoRoot, ['reset', '--hard', 'HEAD'], { allowFailure: true });
      throw new AmrError(`主仓库执行 git merge --squash ${runState.branch} 失败：\n${sq.stderr || sq.stdout}`, EXIT_GUARDRAIL);
    }

    const mainStaged = runGit(repoRoot, ['diff', '--cached', '--name-only']).stdout.trim();
    if (!mainStaged) {
      throw new AmrError(`合并任务 "${taskId}" 后主仓库无净改动（可能已被包含）`, EXIT_VALIDATION);
    }

    const checks = runState.latestReport?.checks || {};
    const checksParts = [
      `scope=${checks.scope?.status || 'N/A'}`,
      `main-repo=${checks.mainRepo?.status || 'N/A'}`,
      `test=${checks.test?.status || 'N/A'}`,
      `timeout=${checks.timeout?.status || 'N/A'}`,
      `executor=${checks.executor?.status || 'N/A'}`,
    ];
    if (checks.gate?.status) {
      checksParts.push(`gate=${checks.gate.status}`);
    }
    const checksSummary = checksParts.join(' | ');

    const attemptsCount = runState.attempts?.length || 1;
    const statusNote = runState.status === 'PASS_RECOVERED' ? '\nStatus: PASS_RECOVERED' : '';
    const gateAckNote = ackGate ? `\nGate-Ack: ${ackGate}` : '';
    const forceNote = options.force && !isMergeableStatus ? '\nForced: true' : '';
    const commitMsg = [
      `amr(${taskId}): merge task`,
      '',
      `Task-Id: ${taskId}`,
      `Executor: ${runState.executor}`,
      `Attempts: ${attemptsCount}`,
      `Checks: ${checksSummary}${statusNote}${gateAckNote}${forceNote}`,
    ].join('\n');

    runGit(repoRoot, ['-c', 'commit.gpgsign=false', 'commit', '-m', commitMsg]);
    const newMainSha = getHeadSha(repoRoot);

    // 写入 merge.log 供其他并行任务的 main-repo 护栏核对（§12-1）及 gate 会签留痕
    const mergeLogEntry = {
      taskId,
      ref: `refs/heads/${runState.baseBranch}`,
      oldSha: oldMainSha,
      newSha: newMainSha,
      mergedAt: new Date().toISOString(),
    };
    if (ackGate || (gateCheck?.hits && gateCheck.hits.length > 0)) {
      mergeLogEntry.ackGate = ackGate || null;
      mergeLogEntry.gateHits = gateCheck?.hits || [];
    }
    appendMergeLog(repoRoot, mergeLogEntry);

    // Step 5: 删除 worktree 和分支，保留状态目录
    removeWorktreeAndBranch(repoRoot, wt, runState.branch, runState.worktreeLinks || []);
    runState.lifecycle = 'MERGED';
    runState.mergedCommit = newMainSha;
    runState.mergedAt = new Date().toISOString();
    runState.skippedOutOfScopeOnMerge = scope.outOfScope;
    runState.updatedAt = new Date().toISOString();
    writeRunJson(repoRoot, taskId, runState);

    const outLines = [
      `已合并任务 "${taskId}" 到 ${runState.baseBranch} (${newMainSha.slice(0, 7)})`,
      `已提交范围内文件 (${scope.inScope.length}): ${scope.inScope.join(', ') || '(无)'}`,
    ];
    if (scope.outOfScope.length > 0) {
      outLines.push(`以下范围外文件未提交 (${scope.outOfScope.length}):`);
      for (const f of scope.outOfScope) {
        outLines.push(`  - ${f}`);
      }
    }
    outLines.push(`已清理 worktree 与分支 ${runState.branch}（状态保留在 .git/amr/tasks/${taskId}）`);
    process.stdout.write(`${outLines.join('\n')}\n`);
    return EXIT_OK;
  } finally {
    releaseMergeLock(repoRoot);
  }
}
