import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { parseAndValidateSpec } from '../src/spec.js';
import { runCommandWithTimeout } from '../src/process.js';
import { renderReportMarkdown } from '../src/report.js';
import { ZCodeObserver } from '../src/zcode_observer.js';
import { cmdStatus } from '../src/commands/status.js';
import { cmdWatch } from '../src/commands/watch.js';
import { EXIT_TIMEOUT, EXIT_VALIDATION } from '../src/errors.js';

function makeSpecMd(extraFields = '') {
  return `---
id: demo-obs
executor: glm-high
allowed_paths:
  - src/**
timeout_sec: 900
${extraFields}---

# 目标
验证可观测性与宽限机制。
`;
}

test('parseAndValidateSpec supports max_timeout_sec=0 (unlimited) and positive >= timeout_sec, rejects invalid values', () => {
  const avail = new Set(['glm-high']);

  const unlimited = parseAndValidateSpec(makeSpecMd('max_timeout_sec: 0\n'), avail);
  assert.equal(unlimited.timeout_sec, 900);
  assert.equal(unlimited.max_timeout_sec, 0);

  const bounded = parseAndValidateSpec(makeSpecMd('max_timeout_sec: 3600\n'), avail);
  assert.equal(bounded.max_timeout_sec, 3600);

  const omitted = parseAndValidateSpec(makeSpecMd(''), avail);
  assert.equal(omitted.max_timeout_sec, null);

  assert.throws(
    () => parseAndValidateSpec(makeSpecMd('max_timeout_sec: -10\n'), avail),
    (err) => err.exitCode === EXIT_VALIDATION && /max_timeout_sec/.test(err.message)
  );

  assert.throws(
    () => parseAndValidateSpec(makeSpecMd('max_timeout_sec: 300\n'), avail),
    (err) => err.exitCode === EXIT_VALIDATION && /max_timeout_sec/.test(err.message)
  );
});

