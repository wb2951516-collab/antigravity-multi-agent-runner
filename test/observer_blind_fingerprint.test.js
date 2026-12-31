import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFileSync, spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { ZCodeObserver, formatProgressBrief } from '../src/zcode_observer.js';
import { runCommandWithTimeout } from '../src/process.js';
import { renderReportMarkdown } from '../src/report.js';
import {
  computeFileSha256,
  resolveZCodeEntryPath,
  collectZCodeFingerprint,
  compareZCodeFingerprint,
} from '../src/zcode.js';
import {
  readVerifiedZCodeFingerprint,
  writeVerifiedZCodeFingerprint,
} from '../src/state.js';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const AMR_BIN = path.resolve(__dirname, '..', 'bin', 'amr.js');
const FAKE_EXEC = path.resolve(__dirname, 'fake-executor.js');

test('ZCodeObserver marks OBSERVER_BLIND when log dir is missing past bindTimeoutMs and falls back to wait-not-kill', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'amr-blind-missing-'));
  try {
    const missingLogDir = path.join(dir, 'nonexistent-log-dir');
    const progressPath = path.join(dir, 'progress.json');
    const timelinePath = path.join(dir, 'timeline.log');
    const startMs = Date.now();
    const lines = [];

    const obs = new ZCodeObserver({
      worktreePath: 'D:\\repo.amr-wt\\task-blind',
      logDir: missingLogDir,
      progressPath,
      timelinePath,
      startMs,
      bindTimeoutMs: 60_000,
      onEventLine: (l) => lines.push(l),
    });

    // 59 秒内尚未判定 BLIND
    let snap = obs.poll(startMs + 59_000);
    assert.equal(snap.observerBlind, false);

    // 满 60 秒仍未匹配到任何事件 -> 标 OBSERVER_BLIND，且 isActive=true（不强杀）、isTurnCompletedStuck=false
    snap = obs.poll(startMs + 60_500);
    assert.equal(snap.observerBlind, true);
    assert.equal(snap.phase, 'observer_blind');
    assert.match(snap.observerBlindReason, /不存在|未匹配|未发现/);
    assert.equal(obs.isActive(startMs + 60_500), true);
    assert.equal(obs.isTurnCompletedStuck(startMs + 90_000, 15_000), false);
    assert.match(formatProgressBrief(snap), /OBSERVER_BLIND/);
    assert.ok(lines.some((l) => /OBSERVER_BLIND/.test(l)));

    // 再次 poll 不会重复刷屏警告
    const warnCountBefore = lines.filter((l) => /OBSERVER_BLIND/.test(l)).length;
    obs.poll(startMs + 65_000);
    const warnCountAfter = lines.filter((l) => /OBSERVER_BLIND/.test(l)).length;
    assert.equal(warnCountAfter, warnCountBefore);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('ZCodeObserver marks OBSERVER_BLIND when log schema is unknown even if sessionIdHint is provided', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'amr-blind-schema-'));
  try {
    const today = new Date().toISOString().slice(0, 10);
    const logFile = path.join(dir, `zcode-${today}.jsonl`);
    const startMs = Date.now();
    fs.writeFileSync(logFile, '', 'utf8');

    const obs = new ZCodeObserver({
      worktreePath: 'D:\\repo.amr-wt\\task-schema',
      logDir: dir,
      sessionIdHint: 'sess_prev_retry_1',
      startMs,
      bindTimeoutMs: 60_000,
    });

    // 写入完全改版的新格式日志（不含可识别的 event/sessionId/workingDirectory）
    const unknownLines = [
      JSON.stringify({ ts: new Date(startMs + 1000).toISOString(), kind: 'v2_boot', cwd: 'D:\\repo.amr-wt\\task-schema' }),
      JSON.stringify({ ts: new Date(startMs + 2000).toISOString(), kind: 'v2_turn_step', sid: 'new_format_id' }),
    ];
    fs.appendFileSync(logFile, `${unknownLines.join('\n')}\n`, 'utf8');

    const snap = obs.poll(startMs + 61_000);
    assert.equal(snap.observerBlind, true);
    assert.equal(snap.matchedEventCount, 0);
    assert.match(snap.observerBlindReason, /格式|匹配/);
    assert.equal(obs.isActive(startMs + 61_000), true);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('runCommandWithTimeout waits for natural completion without killing when observer goes OBSERVER_BLIND', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'amr-blind-wait-'));
  try {
    const obs = new ZCodeObserver({
      worktreePath: dir,
      logDir: path.join(dir, 'no-logs'),
      startMs: Date.now(),
      bindTimeoutMs: 150,
    });

    const res = await runCommandWithTimeout({
      cmd: process.execPath,
      args: ['-e', 'setTimeout(() => { console.log("completed while blind"); }, 1400);'],
      cwd: dir,
      timeoutSec: 1,
      maxTimeoutSec: 0,
      softExtendSec: 1,
      pollIntervalMs: 80,
      onTick: () => obs.poll(Date.now()),
      shouldExtend: () => {
        const snap = obs.poll(Date.now());
        if (snap.observerBlind) {
          return { extend: true, reason: 'OBSERVER_BLIND wait-not-kill' };
        }
        return { extend: obs.isActive(Date.now()), reason: 'active' };
      },
      shouldFinishEarly: () => {
        const snap = obs.poll(Date.now());
        if (snap.observerBlind) return { finish: false };
        return { finish: obs.isTurnCompletedStuck(Date.now(), 15_000) };
      },
    });

    assert.equal(res.exitCode, 0);
    assert.equal(res.timedOut, false);
    assert.match(res.stdout, /completed while blind/);
    assert.equal(obs.getSummary().observerBlind, true);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('renderReportMarkdown surfaces OBSERVER_BLIND clearly in telemetry and notice', () => {
  const md = renderReportMarkdown({
    taskId: 'blind-report-demo',
    executor: 'glm-high',
    attempt: 1,
    status: 'PASS',
    checks: {
      scope: { status: 'PASS', detail: '1 in-scope' },
      mainRepo: { status: 'PASS', detail: 'clean' },
      test: { status: 'PASS', detail: 'exit=0 (0.5s)' },
      timeout: { status: 'PASS', detail: '75s / 60s (extended x1, no hard cap)' },
      executor: { status: 'PASS', detail: 'exit=0' },
    },
    telemetry: {
      phase: 'observer_blind',
      iteration: 0,
      modelCallsCompleted: 0,
      maxModelCallSec: 0,
      toolCallCount: 0,
      totalTokens: 0,
      observerBlind: true,
      observerBlindReason: '启动 60s 内未发现当前任务的 ZCode 日志事件',
    },
    session: { id: 'sess_stdout_1', resumed: false, reason: '首次执行' },
  });

  assert.match(md, /OBSERVER_BLIND/);
  assert.match(md, /amr doctor/);
});

test('ZCode fingerprint helper computes sha256 + version, persists verified baseline, and warns on mismatch', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'amr-fp-unit-'));
  try {
    const fakeCli = path.join(dir, 'zcode.cjs');
    const fpStore = path.join(dir, 'zcode-fingerprint.json');
    fs.writeFileSync(fakeCli, 'console.log("zcode 0.18.4");\n', 'utf8');

    assert.equal(resolveZCodeEntryPath([process.execPath, fakeCli]), fakeCli);
    const sha1 = computeFileSha256(fakeCli);
    assert.match(sha1, /^[a-f0-9]{64}$/);

    const fp1 = await collectZCodeFingerprint({ cmdArray: [process.execPath, fakeCli], cwd: dir });
    assert.equal(fp1.entryPath, fakeCli);
    assert.equal(fp1.sha256, sha1);
    assert.equal(fp1.cliVersion, '0.18.4');

    // 无基线 -> WARN
    const cmpMissing = compareZCodeFingerprint(fp1, readVerifiedZCodeFingerprint(fpStore));
    assert.equal(cmpMissing.status, 'WARN');
    assert.equal(cmpMissing.missingBaseline, true);

    // 写入已验证基线后 -> OK
    writeVerifiedZCodeFingerprint({ ...fp1, verifiedAt: '2027-01-01T00:00:00.000Z', taskId: 'smoke-1' }, fpStore);
    const cmpOk = compareZCodeFingerprint(fp1, readVerifiedZCodeFingerprint(fpStore));
    assert.equal(cmpOk.status, 'OK');
    assert.equal(cmpOk.changed, false);

    // 模拟 ZCode 自动升级重新构建 zcode.cjs（版本号未变但文件内容变化）-> WARN
    fs.writeFileSync(fakeCli, '// rebuilt 4.2.4\nconsole.log("zcode 0.18.4");\n', 'utf8');
    const fp2 = await collectZCodeFingerprint({ cmdArray: [process.execPath, fakeCli], cwd: dir });
    assert.notEqual(fp2.sha256, sha1);
    const cmpChanged = compareZCodeFingerprint(fp2, readVerifiedZCodeFingerprint(fpStore));
    assert.equal(cmpChanged.status, 'WARN');
    assert.equal(cmpChanged.changed, true);
    assert.match(cmpChanged.reason, /变化|实测/);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('E2E WP2: run records cliFingerprint in run.json, detects OBSERVER_BLIND, and doctor warns on sha256 change', () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'amr-wp2-e2e-'));
  try {
    const repo = path.join(root, 'repo');
    const logDir = path.join(root, 'zcode-logs');
    const fpStore = path.join(root, 'verified-fp.json');
    const fakeZcode = path.join(root, 'fake-zcode.mjs');
    fs.mkdirSync(repo, { recursive: true });
    fs.mkdirSync(logDir, { recursive: true });

    // 复制 fake-executor 作为可修改内容的 fake-zcode.cjs，用于模拟升级导致 sha256 变化
    fs.copyFileSync(FAKE_EXEC, fakeZcode);

    execFileSync('git', ['init', '-b', 'main'], { cwd: repo });
    execFileSync('git', ['config', 'user.name', 'amr-e2e'], { cwd: repo });
    execFileSync('git', ['config', 'user.email', 'amr-e2e@local'], { cwd: repo });
    fs.writeFileSync(path.join(repo, 'package.json'), '{"name":"demo","type":"module"}\n', 'utf8');
    execFileSync('git', ['add', '.'], { cwd: repo });
    execFileSync('git', ['-c', 'commit.gpgsign=false', 'commit', '-m', 'chore: init'], { cwd: repo });

    const globalCfg = path.join(root, 'executors.yaml');
    fs.writeFileSync(
      globalCfg,
      `
clis:
  zcode:
    cmd: [${JSON.stringify(process.execPath)}, ${JSON.stringify(fakeZcode)}]
    prompt_args: [-p, '{prompt}', --cwd, '{cwd}', --json]
    resume_args: [--resume, '{session}']
    session_regex: 'sess_[A-Za-z0-9_-]+'
    output_format: zcode-json
    help_args: [--help]
executors:
  glm-test: { cli: zcode }
`,
      'utf8'
    );

    const runAmr = (args, extraEnv = {}) => {
      const res = spawnSync(process.execPath, [AMR_BIN, ...args], {
        cwd: repo,
        encoding: 'utf8',
        env: {
          ...process.env,
          AMR_CONFIG_PATH: globalCfg,
          AMR_FINGERPRINT_PATH: fpStore,
          ZCODE_LOG_DIR: logDir,
          AMR_OBSERVER_BIND_TIMEOUT_MS: '150',
          ...extraEnv,
        },
      });
      return { exitCode: res.status ?? 1, stdout: res.stdout || '', stderr: res.stderr || '' };
    };

    // 1) 无基线时 doctor 返回 0 但给出指纹 WARN
    const docBefore = runAmr(['doctor']);
    assert.equal(docBefore.exitCode, 0, docBefore.stdout + docBefore.stderr);
    assert.match(docBefore.stdout, /WARN.*指纹|尚未记录/);

    // 2) 跑一个无日志写入的慢任务 -> 超过 150ms 标 OBSERVER_BLIND，且软超时 1s 不强杀，等自然完成
    const specBlind = path.join(root, 'spec-blind.md');
    fs.writeFileSync(
      specBlind,
      `---
id: wp2-blind-run
executor: glm-test
allowed_paths:
  - src/auth/**
  - tests/auth/**
test: node tests/auth/login.test.js
timeout_sec: 1
---
验证 OBSERVER_BLIND 只等不杀且记录指纹
`,
      'utf8'
    );
    const rBlind = runAmr(['run', '--spec', specBlind], { FAKE_SCENARIO: 'slow-ok' });
    assert.equal(rBlind.exitCode, 0, rBlind.stdout + rBlind.stderr);
    assert.match(rBlind.stdout, /STATUS: PASS/);
    assert.match(rBlind.stdout, /OBSERVER_BLIND/);

    const runJsonBlind = JSON.parse(
      fs.readFileSync(path.join(repo, '.git', 'amr', 'tasks', 'wp2-blind-run', 'run.json'), 'utf8')
    );
    assert.equal(runJsonBlind.cliFingerprint.sha256, computeFileSha256(fakeZcode));
    assert.equal(runJsonBlind.cliFingerprint.cliVersion, '0.18.4');
    assert.equal(runJsonBlind.cliFingerprint.observerVerified, false);
    // 盲跑不应更新已验证指纹基线
    assert.equal(fs.existsSync(fpStore), false);

    // 3) 跑一个正常写 ZCode 日志的任务 -> 观测验证通过，写入已验证基线
    const specVerified = path.join(root, 'spec-verified.md');
    fs.writeFileSync(
      specVerified,
      `---
id: wp2-verified-run
executor: glm-test
allowed_paths:
  - src/billing/**
  - tests/billing/**
test: node tests/billing/bill.test.js
---
验证正常观测并更新指纹基线
`,
      'utf8'
    );
    const rVer = runAmr(['run', '--spec', specVerified], { FAKE_SCENARIO: 'zcode-logged-parallel-b' });
    assert.equal(rVer.exitCode, 0, rVer.stdout + rVer.stderr);
    assert.match(rVer.stdout, /STATUS: PASS/);
    assert.doesNotMatch(rVer.stdout, /OBSERVER_BLIND/);

    const runJsonVer = JSON.parse(
      fs.readFileSync(path.join(repo, '.git', 'amr', 'tasks', 'wp2-verified-run', 'run.json'), 'utf8')
    );
    assert.equal(runJsonVer.cliFingerprint.observerVerified, true);
    assert.equal(fs.existsSync(fpStore), true);

    // 4) 指纹一致时 doctor 显示 OK
    const docOk = runAmr(['doctor', '--json']);
    assert.equal(docOk.exitCode, 0);
    const docOkObj = JSON.parse(docOk.stdout);
    assert.equal(docOkObj.clis.zcode.fingerprint.status, 'OK');

    // 5) 修改 fake-zcode.cjs 模拟版本升级 -> doctor 发出指纹变更 WARN
    fs.appendFileSync(fakeZcode, '\n// simulated upgrade\n', 'utf8');
    const docWarn = runAmr(['doctor']);
    assert.equal(docWarn.exitCode, 0, docWarn.stdout + docWarn.stderr);
    assert.match(docWarn.stdout, /WARN/);
    assert.match(docWarn.stdout, /指纹/);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});
