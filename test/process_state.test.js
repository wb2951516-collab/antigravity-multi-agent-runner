import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { decodeOutputBuffer, runCommandWithTimeout, runShellTest } from '../src/process.js';
import {
  acquireMergeLock,
  releaseMergeLock,
  appendMergeLog,
  readMergeLog,
  getAmrRoot,
} from '../src/state.js';
import { EXIT_TIMEOUT, EXIT_VALIDATION } from '../src/errors.js';

test('runCommandWithTimeout captures UTF-8 stdout/stderr to log file and exits cleanly', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'amr-proc-test-'));
  const logFile = path.join(dir, 'raw.log');
  try {
    const res = await runCommandWithTimeout({
      cmd: process.execPath,
      args: ['-e', 'console.log("你好世界"); console.error("告警文本");'],
      cwd: dir,
      timeoutSec: 10,
      logFile,
    });
    assert.equal(res.exitCode, 0);
    assert.equal(res.timedOut, false);
    assert.match(res.stdout, /你好世界/);
    assert.match(res.stderr, /告警文本/);
    const raw = fs.readFileSync(logFile, 'utf8');
    assert.match(raw, /你好世界/);
    assert.match(raw, /告警文本/);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('runCommandWithTimeout kills process tree on timeout and returns 124', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'amr-proc-timeout-'));
  const logFile = path.join(dir, 'raw.log');
  try {
    const res = await runCommandWithTimeout({
      cmd: process.execPath,
      args: ['-e', 'console.log("hanging"); setTimeout(() => {}, 30000);'],
      cwd: dir,
      timeoutSec: 1,
      logFile,
    });
    assert.equal(res.timedOut, true);
    assert.equal(res.exitCode, EXIT_TIMEOUT);
    assert.ok(res.durationSec < 10);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('runShellTest enforces minimum timeout floor so short executor timeouts do not kill pwsh test startup', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'amr-shell-test-floor-'));
  try {
    const res = await runShellTest('node -e "setTimeout(() => console.log(\'shell-ok\'), 1200)"', dir, 1);
    assert.equal(res.exitCode, 0);
    assert.equal(res.timedOut, false);
    assert.match(res.stdout, /shell-ok/);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('runShellTest executes multiline script via temp script file without losing $var or polluting cwd', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'amr-shell-multiline-'));
  try {
    const multilineScript =
      process.platform === 'win32'
        ? [
            "$fe = 'workstation-cloud/frontend'",
            '$cwdName = Split-Path -Leaf (Get-Location).Path',
            '$sp = $MyInvocation.MyCommand.Path',
            'Write-Output "FE=$fe|CWD=$cwdName|SCRIPT=$sp"',
          ].join('\n')
        : [
            'fe="workstation-cloud/frontend"',
            'cwdName="$(basename "$(pwd)")"',
            'echo "FE=$fe|CWD=$cwdName|SCRIPT=$0"',
          ].join('\n');

    const res = await runShellTest(multilineScript, dir, 30);
    assert.equal(res.exitCode, 0, res.stdout + res.stderr);
    assert.equal(res.timedOut, false);
    assert.match(res.stdout, new RegExp(`FE=workstation-cloud/frontend\\|CWD=${path.basename(dir)}`));
    const scriptMatch = res.stdout.match(/SCRIPT=([^\r\n]+)/);
    assert.ok(scriptMatch && scriptMatch[1].trim(), `expected temp script path, got stdout: ${res.stdout}`);
    const scriptPath = scriptMatch[1].trim();
    assert.match(path.basename(scriptPath), /^amr-test-.*\.(ps1|sh)$/);
    assert.equal(fs.existsSync(scriptPath), false, 'temp script should be cleaned up after run');
    // 确认没有在 worktree/cwd 内残留临时脚本
    assert.deepEqual(fs.readdirSync(dir), []);

    // 非零退出码正确透传
    const failScript =
      process.platform === 'win32'
        ? "$code = 7\nWrite-Output 'about-to-fail'\nexit $code"
        : 'code=7\necho about-to-fail\nexit $code';
    const failRes = await runShellTest(failScript, dir, 30);
    assert.equal(failRes.exitCode, 7);
    assert.match(failRes.stdout, /about-to-fail/);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('decodeOutputBuffer preserves UTF-8 and decodes GB18030 cleanly on Windows without mojibake', () => {
  assert.equal(decodeOutputBuffer(Buffer.from('你好 UTF-8', 'utf8')), '你好 UTF-8');
  // "术语不会被识别为 cmdlet" 的 GB18030/GBK 字节流（在非 UTF-8 环境下模拟 Windows pwsh 报错）
  const gbkBytes = Buffer.from([
    0xca, 0xf5, 0xd3, 0xef, 0xb2, 0xbb, 0xbb, 0xe1, 0xb1, 0xbb, 0xca, 0xb6, 0xb1, 0xf0, 0xce, 0xaa, 0x20,
    0x63, 0x6d, 0x64, 0x6c, 0x65, 0x74,
  ]);
  const decoded = decodeOutputBuffer(gbkBytes);
  if (process.platform === 'win32') {
    assert.equal(decoded, '术语不会被识别为 cmdlet');
  } else {
    assert.match(decoded, /cmdlet/);
  }
});

test('merge.lock blocks live PID, cleans stale PID automatically, and merge.log records ref changes', () => {
  const repo = fs.mkdtempSync(path.join(os.tmpdir(), 'amr-state-test-'));
  fs.mkdirSync(path.join(repo, '.git'), { recursive: true });
  try {
    // 写入一个必然不存在的 stale PID
    const amrRoot = getAmrRoot(repo);
    fs.mkdirSync(amrRoot, { recursive: true });
    const lockPath = path.join(amrRoot, 'merge.lock');
    fs.writeFileSync(lockPath, JSON.stringify({ pid: 99999999, taskId: 'old', acquiredAt: new Date().toISOString() }), 'utf8');

    // 自动清理死锁并获取新锁
    const lock = acquireMergeLock(repo, 'task-a');
    assert.equal(lock.pid, process.pid);

    // 活进程持锁期间再次获取应拒绝（退出码 2）
    assert.throws(
      () => acquireMergeLock(repo, 'task-b'),
      (err) => err.exitCode === EXIT_VALIDATION && /merge\.lock/.test(err.message)
    );

    releaseMergeLock(repo);
    assert.equal(fs.existsSync(lockPath), false);

    // merge.log
    appendMergeLog(repo, {
      taskId: 'task-a',
      ref: 'refs/heads/main',
      oldSha: 'a'.repeat(40),
      newSha: 'b'.repeat(40),
      mergedAt: new Date().toISOString(),
    });
    const logs = readMergeLog(repo);
    assert.equal(logs.length, 1);
    assert.equal(logs[0].taskId, 'task-a');
    assert.equal(logs[0].newSha, 'b'.repeat(40));
  } finally {
    fs.rmSync(repo, { recursive: true, force: true });
  }
});
