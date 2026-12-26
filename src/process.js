import { spawn, spawnSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { EXIT_TIMEOUT } from './errors.js';

const MAX_CAPTURE_BYTES = 16 * 1024 * 1024;

export function killProcessTree(pid) {
  if (!pid) return;
  if (process.platform === 'win32') {
    spawnSync('taskkill', ['/PID', String(pid), '/T', '/F'], {
      windowsHide: true,
      stdio: 'ignore',
    });
  } else {
    try {
      process.kill(-pid, 'SIGKILL');
    } catch {
      try {
        process.kill(pid, 'SIGKILL');
      } catch {}
    }
  }
}

export function resolveExecutableCommand(cmd, args) {
  if (process.platform === 'win32') {
    const ext = path.extname(cmd).toLowerCase();
    if (ext === '.ps1') {
      return {
        cmd: 'pwsh',
        args: ['-NoProfile', '-ExecutionPolicy', 'Bypass', '-File', cmd, ...args],
      };
    }
    if (ext === '.cmd' || ext === '.bat') {
      return {
        cmd: 'cmd.exe',
        args: ['/d', '/c', cmd, ...args],
      };
    }
  }
  return { cmd, args };
}

export function runCommandWithTimeout({
  cmd,
  args = [],
  cwd,
  env = {},
  timeoutSec = 1800,
  logFile = null,
}) {
  return new Promise((resolve) => {
    const resolved = resolveExecutableCommand(cmd, args);
    const startMs = Date.now();
    let logStream = null;
    if (logFile) {
      fs.mkdirSync(path.dirname(logFile), { recursive: true });
      logStream = fs.createWriteStream(logFile, { flags: 'w' });
    }

    const child = spawn(resolved.cmd, resolved.args, {
      cwd,
      env: { ...process.env, ...env, GIT_TERMINAL_PROMPT: '0' },
      stdio: ['ignore', 'pipe', 'pipe'],
      windowsHide: true,
      detached: process.platform !== 'win32',
    });

    const stdoutChunks = [];
    const stderrChunks = [];
    let stdoutBytes = 0;
    let stderrBytes = 0;
    let timedOut = false;
    let settled = false;

    const finalize = (exitCode, errorMessage = null) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      const durationSec = Number(((Date.now() - startMs) / 1000).toFixed(2));
      const stdout = Buffer.concat(stdoutChunks).toString('utf8');
      const stderr = Buffer.concat(stderrChunks).toString('utf8');
      const done = () =>
        resolve({
          exitCode,
          timedOut,
          durationSec,
          stdout,
          stderr,
          error: errorMessage,
        });
      if (logStream) {
        logStream.end(done);
      } else {
        done();
      }
    };

    const timer = setTimeout(() => {
      timedOut = true;
      killProcessTree(child.pid);
      finalize(EXIT_TIMEOUT, `执行超时 (${timeoutSec}s)`);
    }, Math.max(1, timeoutSec) * 1000);

    child.stdout.on('data', (chunk) => {
      if (logStream) logStream.write(chunk);
      if (stdoutBytes < MAX_CAPTURE_BYTES) {
        stdoutChunks.push(chunk);
        stdoutBytes += chunk.length;
      }
    });

    child.stderr.on('data', (chunk) => {
      if (logStream) logStream.write(chunk);
      if (stderrBytes < MAX_CAPTURE_BYTES) {
        stderrChunks.push(chunk);
        stderrBytes += chunk.length;
      }
    });

    child.on('error', (err) => {
      finalize(1, err.message);
    });

    child.on('close', (code) => {
      finalize(timedOut ? EXIT_TIMEOUT : (code ?? 1));
    });
  });
}

export function runShellTest(testCommand, cwd, timeoutSec) {
  if (process.platform === 'win32') {
    return runCommandWithTimeout({
      cmd: 'pwsh',
      args: ['-NoProfile', '-Command', testCommand],
      cwd,
      timeoutSec,
    });
  }
  return runCommandWithTimeout({
    cmd: 'sh',
    args: ['-c', testCommand],
    cwd,
    timeoutSec,
  });
}
