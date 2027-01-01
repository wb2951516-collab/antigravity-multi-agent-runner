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

function removeSymlinkOrJunctionOnly(targetPath) {
  let lst;
  try {
    lst = fs.lstatSync(targetPath);
  } catch {
    return false;
  }
  if (!lst.isSymbolicLink()) return false;

  if (process.platform === 'win32') {
    // Windows 目录 Junction 用 rmdirSync 只删重解析点本身，绝不穿透目标目录内容
    try {
      fs.rmdirSync(targetPath);
      return true;
    } catch {
      fs.unlinkSync(targetPath);
      return true;
    }
  }
  fs.unlinkSync(targetPath);
  return true;
}

export function unlinkWorktreeLinks(worktreePath, linkPaths = []) {
  if (!worktreePath || !fs.existsSync(worktreePath)) return;

  // 1) 优先卸载显式记录的联接路径
  for (const raw of linkPaths || []) {
    const rel = normalizePath(raw).replace(/^\/+/, '').replace(/\/+$/, '');
    if (!rel) continue;
    const dstAbs = path.join(worktreePath, rel);
    try {
      removeSymlinkOrJunctionOnly(dstAbs);
    } catch {}
  }

  // 2) 保护性递归扫描（遇到符号链接/Junction 立即只删链接节点，绝不进入目标内部）
  const stack = [worktreePath];
  while (stack.length > 0) {
    const dir = stack.pop();
    let entries;
    try {
      entries = fs.readdirSync(dir);
    } catch {
      continue;
    }
    for (const name of entries) {
      if (dir === worktreePath && name === '.git') continue;
      const full = path.join(dir, name);
      let lst;
      try {
        lst = fs.lstatSync(full);
      } catch {
        continue;
      }
      if (lst.isSymbolicLink()) {
        try {
          removeSymlinkOrJunctionOnly(full);
        } catch {}
      } else if (lst.isDirectory()) {
        stack.push(full);
      }
    }
  }
}

export function setupWorktreeLinks(repoRoot, worktreePath, linkPaths = []) {
  const linked = [];
  const warnings = [];
  const excludePatterns = [];

  for (const raw of linkPaths || []) {
    const rel = normalizePath(raw).replace(/^\/+/, '').replace(/\/+$/, '');
    if (!rel) continue;

    ensureInfoExclude(repoRoot, rel);
    ensureInfoExclude(repoRoot, `${rel}/`);
    excludePatterns.push(rel, `${rel}/`);

    const srcAbs = path.join(repoRoot, rel);
    const dstAbs = path.join(worktreePath, rel);

    let srcStat = null;
    try {
      srcStat = fs.statSync(srcAbs);
    } catch {
      srcStat = null;
    }
    if (!srcStat || !srcStat.isDirectory()) {
      warnings.push(`worktree_links 源目录在主仓不存在或不是目录: ${rel}`);
      continue;
    }

    let dstExists = false;
    try {
      fs.lstatSync(dstAbs);
      dstExists = true;
    } catch {
      dstExists = false;
    }
    if (dstExists) {
      warnings.push(`worktree_links 目标路径在 worktree 中已存在，跳过联接: ${rel}`);
      continue;
    }

    fs.mkdirSync(path.dirname(dstAbs), { recursive: true });
    fs.symlinkSync(srcAbs, dstAbs, process.platform === 'win32' ? 'junction' : 'dir');
    linked.push(rel);
  }

  return { linked, warnings, excludePatterns };
}

const IGNORED_LINKED_ENV_CACHE_ENTRIES = new Set([
  '.vite',
  '.vite-temp',
  '.cache',
  '.tmp',
  '__pycache__',
]);

function statSummary(absPath, { ignoreCacheEntries = false } = {}) {
  try {
    const st = fs.statSync(absPath);
    if (st.isDirectory()) {
      const names = fs
        .readdirSync(absPath)
        .filter((name) => !ignoreCacheEntries || !IGNORED_LINKED_ENV_CACHE_ENTRIES.has(name))
        .sort();
      return { exists: true, isDir: true, count: names.length, entries: names.slice(0, 200) };
    }
    return { exists: true, isDir: false, mtimeMs: st.mtimeMs, size: st.size };
  } catch {
    return { exists: false };
  }
}

