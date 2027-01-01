import { spawn, spawnSync } from 'node:child_process';
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { EXIT_TIMEOUT } from './errors.js';

const MAX_CAPTURE_BYTES = 16 * 1024 * 1024;
const UTF8_STRICT_DECODER = new TextDecoder('utf-8', { fatal: true });
let GB_FALLBACK_DECODER = null;
try {
  GB_FALLBACK_DECODER = new TextDecoder('gb18030');
} catch {
  GB_FALLBACK_DECODER = null;
}

export function decodeOutputBuffer(buf) {
  if (!buf || buf.length === 0) return '';
  try {
    return UTF8_STRICT_DECODER.decode(buf);
  } catch {
    if (process.platform === 'win32' && GB_FALLBACK_DECODER) {
      return GB_FALLBACK_DECODER.decode(buf);
    }
    return buf.toString('utf8');
  }
}

export function killProcessTree(pid) {
  if (!pid) return;
  if (process.platform === 'win32') {
    const res = spawnSync('taskkill', ['/PID', String(pid), '/T', '/F'], {
      windowsHide: true,
      stdio: 'ignore',
    });
    if (res.error || res.status !== 0) {
      try {
        process.kill(pid, 'SIGKILL');
      } catch {}
    }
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
  maxTimeoutSec = null,
  softExtendSec = 300,
  pollIntervalMs = 2000,
  logFile = null,
  onTick = null,
  shouldExtend = null,
  shouldFinishEarly = null,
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
    let completedGracefullyAfterTurn = false;
    let extensionsCount = 0;
    let settled = false;

    const baseTimeoutSec = Math.max(1, timeoutSec);
    // maxTimeoutSec === null: 传统固定超时 (= timeoutSec)
    // maxTimeoutSec === 0: 不设硬上限，软观察点到达后若活跃继续顺延直到自然结束
    // maxTimeoutSec > 0: 软超时后若活跃可顺延至 Math.max(baseTimeoutSec, maxTimeoutSec)
    const unlimitedHardCap = maxTimeoutSec === 0;
    const hardCapSec = unlimitedHardCap
      ? Infinity
      : maxTimeoutSec !== null
        ? Math.max(baseTimeoutSec, maxTimeoutSec)
        : baseTimeoutSec;
    const stepSec = Math.max(1, softExtendSec);
    let currentDeadlineMs = startMs + baseTimeoutSec * 1000;
    let timer = null;
    let poller = null;

    const finalize = (exitCode, errorMessage = null) => {
      if (settled) return;
      settled = true;
      if (timer) clearTimeout(timer);
      if (poller) clearInterval(poller);
      const durationSec = Number(((Date.now() - startMs) / 1000).toFixed(2));
      const stdout = decodeOutputBuffer(Buffer.concat(stdoutChunks));
      const stderr = decodeOutputBuffer(Buffer.concat(stderrChunks));
      const done = () =>
        resolve({
          exitCode,
          timedOut,
          completedGracefullyAfterTurn,
          extensionsCount,
          effectiveTimeoutSec: unlimitedHardCap ? 0 : Math.round((currentDeadlineMs - startMs) / 1000),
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

    let finishing = false;
    const killAndFinalize = (exitCode, errorMessage = null) => {
      if (settled || finishing) return;
      finishing = true;
      if (timer) clearTimeout(timer);
      if (poller) clearInterval(poller);
      killProcessTree(child.pid);
      try {
        child.kill('SIGKILL');
      } catch {}
      // 等待子进程真正退出释放 Windows 文件/目录锁后再 finalize（最长等待 1500ms 兜底）
      const fallback = setTimeout(() => {
        finalize(exitCode, errorMessage);
      }, 1500);
      child.once('close', () => {
        clearTimeout(fallback);
        finalize(exitCode, errorMessage);
      });
    };

    const scheduleDeadline = () => {
      if (settled || finishing) return;
      if (timer) clearTimeout(timer);
      const waitMs = Math.max(50, currentDeadlineMs - Date.now());
      timer = setTimeout(() => {
        if (settled || finishing) return;
        const nowMs = Date.now();
        const elapsedSec = Math.round((nowMs - startMs) / 1000);
        const canExtend = unlimitedHardCap || elapsedSec < hardCapSec;

        if (canExtend && shouldExtend) {
          let decision = null;
          try {
            decision = shouldExtend({
              elapsedSec,
              deadlineSec: Math.round((currentDeadlineMs - startMs) / 1000),
              hardCapSec: unlimitedHardCap ? 0 : hardCapSec,
              extensionsCount,
            });
          } catch {
            decision = null;
          }
          if (decision && decision.extend) {
            extensionsCount += 1;
            const nextMs = nowMs + stepSec * 1000;
            currentDeadlineMs = unlimitedHardCap
              ? nextMs
              : Math.min(nextMs, startMs + hardCapSec * 1000);
            scheduleDeadline();
            return;
          }
        }

        if (unlimitedHardCap) {
          // 显式要求 max_timeout_sec: 0（不设硬上限）时，不强杀，继续按周期复查
          currentDeadlineMs = nowMs + stepSec * 1000;
          scheduleDeadline();
          return;
        }

        timedOut = true;
        const capLabel = Number.isFinite(hardCapSec) ? `${hardCapSec}s` : `${baseTimeoutSec}s`;
        killAndFinalize(EXIT_TIMEOUT, `执行超时 (${capLabel})`);
      }, waitMs);
    };

    scheduleDeadline();

    if (onTick || shouldFinishEarly) {
      poller = setInterval(() => {
        if (settled || finishing) return;
        const elapsedSec = Math.round((Date.now() - startMs) / 1000);
        if (onTick) {
          try {
            onTick({ elapsedSec, pid: child.pid });
          } catch {}
        }
        if (shouldFinishEarly) {
          let decision = null;
          try {
            decision = shouldFinishEarly({ elapsedSec, pid: child.pid });
          } catch {
            decision = null;
          }
          if (decision && decision.finish) {
            completedGracefullyAfterTurn = true;
            killAndFinalize(0, decision.reason || null);
          }
        }
      }, Math.max(50, pollIntervalMs));
    }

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
      if (completedGracefullyAfterTurn) {
        finalize(0);
      } else {
        finalize(timedOut ? EXIT_TIMEOUT : (code ?? 1));
      }
    });
  });
}

