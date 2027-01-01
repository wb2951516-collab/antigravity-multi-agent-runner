import fs from 'node:fs';
import { AmrError, EXIT_OK, EXIT_VALIDATION } from '../errors.js';
import { exportFullPatch, getRepoRoot, removeWorktreeAndBranch } from '../git.js';
import { getTaskPaths, readRunJson, writeRunJson } from '../state.js';

export async function cmdDiscard(taskId, options, cwd = process.cwd()) {
  if (!taskId) {
    throw new AmrError('缺少必填参数 <id>（用法：amr discard <id> --yes）', EXIT_VALIDATION);
  }
  if (!options.yes) {
    throw new AmrError(
      `丢弃任务属于破坏性操作，必须显式传入 --yes 确认（用法：amr discard ${taskId} --yes）`,
      EXIT_VALIDATION
    );
  }

  const repoRoot = getRepoRoot(cwd);
  const runState = readRunJson(repoRoot, taskId);
  if (!runState) {
    throw new AmrError(`未找到任务 "${taskId}"`, EXIT_VALIDATION);
  }
  if (runState.lifecycle === 'MERGED') {
    throw new AmrError(`任务 "${taskId}" 已合并，无法丢弃`, EXIT_VALIDATION);
  }
  if (runState.lifecycle === 'DISCARDED') {
    throw new AmrError(`任务 "${taskId}" 已丢弃`, EXIT_VALIDATION);
  }

  const taskPaths = getTaskPaths(repoRoot, taskId);
  let patchBytes = 0;
  if (fs.existsSync(runState.worktreePath)) {
    const patch = exportFullPatch(runState.worktreePath, runState.baseSha);
    fs.mkdirSync(taskPaths.dir, { recursive: true });
    fs.writeFileSync(taskPaths.discardedPatchPath, patch, 'utf8');
    patchBytes = Buffer.byteLength(patch, 'utf8');
  }

  removeWorktreeAndBranch(repoRoot, runState.worktreePath, runState.branch, runState.worktreeLinks || []);
  runState.lifecycle = 'DISCARDED';
  runState.discardedAt = new Date().toISOString();
  runState.updatedAt = new Date().toISOString();
  writeRunJson(repoRoot, taskId, runState);

  process.stdout.write(
    `已备份完整改动到 ${taskPaths.discardedPatchPath} (${patchBytes} bytes)，并删除 worktree 与分支 ${runState.branch}\n`
  );
  return EXIT_OK;
}
