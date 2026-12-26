import fs from 'node:fs';
import path from 'node:path';
import { AmrError, EXIT_VALIDATION } from '../errors.js';
import { loadConfig } from '../config.js';
import { createWorktree, getCurrentBranch, getHeadSha, getRepoRoot } from '../git.js';
import { allowedPathsOverlap } from '../glob.js';
import { parseAndValidateSpec } from '../spec.js';
import { getTaskPaths, listAllTasks, taskExists } from '../state.js';
import { executeAttempt } from '../runner.js';

export async function cmdRun(options, cwd = process.cwd()) {
  const specFile = options.spec;
  if (!specFile) {
    throw new AmrError('缺少必填参数 --spec <path>', EXIT_VALIDATION);
  }
  const absSpecPath = path.resolve(cwd, specFile);
  if (!fs.existsSync(absSpecPath)) {
    throw new AmrError(`任务书文件不存在: ${absSpecPath}`, EXIT_VALIDATION);
  }

  const repoRoot = getRepoRoot(cwd);
  const config = loadConfig({ repoRoot });
  const availableExecutors = new Set(Object.keys(config.executors || {}));
  const specRaw = fs.readFileSync(absSpecPath, 'utf8');
  const spec = parseAndValidateSpec(specRaw, availableExecutors);

  // 检查 id 唯一性
  if (taskExists(repoRoot, spec.id)) {
    throw new AmrError(
      `任务 id "${spec.id}" 已存在（位于 .git/amr/tasks/${spec.id}）。请更换新 id 或对已有任务使用 amr retry`,
      EXIT_VALIDATION
    );
  }

  // 检查主仓库处于命名分支
  const baseBranch = getCurrentBranch(repoRoot);
  if (!baseBranch) {
    throw new AmrError('主仓库当前处于 detached HEAD 状态，请先切换到具体分支再运行 amr run', EXIT_VALIDATION);
  }
  const baseSha = getHeadSha(repoRoot);

  // 冲突预检：检查所有运行中或未合并任务的 allowed_paths 重叠
  const activeTasks = listAllTasks(repoRoot).filter(
    (t) => t.lifecycle !== 'MERGED' && t.lifecycle !== 'DISCARDED'
  );
  for (const other of activeTasks) {
    const ov = allowedPathsOverlap(spec.allowed_paths, other.allowed_paths || []);
    if (ov.overlap) {
      const pairStr = ov.pairs.map(([a, b]) => `${a} <-> ${b}`).join(', ');
      throw new AmrError(
        `路径冲突预检失败：任务 "${spec.id}" 与未合并任务 "${other.id}"（${other.lifecycle}）的 allowed_paths 存在重叠 [${pairStr}]`,
        EXIT_VALIDATION
      );
    }
  }

  // 建 worktree 并复制任务书副本（之后一律以副本为准）
  const { worktreePath, branch } = createWorktree(repoRoot, spec.id, baseBranch);
  const taskPaths = getTaskPaths(repoRoot, spec.id);
  fs.mkdirSync(taskPaths.dir, { recursive: true });
  fs.writeFileSync(taskPaths.specPath, specRaw, 'utf8');

  const wtAmrDir = path.join(worktreePath, '.amr');
  fs.mkdirSync(wtAmrDir, { recursive: true });
  fs.writeFileSync(path.join(wtAmrDir, 'TASK_SPEC.md'), specRaw, 'utf8');

  const runState = {
    id: spec.id,
    baseBranch,
    baseSha,
    branch,
    worktreePath,
    executor: spec.executor,
    allowed_paths: spec.allowed_paths,
    test: spec.test,
    timeout_sec: spec.timeout_sec,
    lifecycle: 'RUNNING',
    status: 'RUNNING',
    sessionId: null,
    sessionResumed: false,
    sessionReason: '',
    attempts: [],
    createdAt: new Date().toISOString(),
    updatedAt: new Date().toISOString(),
  };

  const result = await executeAttempt({
    repoRoot,
    config,
    spec,
    runState,
    executorName: spec.executor,
    attemptNumber: 1,
    feedbackIndex: 0,
    sessionIdForResume: null,
    forceNewSessionReason: '首次执行，新开会话',
  });

  process.stdout.write(result.reportMd);
  return result.exitCode;
}
