import fs from 'node:fs';
import { AmrError, EXIT_OK, EXIT_VALIDATION } from '../errors.js';
import { loadConfig } from '../config.js';
import { getDiffForPaths, getRepoRoot } from '../git.js';
import { DEFAULT_DIFF_MAX_BYTES, filterAndTruncateDiff } from '../report.js';
import { getTaskPaths, readRunJson } from '../state.js';

export async function cmdReport(taskId, options, cwd = process.cwd()) {
  if (!taskId) {
    throw new AmrError('缺少必填参数 <id>（用法：amr report <id> [--diff [path...]] [--json]）', EXIT_VALIDATION);
  }

  const repoRoot = getRepoRoot(cwd);
  const config = loadConfig({ repoRoot });
  const runState = readRunJson(repoRoot, taskId);
  if (!runState) {
    throw new AmrError(`未找到任务 "${taskId}"`, EXIT_VALIDATION);
  }

  const taskPaths = getTaskPaths(repoRoot, taskId);

  if (options.diff) {
    const requestedPaths = Array.isArray(options.diffPaths) ? options.diffPaths : [];
    const maxBytes =
      Number.isInteger(options.maxBytes) && options.maxBytes > 0
        ? options.maxBytes
        : DEFAULT_DIFF_MAX_BYTES;

    let rawDiff = '';
    if (fs.existsSync(runState.worktreePath)) {
      rawDiff = getDiffForPaths(runState.worktreePath, requestedPaths, runState.baseSha);
    } else if (runState.lifecycle === 'DISCARDED' && fs.existsSync(taskPaths.discardedPatchPath)) {
      rawDiff = fs.readFileSync(taskPaths.discardedPatchPath, 'utf8');
    } else {
      throw new AmrError(
        `任务 "${taskId}"（${runState.lifecycle}）的 worktree 已清理，无法直接读取实时 diff`,
        EXIT_VALIDATION
      );
    }

    const filtered = filterAndTruncateDiff(rawDiff, {
      excludePatterns: config.diff_exclude,
      requestedPaths,
      maxBytes,
    });

    if (options.json) {
      process.stdout.write(
        `${JSON.stringify(
          {
            taskId,
            lifecycle: runState.lifecycle,
            totalBytes: filtered.totalBytes,
            truncated: filtered.truncated,
            remainingBytes: filtered.remainingBytes,
            excludedFiles: filtered.excludedFiles,
            includedFiles: filtered.includedFiles,
            diff: filtered.text,
          },
          null,
          2
        )}\n`
      );
    } else {
      process.stdout.write(filtered.output || '(no diff)\n');
    }
    return EXIT_OK;
  }

  if (options.json) {
    const payload = {
      ...(runState.latestReport || {}),
      taskId: runState.id,
      lifecycle: runState.lifecycle,
      baseBranch: runState.baseBranch,
      baseSha: runState.baseSha,
      branch: runState.branch,
      allowed_paths: runState.allowed_paths,
    };
    process.stdout.write(`${JSON.stringify(payload, null, 2)}\n`);
    return EXIT_OK;
  }

  if (!fs.existsSync(taskPaths.reportPath)) {
    throw new AmrError(`任务 "${taskId}" 尚无报告文件`, EXIT_VALIDATION);
  }
  process.stdout.write(fs.readFileSync(taskPaths.reportPath, 'utf8'));
  return EXIT_OK;
}
