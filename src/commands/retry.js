import fs from 'node:fs';
import path from 'node:path';
import { AmrError, EXIT_VALIDATION } from '../errors.js';
import { loadConfig } from '../config.js';
import { getRepoRoot } from '../git.js';
import { parseAndValidateSpec } from '../spec.js';
import { getAttemptPaths, getTaskPaths, readRunJson } from '../state.js';
import { executeAttempt } from '../runner.js';

export async function cmdRetry(taskId, options, cwd = process.cwd()) {
  if (!taskId) {
    throw new AmrError('缺少必填参数 <id>（用法：amr retry <id> --feedback <file> [--executor <name>]）', EXIT_VALIDATION);
  }
  if (!options.feedback) {
    throw new AmrError('缺少必填参数 --feedback <file>', EXIT_VALIDATION);
  }

  const absFeedbackPath = path.resolve(cwd, options.feedback);
  if (!fs.existsSync(absFeedbackPath)) {
    throw new AmrError(`返工反馈文件不存在: ${absFeedbackPath}`, EXIT_VALIDATION);
  }
  const feedbackContent = fs.readFileSync(absFeedbackPath, 'utf8');
  if (!feedbackContent.trim()) {
    throw new AmrError(`返工反馈文件内容不能为空: ${absFeedbackPath}`, EXIT_VALIDATION);
  }

  const repoRoot = getRepoRoot(cwd);
  const config = loadConfig({ repoRoot });
  const runState = readRunJson(repoRoot, taskId);
  if (!runState) {
    throw new AmrError(`未找到任务 "${taskId}"`, EXIT_VALIDATION);
  }
  if (runState.lifecycle === 'MERGED' || runState.lifecycle === 'DISCARDED') {
    throw new AmrError(`任务 "${taskId}" 状态为 ${runState.lifecycle}，无法再返工`, EXIT_VALIDATION);
  }
  if (!fs.existsSync(runState.worktreePath)) {
    throw new AmrError(`任务 "${taskId}" 的 worktree 目录不存在: ${runState.worktreePath}`, EXIT_VALIDATION);
  }

  // 检查重试次数上限（默认 3 次代码返工；因额度耗尽 PAUSED_QUOTA 暂停的尝试不消耗返工次数）
  const nonQuotaAttempts = (runState.attempts || []).filter((a) => !a.quotaPaused).length;
  const retriesUsed = Math.max(0, nonQuotaAttempts - 1);
  if (retriesUsed >= config.max_retries) {
    throw new AmrError(
      `任务 "${taskId}" 重试次数已达上限（已重试 ${retriesUsed} / ${config.max_retries} 次，不含额度暂停）。请向用户汇报并决定下一步`,
      EXIT_VALIDATION
    );
  }

  const taskPaths = getTaskPaths(repoRoot, taskId);
  const specRaw = fs.readFileSync(taskPaths.specPath, 'utf8');
  const availableExecutors = new Set(Object.keys(config.executors || {}));
  const spec = parseAndValidateSpec(specRaw, availableExecutors);

  // 决定执行端与是否续会话
  const targetExecutor = options.executor ? String(options.executor).trim() : runState.executor;
  if (!availableExecutors.has(targetExecutor)) {
    throw new AmrError(
      `未定义的执行端档位 "${targetExecutor}"（可用档位：${[...availableExecutors].sort().join(', ')}）`,
      EXIT_VALIDATION
    );
  }

  const switchedExecutor = targetExecutor !== runState.executor;
  let sessionIdForResume = null;
  let forceNewSessionReason = null;

  if (switchedExecutor) {
    forceNewSessionReason = `通过 --executor 从 ${runState.executor} 切换了执行端为 ${targetExecutor}（强制开新会话）`;
  } else if (runState.sessionId) {
    sessionIdForResume = runState.sessionId;
  } else {
    forceNewSessionReason = '上次未解析到 session id，已开新会话';
  }

  const nextAttempt = (runState.attempts?.length || 0) + 1;
  const feedbackIndex = nextAttempt - 1;

  // 写入 worktree/.amr/FEEDBACK-<n>.md 并归档副本
  const wtAmrDir = path.join(runState.worktreePath, '.amr');
  fs.mkdirSync(wtAmrDir, { recursive: true });
  fs.writeFileSync(path.join(wtAmrDir, `FEEDBACK-${feedbackIndex}.md`), feedbackContent, 'utf8');

  const attemptPaths = getAttemptPaths(repoRoot, taskId, nextAttempt);
  fs.mkdirSync(attemptPaths.dir, { recursive: true });
  fs.writeFileSync(path.join(attemptPaths.dir, `FEEDBACK-${feedbackIndex}.md`), feedbackContent, 'utf8');

  const result = await executeAttempt({
    repoRoot,
    config,
    spec,
    runState,
    executorName: targetExecutor,
    attemptNumber: nextAttempt,
    feedbackIndex,
    sessionIdForResume,
    forceNewSessionReason,
  });

  process.stdout.write(result.reportMd);
  return result.exitCode;
}
