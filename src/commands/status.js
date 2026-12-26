import fs from 'node:fs';
import { EXIT_OK } from '../errors.js';
import { getRepoRoot } from '../git.js';
import { listAllTasks } from '../state.js';

export async function cmdStatus(options, cwd = process.cwd()) {
  const repoRoot = getRepoRoot(cwd);
  const tasks = listAllTasks(repoRoot).map((t) => ({
    id: t.id,
    lifecycle: t.lifecycle,
    status: t.status,
    executor: t.executor,
    attempts: t.attempts?.length || 0,
    baseBranch: t.baseBranch,
    branch: t.branch,
    worktreeExists: Boolean(t.worktreePath && fs.existsSync(t.worktreePath)),
    allowed_paths: t.allowed_paths || [],
    updatedAt: t.updatedAt,
  }));

  if (options.json) {
    process.stdout.write(`${JSON.stringify(tasks, null, 2)}\n`);
    return EXIT_OK;
  }

  if (tasks.length === 0) {
    process.stdout.write('(当前仓库没有 amr 任务)\n');
    return EXIT_OK;
  }

  const lines = ['ID | LIFECYCLE | STATUS | EXECUTOR | ATTEMPTS | WORKTREE | ALLOWED_PATHS'];
  lines.push('---|---|---|---|---|---|---');
  for (const t of tasks) {
    lines.push(
      `${t.id} | ${t.lifecycle} | ${t.status} | ${t.executor} | ${t.attempts} | ${t.worktreeExists ? 'yes' : 'no'} | ${t.allowed_paths.join(', ')}`
    );
  }
  process.stdout.write(`${lines.join('\n')}\n`);
  return EXIT_OK;
}
