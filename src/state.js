import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { AmrError, EXIT_VALIDATION } from './errors.js';
import { getGitCommonDir } from './git.js';

export function getAmrRoot(repoRoot) {
  let commonDir;
  try {
    commonDir = getGitCommonDir(repoRoot);
  } catch {
    commonDir = path.join(repoRoot, '.git');
  }
  return path.join(commonDir, 'amr');
}

export function getTasksRoot(repoRoot) {
  return path.join(getAmrRoot(repoRoot), 'tasks');
}

export function getTaskDir(repoRoot, taskId) {
  return path.join(getTasksRoot(repoRoot), taskId);
}

export function getTaskPaths(repoRoot, taskId) {
  const dir = getTaskDir(repoRoot, taskId);
  return {
    dir,
    specPath: path.join(dir, 'spec.md'),
    runJsonPath: path.join(dir, 'run.json'),
    reportPath: path.join(dir, 'report.md'),
    rawLogPath: path.join(dir, 'raw.log'),
    progressPath: path.join(dir, 'progress.json'),
    timelinePath: path.join(dir, 'timeline.log'),
    attemptsDir: path.join(dir, 'attempts'),
    discardedPatchPath: path.join(dir, 'discarded.patch'),
  };
}

export function getAttemptPaths(repoRoot, taskId, attemptNumber) {
  const dir = path.join(getTaskDir(repoRoot, taskId), 'attempts', String(attemptNumber));
  return {
    dir,
    reportPath: path.join(dir, 'report.md'),
    rawLogPath: path.join(dir, 'raw.log'),
    progressPath: path.join(dir, 'progress.json'),
    timelinePath: path.join(dir, 'timeline.log'),
  };
}

export function taskExists(repoRoot, taskId) {
  return fs.existsSync(getTaskDir(repoRoot, taskId));
}

export function readRunJson(repoRoot, taskId) {
  const p = getTaskPaths(repoRoot, taskId).runJsonPath;
  if (!fs.existsSync(p)) return null;
  return JSON.parse(fs.readFileSync(p, 'utf8'));
}

export function writeRunJson(repoRoot, taskId, data) {
  const p = getTaskPaths(repoRoot, taskId).runJsonPath;
  fs.mkdirSync(path.dirname(p), { recursive: true });
  fs.writeFileSync(p, `${JSON.stringify(data, null, 2)}\n`, 'utf8');
}

export function listAllTasks(repoRoot) {
  const root = getTasksRoot(repoRoot);
  if (!fs.existsSync(root)) return [];
  const entries = fs.readdirSync(root, { withFileTypes: true });
  const tasks = [];
  for (const e of entries) {
    if (!e.isDirectory()) continue;
    const run = readRunJson(repoRoot, e.name);
    if (run) tasks.push(run);
  }
  return tasks.sort((a, b) => (a.createdAt || '').localeCompare(b.createdAt || ''));
}

export function isPidAlive(pid) {
  if (!Number.isInteger(pid) || pid <= 0) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch (err) {
    return err.code === 'EPERM';
  }
}

export function acquireMergeLock(repoRoot, taskId) {
  const amrRoot = getAmrRoot(repoRoot);
  fs.mkdirSync(amrRoot, { recursive: true });
  const lockPath = path.join(amrRoot, 'merge.lock');
  const payload = {
    pid: process.pid,
    taskId,
    acquiredAt: new Date().toISOString(),
  };

  for (let attempt = 0; attempt < 2; attempt++) {
    try {
      fs.writeFileSync(lockPath, `${JSON.stringify(payload, null, 2)}\n`, {
        encoding: 'utf8',
        flag: 'wx',
      });
      return payload;
    } catch (err) {
      if (err.code !== 'EEXIST') throw err;
      let existing = null;
      try {
        existing = JSON.parse(fs.readFileSync(lockPath, 'utf8'));
      } catch {
        existing = null;
      }
      if (existing && isPidAlive(existing.pid)) {
        throw new AmrError(
          `无法获取 merge.lock：进程 PID=${existing.pid} 正在合并任务 "${existing.taskId}"（获取于 ${existing.acquiredAt}）`,
          EXIT_VALIDATION
        );
      }
      // 进程已不在，自动清理过期锁并重试
      try {
        fs.unlinkSync(lockPath);
      } catch {}
    }
  }

  throw new AmrError('无法获取 merge.lock：发生并发冲突，请稍后重试', EXIT_VALIDATION);
}

export function releaseMergeLock(repoRoot) {
  const lockPath = path.join(getAmrRoot(repoRoot), 'merge.lock');
  try {
    if (fs.existsSync(lockPath)) {
      const existing = JSON.parse(fs.readFileSync(lockPath, 'utf8'));
      if (existing.pid === process.pid) {
        fs.unlinkSync(lockPath);
      }
    }
  } catch {
    try {
      fs.unlinkSync(lockPath);
    } catch {}
  }
}

export function getMergeLogPath(repoRoot) {
  return path.join(getAmrRoot(repoRoot), 'merge.log');
}

export function appendMergeLog(repoRoot, entry) {
  const logPath = getMergeLogPath(repoRoot);
  fs.mkdirSync(path.dirname(logPath), { recursive: true });
  fs.appendFileSync(logPath, `${JSON.stringify(entry)}\n`, 'utf8');
}

export function readMergeLog(repoRoot) {
  const logPath = getMergeLogPath(repoRoot);
  if (!fs.existsSync(logPath)) return [];
  const raw = fs.readFileSync(logPath, 'utf8');
  const entries = [];
  for (const line of raw.split(/\r?\n/)) {
    const trimmed = line.trim();
    if (!trimmed) continue;
    try {
      entries.push(JSON.parse(trimmed));
    } catch {}
  }
  return entries;
}

export function getDefaultFingerprintPath() {
  return process.env.AMR_FINGERPRINT_PATH || path.join(os.homedir(), '.amr', 'zcode-fingerprint.json');
}

export function readVerifiedZCodeFingerprint(filePath = getDefaultFingerprintPath()) {
  if (!filePath || !fs.existsSync(filePath)) return null;
  try {
    const parsed = JSON.parse(fs.readFileSync(filePath, 'utf8'));
    if (!parsed || typeof parsed !== 'object' || typeof parsed.sha256 !== 'string') return null;
    return parsed;
  } catch {
    return null;
  }
}

export function writeVerifiedZCodeFingerprint(record, filePath = getDefaultFingerprintPath()) {
  if (!filePath || !record || typeof record.sha256 !== 'string') return;
  fs.mkdirSync(path.dirname(filePath), { recursive: true });
  fs.writeFileSync(filePath, `${JSON.stringify(record, null, 2)}\n`, 'utf8');
}
