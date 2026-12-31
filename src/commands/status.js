import fs from 'node:fs';
import { EXIT_OK } from '../errors.js';
import { getRepoRoot } from '../git.js';
import { getTaskPaths, listAllTasks } from '../state.js';
import { formatProgressBrief } from '../zcode_observer.js';

function readProgressSafe(repoRoot, taskId) {
  const p = getTaskPaths(repoRoot, taskId).progressPath;
  if (!fs.existsSync(p)) return null;
  try {
    return JSON.parse(fs.readFileSync(p, 'utf8'));
  } catch {
    return null;
  }
}

export async function cmdStatus(options, cwd = process.cwd()) {
  const repoRoot = getRepoRoot(cwd);
  const tasks = listAllTasks(repoRoot).map((t) => {
    const progress = readProgressSafe(repoRoot, t.id);
    return {
      id: t.id,
      lifecycle: t.lifecycle,
      status: t.status,
      executor: t.executor,
      attempts: t.attempts?.length || 0,
      baseBranch: t.baseBranch,
      branch: t.branch,
      worktreeExists: Boolean(t.worktreePath && fs.existsSync(t.worktreePath)),
      allowed_paths: t.allowed_paths || [],
      progress,
      updatedAt: t.updatedAt,
    };
  });

  if (options.json) {
    process.stdout.write(`${JSON.stringify(tasks, null, 2)}\n`);
    return EXIT_OK;
  }

  if (tasks.length === 0) {
    process.stdout.write('(当前仓库没有 amr 任务)\n');
    return EXIT_OK;
  }

  const lines = ['ID | LIFECYCLE | STATUS | EXECUTOR | ATTEMPTS | PROGRESS | WORKTREE | ALLOWED_PATHS'];
  lines.push('---|---|---|---|---|---|---|---');
  for (const t of tasks) {
    const progText = t.progress ? formatProgressBrief(t.progress) : '-';
    lines.push(
      `${t.id} | ${t.lifecycle} | ${t.status} | ${t.executor} | ${t.attempts} | ${progText} | ${t.worktreeExists ? 'yes' : 'no'} | ${t.allowed_paths.join(', ')}`
    );
  }
  process.stdout.write(`${lines.join('\n')}\n`);
  return EXIT_OK;
}
