import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import {
  getRepoRoot,
  getCurrentBranch,
  getHeadSha,
  snapshotRefs,
  snapshotStatus,
  ensureInfoExclude,
  createWorktree,
  removeWorktreeAndBranch,
  getWorktreeChangedFiles,
  getDiffStatIncludingNew,
  exportFullPatch,
} from '../src/git.js';

function makeTempRepo() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'amr-git-test-'));
  execFileSync('git', ['init', '-b', 'main'], { cwd: dir });
  execFileSync('git', ['config', 'user.name', 'amr-test'], { cwd: dir });
  execFileSync('git', ['config', 'user.email', 'amr-test@local'], { cwd: dir });
  fs.writeFileSync(path.join(dir, 'index.js'), 'export const x = 1;\n', 'utf8');
  execFileSync('git', ['add', 'index.js'], { cwd: dir });
  execFileSync('git', ['-c', 'commit.gpgsign=false', 'commit', '-m', 'init'], { cwd: dir });
  return dir;
}

test('git repo inspection, exclude idempotency, worktree lifecycle, new-file diff stat, and patch export', () => {
  const repo = makeTempRepo();
  const wtParent = `${repo}.amr-wt`;
  try {
    assert.equal(path.resolve(getRepoRoot(repo)), path.resolve(repo));
    assert.equal(getCurrentBranch(repo), 'main');
    const head = getHeadSha(repo);
    assert.match(head, /^[0-9a-f]{40}$/);

    // info/exclude idempotency
    ensureInfoExclude(repo, '.amr/');
    ensureInfoExclude(repo, '.amr/');
    const excludeContent = fs.readFileSync(path.join(repo, '.git', 'info', 'exclude'), 'utf8');
    assert.equal(excludeContent.split(/\r?\n/).filter((l) => l.trim() === '.amr/').length, 1);

    const refsBefore = snapshotRefs(repo);
    assert.equal(refsBefore['refs/heads/main'], head);
    assert.deepEqual(snapshotStatus(repo), {});

    // worktree creation
    const wt = createWorktree(repo, 'task-1', 'main');
    assert.equal(fs.existsSync(wt.worktreePath), true);
    assert.equal(wt.branch, 'amr/task-1');

    // create .amr file (should be ignored by git exclude), edit tracked file, add untracked new file
    fs.mkdirSync(path.join(wt.worktreePath, '.amr'), { recursive: true });
    fs.writeFileSync(path.join(wt.worktreePath, '.amr', 'TASK_SPEC.md'), 'spec', 'utf8');
    fs.writeFileSync(path.join(wt.worktreePath, 'index.js'), 'export const x = 2;\n', 'utf8');
    fs.writeFileSync(path.join(wt.worktreePath, 'newfile.js'), 'export const y = 3;\n', 'utf8');

    const changed = getWorktreeChangedFiles(wt.worktreePath, head);
    assert.deepEqual(changed.sort(), ['index.js', 'newfile.js']);

    // diff stat includes untracked newfile.js via git add -N
    const stat = getDiffStatIncludingNew(wt.worktreePath);
    assert.match(stat, /index\.js/);
    assert.match(stat, /newfile\.js/);

    // exportFullPatch includes newfile.js content
    const patch = exportFullPatch(wt.worktreePath, head);
    assert.match(patch, /newfile\.js/);
    assert.match(patch, /export const y = 3;/);

    // cleanup
    removeWorktreeAndBranch(repo, wt.worktreePath, wt.branch);
    assert.equal(fs.existsSync(wt.worktreePath), false);
    const refsAfter = snapshotRefs(repo);
    assert.equal(refsAfter['refs/heads/amr/task-1'], undefined);
  } finally {
    fs.rmSync(wtParent, { recursive: true, force: true });
    fs.rmSync(repo, { recursive: true, force: true });
  }
});