export const MIN_TEST_TIMEOUT_SEC = 30;

export async function runShellTest(testCommand, cwd, timeoutSec, { minTimeoutSec = MIN_TEST_TIMEOUT_SEC } = {}) {
  const effectiveTimeoutSec = Math.max(minTimeoutSec, Number(timeoutSec) || 0);
  const isMultiline = /\r?\n/.test(String(testCommand || ''));

  if (isMultiline) {
    const isWin = process.platform === 'win32';
    const ext = isWin ? 'ps1' : 'sh';
    const tmpName = `amr-test-${process.pid}-${Date.now()}-${crypto.randomBytes(4).toString('hex')}.${ext}`;
    const tmpPath = path.join(os.tmpdir(), tmpName);
    fs.writeFileSync(tmpPath, String(testCommand), 'utf8');
    try {
      if (isWin) {
        return await runCommandWithTimeout({
          cmd: 'pwsh',
          args: ['-NoProfile', '-ExecutionPolicy', 'Bypass', '-File', tmpPath],
          cwd,
          timeoutSec: effectiveTimeoutSec,
        });
      }
      return await runCommandWithTimeout({
        cmd: 'sh',
        args: [tmpPath],
        cwd,
        timeoutSec: effectiveTimeoutSec,
      });
    } finally {
      try {
        fs.rmSync(tmpPath, { force: true });
      } catch {}
    }
  }

  if (process.platform === 'win32') {
    return runCommandWithTimeout({
      cmd: 'pwsh',
      args: ['-NoProfile', '-Command', testCommand],
      cwd,
      timeoutSec: effectiveTimeoutSec,
    });
  }
  return runCommandWithTimeout({
    cmd: 'sh',
    args: ['-c', testCommand],
    cwd,
    timeoutSec: effectiveTimeoutSec,
  });
}
