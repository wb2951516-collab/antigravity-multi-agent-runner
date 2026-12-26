import { execFileSync } from 'node:child_process';
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { AmrError, EXIT_ERROR } from './errors.js';
import { isIgnoredAmrPath, normalizePath } from './glob.js';

export function runGit(cwd, args, { allowFailure = false } = {}) {
  try {
    const out = execFileSync('git', ['-c', 'core.quotepath=false', ...args], {
      cwd,
      encoding: 'utf8',
      windowsHide: true,
      maxBuffer: 64 * 1024 * 1024,
      env: { ...process.env, GIT_TERMINAL_PROMPT: '0' },
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    return { ok: true, exitCode: 0, stdout: out, stderr: '' };
  } catch (err) {
    const stdout = typeof err.stdout === 'string' ? err.stdout : (err.stdout?.toString('utf8') ?? '');
    const stderr = typeof err.stderr === 'string' ? err.stderr : (err.stderr?.toString('utf8') ?? err.message);
    const exitCode = typeof err.status === 'number' ? err.status : 1;
    if (allowFailure) {
      return { ok: false, exitCode, stdout, stderr };
    }
    throw new AmrError(`git ${args.join(' ')} 失败 (exit=${exitCode}): ${stderr.trim()}`, EXIT_ERROR);
  }
}

export function getRepoRoot(cwd) {
  const res = runGit(cwd, ['rev-parse', '--show-toplevel']);
  return path.resolve(res.stdout.trim());
}

export function getGitCommonDir(cwd) {
  const res = runGit(cwd, ['rev-parse', '--git-common-dir']);
  return path.resolve(cwd, res.stdout.trim());
}

export function getCurrentBranch(repoRoot) {
  const res = runGit(repoRoot, ['symbolic-ref', '--short', 'HEAD'], { allowFailure: true });
  if (res.ok && res.stdout.trim()) return res.stdout.trim();
  return null;
}

export function getHeadSha(repoRoot) {
  return runGit(repoRoot, ['rev-parse', 'HEAD']).stdout.trim();
}

export function getCommitCount(repoRoot) {
  return Number.parseInt(runGit(repoRoot, ['rev-list', '--count', 'HEAD']).stdout.trim(), 10);
}

export function snapshotRefs(repoRoot) {
  const res = runGit(repoRoot, ['for-each-ref', '--format=%(refname) %(objectname)']);
  const refs = {};
  for (const line of res.stdout.split(/\r?\n/)) {
    const trimmed = line.trim();
    if (!trimmed) continue;
    const idx = trimmed.indexOf(' ');
    if (idx > 0) {
      refs[trimmed.slice(0, idx)] = trimmed.slice(idx + 1).trim();
    }
  }
  return refs;
}

function hashFileIfExists(fullPath) {
  try {
    const stat = fs.statSync(fullPath);
    if (!stat.isFile()) return `dir:${stat.mtimeMs}`;
    const buf = fs.readFileSync(fullPath);
    return crypto.createHash('sha1').update(buf).digest('hex');
  } catch {
    return 'missing';
  }
}

export function parsePorcelainLines(stdout) {
  const entries = [];
  for (const line of stdout.split(/\r?\n/)) {
    if (line.length < 4) continue;
    const status = line.slice(0, 2);
    const rest = line.slice(3);
    // 重命名格式: old -> new
    if ((status[0] === 'R' || status[1] === 'R' || status[0] === 'C') && rest.includes(' -> ')) {
      const [oldP, newP] = rest.split(' -> ');
      entries.push({ status, path: normalizePath(oldP), renamedTo: normalizePath(newP) });
    } else {
      entries.push({ status, path: normalizePath(rest), renamedTo: null });
    }
  }
  return entries;
}

export function snapshotStatus(repoRoot) {
  const res = runGit(repoRoot, ['status', '--porcelain=v1', '-uall']);
  const map = {};
  for (const entry of parsePorcelainLines(res.stdout)) {
    const targetPath = entry.renamedTo || entry.path;
    if (isIgnoredAmrPath(targetPath)) continue;
    const fullPath = path.join(repoRoot, targetPath);
    map[targetPath] = `${entry.status}|${hashFileIfExists(fullPath)}`;
  }
  return map;
}

export function isWorkingTreeClean(repoRoot) {
  const res = runGit(repoRoot, ['status', '--porcelain=v1', '-uall']);
  const entries = parsePorcelainLines(res.stdout).filter((e) => !isIgnoredAmrPath(e.renamedTo || e.path));
  return entries.length === 0;
}

export function ensureInfoExclude(repoRoot, pattern = '.amr/') {
  const commonDir = getGitCommonDir(repoRoot);
  const excludePath = path.join(commonDir, 'info', 'exclude');
  fs.mkdirSync(path.dirname(excludePath), { recursive: true });
  const existing = fs.existsSync(excludePath) ? fs.readFileSync(excludePath, 'utf8') : '';
  const lines = existing.split(/\r?\n/).map((l) => l.trim());
  if (!lines.includes(pattern)) {
    const prefix = existing.length > 0 && !existing.endsWith('\n') ? '\n' : '';
    fs.appendFileSync(excludePath, `${prefix}${pattern}\n`, 'utf8');
  }
}

export function getWorktreePath(repoRoot, taskId) {
  return path.join(`${repoRoot}.amr-wt`, taskId);
}

export function getTaskBranch(taskId) {
  return `amr/${taskId}`;
}

export function createWorktree(repoRoot, taskId, baseRef = 'HEAD') {
  const worktreePath = getWorktreePath(repoRoot, taskId);
  const branch = getTaskBranch(taskId);
  fs.mkdirSync(path.dirname(worktreePath), { recursive: true });
  runGit(repoRoot, ['worktree', 'add', '-b', branch, worktreePath, baseRef]);
  return { worktreePath, branch };
}

export function removeWorktreeAndBranch(repoRoot, worktreePath, branch) {
  if (worktreePath && fs.existsSync(worktreePath)) {
    runGit(repoRoot, ['worktree', 'remove', '--force', worktreePath], { allowFailure: true });
    if (fs.existsSync(worktreePath)) {
      fs.rmSync(worktreePath, { recursive: true, force: true });
      runGit(repoRoot, ['worktree', 'prune'], { allowFailure: true });
    }
  } else {
    runGit(repoRoot, ['worktree', 'prune'], { allowFailure: true });
  }
  if (branch) {
    runGit(repoRoot, ['branch', '-D', branch], { allowFailure: true });
  }
}

export function getUntrackedNonAmrFiles(worktreeDir) {
  const res = runGit(worktreeDir, ['ls-files', '--others', '--exclude-standard']);
  return res.stdout
    .split(/\r?\n/)
    .map((l) => normalizePath(l))
    .filter((p) => p && !isIgnoredAmrPath(p));
}

export function getWorktreeChangedFiles(worktreeDir, baseSha = null) {
  const files = new Set();

  // 1) 未提交的改动（修改、删除、新增、重命名）
  const st = runGit(worktreeDir, ['status', '--porcelain=v1', '-uall']);
  for (const entry of parsePorcelainLines(st.stdout)) {
    if (!isIgnoredAmrPath(entry.path)) files.add(entry.path);
    if (entry.renamedTo && !isIgnoredAmrPath(entry.renamedTo)) files.add(entry.renamedTo);
  }

  // 2) 若执行端自行产生了 commit，也把 baseSha..HEAD 的文件纳入变更清单
  if (baseSha) {
    const head = getHeadSha(worktreeDir);
    if (head !== baseSha) {
      const committed = runGit(worktreeDir, ['diff', '--name-only', `${baseSha}..HEAD`], { allowFailure: true });
      if (committed.ok) {
        for (const line of committed.stdout.split(/\r?\n/)) {
          const norm = normalizePath(line);
          if (norm && !isIgnoredAmrPath(norm)) files.add(norm);
        }
      }
    }
  }

  return [...files].sort();
}

export function intentToAddNewFiles(worktreeDir) {
  const untracked = getUntrackedNonAmrFiles(worktreeDir);
  if (untracked.length > 0) {
    runGit(worktreeDir, ['add', '-N', '--', ...untracked]);
  }
  return untracked;
}

export function getDiffStatIncludingNew(worktreeDir, baseSha = null) {
  intentToAddNewFiles(worktreeDir);
  const args = baseSha ? ['diff', '--stat', baseSha] : ['diff', '--stat'];
  return runGit(worktreeDir, args).stdout.trimEnd();
}

export function getDiffForPaths(worktreeDir, paths = [], baseSha = null) {
  intentToAddNewFiles(worktreeDir);
  const args = baseSha ? ['diff', baseSha] : ['diff'];
  if (paths.length > 0) {
    args.push('--', ...paths);
  }
  return runGit(worktreeDir, args).stdout;
}

export function exportFullPatch(worktreeDir, baseSha = null) {
  intentToAddNewFiles(worktreeDir);
  const args = baseSha ? ['diff', '--binary', baseSha] : ['diff', '--binary'];
  return runGit(worktreeDir, args).stdout;
}
