import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFileSync, spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { findLatestZCodeSessionForWorktree, detectResumeFailure } from '../src/zcode.js';
import { resolveResumeSessionId } from '../src/commands/retry.js';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const AMR_BIN = path.resolve(__dirname, '..', 'bin', 'amr.js');
const FAKE_EXEC = path.resolve(__dirname, 'fake-executor.js');

test('findLatestZCodeSessionForWorktree returns latest matching sessionId and ignores other worktrees or old logs', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'amr-find-sess-'));
  try {
    const today = new Date().toISOString().slice(0, 10);
    const logFile = path.join(dir, `zcode-${today}.jsonl`);
    const baseMs = Date.now();
    const myWt = 'D:\\repo.amr-wt\\task-resume';
    const otherWt = 'D:\\repo.amr-wt\\task-other';

    const lines = [
      {
        timestamp: new Date(baseMs - 120_000).toISOString(),
        event: 'bootstrap.app.startup.completed',
        sessionId: 'sess_too_old',
        context: { workingDirectory: myWt },
      },
      {
        timestamp: new Date(baseMs + 1000).toISOString(),
        event: 'bootstrap.app.startup.completed',
        sessionId: 'sess_first_match',
        context: { workingDirectory: 'd:/repo.amr-wt/task-resume' },
      },
      {
        timestamp: new Date(baseMs + 2000).toISOString(),
        event: 'bootstrap.app.startup.completed',
        sessionId: 'sess_other_wt',
        context: { workingDirectory: otherWt },
      },
      {
        timestamp: new Date(baseMs + 3000).toISOString(),
        event: 'bootstrap.app.startup.runtime_config.completed',
        sessionId: 'sess_latest_match',
        context: { workingDirectory: myWt },
      },
    ];
    fs.writeFileSync(logFile, `${lines.map((x) => JSON.stringify(x)).join('\n')}\n`, 'utf8');

    const found = findLatestZCodeSessionForWorktree({
      worktreePath: myWt,
      sinceMs: baseMs,
      logDir: dir,
    });
    assert.equal(found, 'sess_latest_match');

    const notFound = findLatestZCodeSessionForWorktree({
      worktreePath: 'D:\\repo.amr-wt\\nonexistent',
      sinceMs: baseMs,
      logDir: dir,
    });
    assert.equal(notFound, null);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('detectResumeFailure identifies genuine resume errors without false positives', () => {
  const err1 = detectResumeFailure({
    exitCode: 1,
    stderr: 'Error: Session not found: sess_broken_123',
    stdout: '',
    isQuotaExhausted: false,
  });
  assert.equal(err1.isResumeFailure, true);
  assert.match(err1.reason, /Session not found/i);

  const err2 = detectResumeFailure({
    exitCode: 1,
    zcodeTraceError: 'session_corrupted | unable to load rollout',
    isQuotaExhausted: false,
  });
  assert.equal(err2.isResumeFailure, true);
  assert.match(err2.reason, /session_corrupted/i);

  // 短时间内非零退出且无模型调用、无文件改动 -> 视为续跑启动失败
  const fastFail = detectResumeFailure({
    exitCode: 1,
    stderr: 'unknown resume crash',
    durationSec: 2.3,
    modelCallsStarted: 0,
    hadNewFileChanges: false,
    isQuotaExhausted: false,
  });
  assert.equal(fastFail.isResumeFailure, true);

  // 正常退出 0 绝不误判
  assert.equal(
    detectResumeFailure({ exitCode: 0, stdout: 'fixed Session not found bug', isQuotaExhausted: false }).isResumeFailure,
    false
  );

  // 额度耗尽绝不误判为续跑失败
  assert.equal(
    detectResumeFailure({ exitCode: 1, stderr: '429 rate_limit_exceeded', isQuotaExhausted: true }).isResumeFailure,
    false
  );

  // 已经发起过模型调用后的普通失败不是续跑失败
  assert.equal(
    detectResumeFailure({
      exitCode: 1,
      stderr: 'tool execution failed',
      durationSec: 5,
      modelCallsStarted: 2,
      hadNewFileChanges: false,
      isQuotaExhausted: false,
    }).isResumeFailure,
    false
  );
});

test('resolveResumeSessionId backfills from progress.json, same-executor attempts, and ZCode log when runState.sessionId is null', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'amr-resolve-sid-'));
  try {
    const repo = path.join(dir, 'repo');
    const logDir = path.join(dir, 'zcode-log');
    fs.mkdirSync(path.join(repo, '.git', 'amr', 'tasks', 't1'), { recursive: true });
    fs.mkdirSync(logDir, { recursive: true });

    const wtPath = path.join(dir, 'repo.amr-wt', 't1');
    const taskDir = path.join(repo, '.git', 'amr', 'tasks', 't1');

    // 1) progress.json 回填
    fs.writeFileSync(path.join(taskDir, 'progress.json'), JSON.stringify({ sessionId: 'sess_from_progress' }), 'utf8');
    const rProg = resolveResumeSessionId(
      repo,
      { id: 't1', executor: 'glm-high', sessionId: null, worktreePath: wtPath, attempts: [], createdAt: new Date().toISOString() },
      { cliName: 'zcode', logDir }
    );
    assert.equal(rProg.sessionId, 'sess_from_progress');
    assert.equal(rProg.source, 'progress.json');

    // 2) 清掉 progress.json -> 从同执行端历史 attempts 回填
    fs.unlinkSync(path.join(taskDir, 'progress.json'));
    const rAtt = resolveResumeSessionId(
      repo,
      {
        id: 't1',
        executor: 'glm-high',
        sessionId: null,
        worktreePath: wtPath,
        attempts: [
          { attempt: 1, executor: 'glm-high', session: { id: 'sess_from_attempt_1' } },
          { attempt: 2, executor: 'kimi', session: { id: 'session_other_exec' } },
        ],
        createdAt: new Date().toISOString(),
      },
      { cliName: 'zcode', logDir }
    );
    assert.equal(rAtt.sessionId, 'sess_from_attempt_1');
    assert.equal(rAtt.source, 'attempts');

    // 3) attempts 也无记录 -> 从 ZCode jsonl 日志按 worktreePath 反查
    const today = new Date().toISOString().slice(0, 10);
    fs.writeFileSync(
      path.join(logDir, `zcode-${today}.jsonl`),
      `${JSON.stringify({
        timestamp: new Date().toISOString(),
        event: 'bootstrap.app.startup.completed',
        sessionId: 'sess_from_zcode_log',
        context: { workingDirectory: wtPath },
      })}\n`,
      'utf8'
    );
    const rLog = resolveResumeSessionId(
      repo,
      {
        id: 't1',
        executor: 'glm-high',
        sessionId: null,
        worktreePath: wtPath,
        attempts: [],
        createdAt: new Date(Date.now() - 5000).toISOString(),
      },
      { cliName: 'zcode', logDir }
    );
    assert.equal(rLog.sessionId, 'sess_from_zcode_log');
    assert.equal(rLog.source, 'zcode-log');
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('E2E WP3: timeout captures sessionId via observer -> retry resumes with --resume; broken resume auto-falls back to new session with explicit reason', () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'amr-wp3-e2e-'));
  try {
    const repo = path.join(root, 'repo');
    const logDir = path.join(root, 'zcode-logs');
    const fpStore = path.join(root, 'fp.json');
    fs.mkdirSync(repo, { recursive: true });
    fs.mkdirSync(logDir, { recursive: true });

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
max_retries: 3
clis:
  zcode:
    cmd: [${JSON.stringify(process.execPath)}, ${JSON.stringify(FAKE_EXEC)}]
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
          ...extraEnv,
        },
      });
      return { exitCode: res.status ?? 1, stdout: res.stdout || '', stderr: res.stderr || '' };
    };

    // 场景 A：首跑硬超时 (stdout 为空)，观测器回填 sessionId -> retry 续跑成功 (resumed: yes)
    const specA = path.join(root, 'spec-a.md');
    fs.writeFileSync(
      specA,
      `---
id: wp3-resume-ok
executor: glm-test
allowed_paths:
  - src/auth/**
  - tests/auth/**
test: node tests/auth/login.test.js
timeout_sec: 1
max_timeout_sec: 1
---
验证超时后通过观测器回填 sessionId 并续跑
`,
      'utf8'
    );
    const r1 = runAmr(['run', '--spec', specA], { FAKE_SCENARIO: 'zcode-timeout-with-log' });
    assert.equal(r1.exitCode, 124, r1.stdout + r1.stderr);
    assert.match(r1.stdout, /SESSION: sess_obs_backfill_001/);

    const fbA = path.join(root, 'fb-a.md');
    fs.writeFileSync(fbA, '请继续完成 login.js 并通过单测', 'utf8');
    const r2 = runAmr(['retry', 'wp3-resume-ok', '--feedback', fbA], { FAKE_SCENARIO: 'zcode-resume-ok' });
    assert.equal(r2.exitCode, 0, r2.stdout + r2.stderr);
    assert.match(r2.stdout, /STATUS: PASS/);
    assert.match(r2.stdout, /SESSION: sess_obs_backfill_001 \(resumed: yes/);
    assert.match(r2.stdout, /resumedFrom=sess_obs_backfill_001/);

    // 场景 B：--resume 报错 session_not_found -> 同一次 retry 自动回退为新会话并写明原因，不消耗额外重试次数
    const specB = path.join(root, 'spec-b.md');
    fs.writeFileSync(
      specB,
      `---
id: wp3-resume-fallback
executor: glm-test
allowed_paths:
  - src/billing/**
  - tests/billing/**
test: node tests/billing/bill.test.js
timeout_sec: 1
max_timeout_sec: 1
---
验证 --resume 失败时自动回退新会话
`,
      'utf8'
    );
    const rb1 = runAmr(['run', '--spec', specB], { FAKE_SCENARIO: 'zcode-timeout-with-log' });
    assert.equal(rb1.exitCode, 124, rb1.stdout + rb1.stderr);

    // 模拟 run.json 里 sessionId 丢失但 progress.json / 日志里仍有，验证仍先尝试续跑、失败后再自动回退
    const runJsonPathB = path.join(repo, '.git', 'amr', 'tasks', 'wp3-resume-fallback', 'run.json');
    const runObjB = JSON.parse(fs.readFileSync(runJsonPathB, 'utf8'));
    runObjB.sessionId = null;
    fs.writeFileSync(runJsonPathB, JSON.stringify(runObjB, null, 2), 'utf8');

    const fbB = path.join(root, 'fb-b.md');
    fs.writeFileSync(fbB, '请完成 billing 实现', 'utf8');
    const rb2 = runAmr(['retry', 'wp3-resume-fallback', '--feedback', fbB], {
      FAKE_SCENARIO: 'zcode-resume-fail-fallback',
    });
    assert.equal(rb2.exitCode, 0, rb2.stdout + rb2.stderr);
    assert.match(rb2.stdout, /STATUS: PASS/);
    assert.match(rb2.stdout, /SESSION: sess_fresh_fallback_002 \(resumed: no/);
    assert.match(rb2.stdout, /回退.*新会话|session_not_found|Session not found/i);

    const runAfterB = JSON.parse(fs.readFileSync(runJsonPathB, 'utf8'));
    assert.equal(runAfterB.attempts.length, 2, '自动回退新会话不应额外多记一次 attempt');
    assert.equal(runAfterB.sessionId, 'sess_fresh_fallback_002');
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});