export function snapshotLinkedEnv(repoRoot, linkPaths = []) {
  const snap = {};
  const probeSubpaths = ['Lib/site-packages', 'Scripts', 'bin', '.package-lock.json'];
  for (const raw of linkPaths || []) {
    const rel = normalizePath(raw).replace(/^\/+/, '').replace(/\/+$/, '');
    if (!rel) continue;
    const baseAbs = path.join(repoRoot, rel);
    const rootSummary = statSummary(baseAbs, { ignoreCacheEntries: true });
    const topMtimes = {};
    if (rootSummary.exists && rootSummary.isDir) {
      for (const name of rootSummary.entries) {
        try {
          topMtimes[name] = fs.lstatSync(path.join(baseAbs, name)).mtimeMs;
        } catch {}
      }
    }
    const probes = {};
    for (const sub of probeSubpaths) {
      const p = path.join(baseAbs, sub);
      const s = statSummary(p, { ignoreCacheEntries: true });
      if (s.exists) probes[sub] = s;
    }
    snap[rel] = { root: rootSummary, topMtimes, probes };
  }
  return snap;
}

export function diffLinkedEnvSnapshots(before = {}, after = {}) {
  const warnings = [];
  const allKeys = new Set([...Object.keys(before || {}), ...Object.keys(after || {})]);
  for (const rel of [...allKeys].sort()) {
    if (JSON.stringify(before?.[rel] ?? null) !== JSON.stringify(after?.[rel] ?? null)) {
      warnings.push(`LINKED-ENV WARN: shared link "${rel}" was modified during execution`);
    }
  }
  return warnings;
}

export function removeWorktreeAndBranch(repoRoot, worktreePath, branch, linkPaths = []) {
  if (worktreePath && fs.existsSync(worktreePath)) {
    // 铁律：在 git worktree remove 与 fs.rmSync 递归删除前，必须先安全卸载所有目录联接/符号链接，防止穿透删除主仓目标内容
    unlinkWorktreeLinks(worktreePath, linkPaths);
    runGit(repoRoot, ['worktree', 'remove', '--force', worktreePath], { allowFailure: true });
    if (fs.existsSync(worktreePath)) {
      unlinkWorktreeLinks(worktreePath, linkPaths);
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

export function getWorktreeChangeStatuses(worktreeDir, baseSha = null) {
  const entries = [];
  const seen = new Set();

  const st = runGit(worktreeDir, ['status', '--porcelain=v1', '-uall']);
  for (const entry of parsePorcelainLines(st.stdout)) {
    if (isIgnoredAmrPath(entry.path) && (!entry.renamedTo || isIgnoredAmrPath(entry.renamedTo))) {
      continue;
    }
    const key = `${entry.status}|${entry.path}|${entry.renamedTo || ''}`;
    if (!seen.has(key)) {
      seen.add(key);
      entries.push(entry);
    }
  }

  if (baseSha) {
    const head = getHeadSha(worktreeDir);
    if (head !== baseSha) {
      const ns = runGit(worktreeDir, ['diff', '--name-status', '-M', `${baseSha}..HEAD`], { allowFailure: true });
      if (ns.ok) {
        for (const line of ns.stdout.split(/\r?\n/)) {
          const trimmed = line.trim();
          if (!trimmed) continue;
          const parts = trimmed.split('\t');
          if (parts.length < 2) continue;
          const rawCode = parts[0];
          const code = rawCode[0];
          const p1 = normalizePath(parts[1]);
          const p2 = parts[2] ? normalizePath(parts[2]) : null;
          if (isIgnoredAmrPath(p1) && (!p2 || isIgnoredAmrPath(p2))) continue;
          const status = `${code} `;
          const entry = { status, path: p1, renamedTo: code === 'R' || code === 'C' ? p2 : null };
          const key = `${entry.status}|${entry.path}|${entry.renamedTo || ''}`;
          if (!seen.has(key)) {
            seen.add(key);
            entries.push(entry);
          }
        }
      }
    }
  }

  return entries;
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