test('ZCodeObserver binds sessionId strictly by worktreePath across concurrent sessions and tracks reasoning/tools/turn.completed', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'amr-zcode-obs-'));
  try {
    const today = new Date().toISOString().slice(0, 10);
    const logFile = path.join(dir, `zcode-${today}.jsonl`);
    const progressPath = path.join(dir, 'progress.json');
    const timelinePath = path.join(dir, 'timeline.log');
    const myWt = 'D:\\repo.amr-wt\\task-a';
    const otherWt = 'D:\\repo.amr-wt\\task-b';
    const startMs = Date.now();

    // 预写入历史旧日志，验证不会误读历史会话
    const oldLine = JSON.stringify({
      timestamp: new Date(startMs - 60000).toISOString(),
      event: 'bootstrap.app.startup.completed',
      sessionId: 'sess_old_history',
      context: { workingDirectory: myWt },
    });
    fs.writeFileSync(logFile, `${oldLine}\n`, 'utf8');

    const linesEmitted = [];
    const obs = new ZCodeObserver({
      worktreePath: myWt,
      logDir: dir,
      progressPath,
      timelinePath,
      startMs,
      onEventLine: (line) => linesEmitted.push(line),
    });

    // 追加并发的另一个任务日志 + 本任务启动日志
    const t0 = new Date(startMs + 500).toISOString();
    const t1 = new Date(startMs + 2000).toISOString();
    const t2 = new Date(startMs + 5000).toISOString();
    const t3 = new Date(startMs + 120000).toISOString();
    const t4 = new Date(startMs + 125000).toISOString();
    const t5 = new Date(startMs + 126000).toISOString();
    const t6 = new Date(startMs + 130000).toISOString();

    const batch1 = [
      {
        timestamp: t0,
        event: 'bootstrap.app.startup.completed',
        sessionId: 'sess_other_task',
        traceId: 'trace-other',
        context: { workingDirectory: otherWt },
      },
      {
        timestamp: t0,
        event: 'bootstrap.app.startup.completed',
        sessionId: 'sess_my_task',
        traceId: 'trace-my',
        context: { workingDirectory: 'd:/repo.amr-wt/task-a' },
      },
      {
        timestamp: t1,
        event: 'model.request.started',
        sessionId: 'sess_my_task',
        context: { iteration: 1 },
      },
      {
        timestamp: t2,
        event: 'ttft.model.first_content',
        sessionId: 'sess_my_task',
        context: { providerId: 'bigmodel-api', modelId: 'GLM-5.4', outputKind: 'reasoning' },
      },
      // 并发任务完成不应污染本任务
      {
        timestamp: t2,
        event: 'turn.completed',
        sessionId: 'sess_other_task',
        context: { toolCallCount: 99 },
      },
    ];
    fs.appendFileSync(logFile, `${batch1.map((x) => JSON.stringify(x)).join('\n')}\n`, 'utf8');

    obs.poll(startMs + 6000);
    let snap = obs.getSummary();
    assert.equal(snap.sessionId, 'sess_my_task');
    assert.equal(snap.traceId, 'trace-my');
    assert.equal(snap.providerId, 'bigmodel-api');
    assert.equal(snap.modelId, 'GLM-5.4');
    assert.equal(snap.phase, 'thinking');
    assert.equal(snap.turnCompleted, false);
    assert.equal(obs.isActive(startMs + 6000), true);

    // 追加思考结束、工具调用、turn.completed
    const batch2 = [
      {
        timestamp: t3,
        event: 'ttft.model.first_text',
        sessionId: 'sess_my_task',
        durationMs: 118000,
        context: { providerId: 'bigmodel-api', modelId: 'GLM-5.4' },
      },
      {
        timestamp: t4,
        event: 'model.sdk.stream.completed',
        sessionId: 'sess_my_task',
        durationMs: 123000,
        context: {
          providerId: 'bigmodel-api',
          modelId: 'GLM-5.4',
          reasoningDeltaChars: 42000,
          usage: { inputTokens: 88000, outputTokens: 15000, totalTokens: 103000 },
        },
      },
      {
        timestamp: t4,
        event: 'model.request.completed',
        module: 'core.runtime',
        sessionId: 'sess_my_task',
        context: { providerId: 'bigmodel-api', modelId: 'GLM-5.4', iteration: 1, totalTokens: 103000 },
      },
      {
        timestamp: t5,
        event: 'tool.call.started',
        sessionId: 'sess_my_task',
        toolCallId: 'call_1',
        context: { toolName: 'Write', iteration: 1 },
      },
      {
        timestamp: t5,
        event: 'tool.bash.process.started',
        sessionId: 'sess_my_task',
        toolCallId: 'call_bg',
        context: { toolName: 'Bash', runInBackground: true },
      },
      {
        timestamp: t6,
        event: 'turn.completed',
        sessionId: 'sess_my_task',
        durationMs: 129500,
        context: { toolCallCount: 5 },
      },
    ];
    fs.appendFileSync(logFile, `${batch2.map((x) => JSON.stringify(x)).join('\n')}\n`, 'utf8');

    obs.poll(startMs + 131000);
    snap = obs.getSummary();
    assert.equal(snap.turnCompleted, true);
    assert.equal(snap.phase, 'turn_completed');
    assert.equal(snap.modelCallsCompleted, 1);
    assert.equal(snap.totalTokens, 103000);
    assert.equal(snap.totalReasoningChars, 42000);
    assert.equal(snap.usedBackgroundBash, true);
    assert.ok(snap.maxModelCallSec >= 123);

    // 刚完成 1 秒不触发滞留收口；满 15 秒触发自动收口
    assert.equal(obs.isTurnCompletedStuck(startMs + 131000, 15000), false);
    assert.equal(obs.isTurnCompletedStuck(startMs + 146000, 15000), true);

    assert.equal(fs.existsSync(progressPath), true);
    assert.equal(fs.existsSync(timelinePath), true);
    assert.ok(linesEmitted.length >= 3);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('runCommandWithTimeout auto-recovers hanging process when shouldFinishEarly fires (turn.completed grace)', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'amr-proc-early-'));
  try {
    let ticks = 0;
    const res = await runCommandWithTimeout({
      cmd: process.execPath,
      args: ['-e', 'console.log("work done"); setTimeout(() => {}, 30000);'],
      cwd: dir,
      timeoutSec: 10,
      pollIntervalMs: 60,
      shouldFinishEarly: () => {
        ticks++;
        if (ticks >= 3) {
          return { finish: true, reason: 'turn.completed 后进程滞留，自动收口' };
        }
        return { finish: false };
      },
    });
    assert.equal(res.exitCode, 0);
    assert.equal(res.timedOut, false);
    assert.equal(res.completedGracefullyAfterTurn, true);
    assert.match(res.stdout, /work done/);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('runCommandWithTimeout extends past soft timeout when active and exits 0 upon natural completion', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'amr-proc-extend-'));
  try {
    let extendCalls = 0;
    const res = await runCommandWithTimeout({
      cmd: process.execPath,
      args: ['-e', 'setTimeout(() => { console.log("finished after soft timeout"); }, 1600);'],
      cwd: dir,
      timeoutSec: 1,
      maxTimeoutSec: 5,
      softExtendSec: 1,
      pollIntervalMs: 80,
      shouldExtend: () => {
        extendCalls++;
        return { extend: true, reason: 'model thinking' };
      },
    });
    assert.equal(res.exitCode, 0);
    assert.equal(res.timedOut, false);
    assert.ok(extendCalls >= 1);
    assert.ok(res.extensionsCount >= 1);
    assert.match(res.stdout, /finished after soft timeout/);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('runCommandWithTimeout waits without hard limit when maxTimeoutSec is 0', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'amr-proc-unlimited-'));
  try {
    let observedSoftMark = false;
    const res = await runCommandWithTimeout({
      cmd: process.execPath,
      args: ['-e', 'setTimeout(() => { console.log("done unlimited"); }, 1500);'],
      cwd: dir,
      timeoutSec: 1,
      maxTimeoutSec: 0,
      softExtendSec: 1,
      pollIntervalMs: 80,
      shouldExtend: () => {
        observedSoftMark = true;
        return { extend: true, reason: 'unlimited wait' };
      },
    });
    assert.equal(res.exitCode, 0);
    assert.equal(res.timedOut, false);
    assert.equal(observedSoftMark, true);
    assert.match(res.stdout, /done unlimited/);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('runCommandWithTimeout still enforces hard maxTimeoutSec (> 0) and returns 124', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'amr-proc-hardcap-'));
  try {
    const res = await runCommandWithTimeout({
      cmd: process.execPath,
      args: ['-e', 'setTimeout(() => {}, 30000);'],
      cwd: dir,
      timeoutSec: 1,
      maxTimeoutSec: 2,
      softExtendSec: 1,
      pollIntervalMs: 80,
      shouldExtend: () => ({ extend: true, reason: 'still running' }),
    });
    assert.equal(res.timedOut, true);
    assert.equal(res.exitCode, EXIT_TIMEOUT);
    assert.ok(res.extensionsCount >= 1);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('renderReportMarkdown includes EXECUTION TIMELINE when telemetry is present', () => {
  const md = renderReportMarkdown({
    taskId: 'phase3-test',
    executor: 'glm-high',
    attempt: 1,
    status: 'PASS',
    checks: {
      scope: { status: 'PASS', detail: '3 in-scope' },
      mainRepo: { status: 'PASS', detail: 'clean' },
      test: { status: 'PASS', detail: 'exit=0 (2.1s)' },
      timeout: { status: 'PASS', detail: '1120s / 900s (extended x1, auto-closed after turn.completed)' },
      executor: { status: 'PASS', detail: 'exit=0' },
      modelRoute: { status: 'PASS', detail: 'bigmodel-api/GLM-5.4' },
    },
    telemetry: {
      phase: 'turn_completed',
      iteration: 4,
      modelCallsCompleted: 6,
      maxModelCallSec: 473,
      toolCallCount: 18,
      totalTokens: 1250000,
      totalReasoningChars: 98000,
      extensionsCount: 1,
      completedGracefullyAfterTurn: true,
    },
    session: { id: 'sess_abc', resumed: false, reason: '首次执行' },
  });
  assert.match(md, /EXECUTION TIMELINE:/);
  assert.match(md, /max_call=473s/);
  assert.match(md, /tools=18/);
  assert.match(md, /turn\.completed/);
});

test('cmdStatus and cmdWatch surface live progress.json and timeline.log cleanly', async () => {
  const { execFileSync } = await import('node:child_process');
  const repo = fs.mkdtempSync(path.join(os.tmpdir(), 'amr-watch-test-'));
  try {
    execFileSync('git', ['init', '-b', 'main'], { cwd: repo, stdio: 'ignore' });
    const taskDir = path.join(repo, '.git', 'amr', 'tasks', 'demo-watch');
    fs.mkdirSync(taskDir, { recursive: true });
    fs.writeFileSync(
      path.join(taskDir, 'run.json'),
      JSON.stringify({
        id: 'demo-watch',
        lifecycle: 'RUNNING',
        status: 'RUNNING',
        executor: 'glm-high',
        baseBranch: 'main',
        branch: 'amr/demo-watch',
        worktreePath: path.join(repo, 'missing-wt'),
        allowed_paths: ['src/**'],
        attempts: [],
        createdAt: new Date().toISOString(),
        updatedAt: new Date().toISOString(),
      }),
      'utf8'
    );
    fs.writeFileSync(
      path.join(taskDir, 'progress.json'),
      JSON.stringify({
        sessionId: 'sess_live_99',
        providerId: 'bigmodel-api',
        modelId: 'GLM-5.4',
        phase: 'thinking',
        iteration: 3,
        currentCallElapsedSec: 185,
        changedFilesCount: 2,
        totalTokens: 256000,
        elapsedSec: 410,
      }),
      'utf8'
    );
    fs.writeFileSync(
      path.join(taskDir, 'timeline.log'),
      '[amr][+0s] 启动执行端 glm-high\n[amr][+12s] 已绑定 ZCode 会话: sess_live_99\n',
      'utf8'
    );

    const captureStdout = async (fn) => {
      let buf = '';
      const orig = process.stdout.write.bind(process.stdout);
      process.stdout.write = (chunk) => {
        buf += String(chunk);
        return true;
      };
      try {
        await fn();
      } finally {
        process.stdout.write = orig;
      }
      return buf;
    };

    const statusOut = await captureStdout(() => cmdStatus({}, repo));
    assert.match(statusOut, /demo-watch/);
    assert.match(statusOut, /iter 3/);
    assert.match(statusOut, /thinking 3m05s/);
    assert.match(statusOut, /2 files/);
    assert.match(statusOut, /256k tok/);

    const watchOut = await captureStdout(() => cmdWatch('demo-watch', {}, repo));
    assert.match(watchOut, /# amr watch: demo-watch/);
    assert.match(watchOut, /sess_live_99/);
    assert.match(watchOut, /bigmodel-api\/GLM-5\.4/);
    assert.match(watchOut, /已绑定 ZCode 会话/);
  } finally {
    fs.rmSync(repo, { recursive: true, force: true });
  }
});
