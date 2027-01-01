import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFileSync, spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { ZCodeObserver } from '../src/zcode_observer.js';
import { renderReportMarkdown } from '../src/report.js';
import { buildShortPrompt, renderWorkerRulesMarkdown } from '../src/runner.js';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const AMR_BIN = path.resolve(__dirname, '..', 'bin', 'amr.js');
const FAKE_EXEC = path.resolve(__dirname, 'fake-executor.js');

test('ZCodeObserver aggregates prompt cache hit rate, uncached input tokens, output tokens, and avgToolsPerCall from model.response.diagnostics', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'amr-v121-obs-'));
  try {
    const today = new Date().toISOString().slice(0, 10);
    const logFile = path.join(dir, `zcode-${today}.jsonl`);
    const myWt = 'D:\\repo.amr-wt\\v121-diag';
    const startMs = Date.now();
    const t0 = new Date(startMs + 100).toISOString();
    const t1 = new Date(startMs + 500).toISOString();
    const t2 = new Date(startMs + 1000).toISOString();

    const events = [
      {
        timestamp: t0,
        event: 'bootstrap.app.startup.completed',
        sessionId: 'sess_v121_diag',
        context: { workingDirectory: myWt },
      },
      {
        timestamp: t1,
        event: 'model.sdk.stream.completed',
        sessionId: 'sess_v121_diag',
        durationMs: 2000,
        context: { toolCallCount: 2, usage: { inputTokens: 20000, outputTokens: 1000, totalTokens: 21000 } },
      },
      {
        timestamp: t1,
        event: 'model.response.diagnostics',
        sessionId: 'sess_v121_diag',
        context: {
          usageInputTokens: 20000,
          usageCacheReadTokens: 15000,
          usageCacheWriteTokens: 0,
          usageOutputTokens: 1000,
          usageTotalTokens: 21000,
          toolCallCount: 2,
        },
      },
      {
        timestamp: t2,
        event: 'model.sdk.stream.completed',
        sessionId: 'sess_v121_diag',
        durationMs: 3000,
        context: { toolCallCount: 1, usage: { inputTokens: 80000, outputTokens: 2000, totalTokens: 103000 } },
      },
      {
        timestamp: t2,
        event: 'model.response.diagnostics',
        sessionId: 'sess_v121_diag',
        context: {
          usageInputTokens: 80000,
          usageCacheReadTokens: 77000,
          usageCacheWriteTokens: 0,
          usageOutputTokens: 2000,
          usageTotalTokens: 82000,
          toolCallCount: 1,
        },
      },
    ];
    const obs = new ZCodeObserver({ worktreePath: myWt, logDir: dir, startMs });
    fs.writeFileSync(logFile, `${events.map((e) => JSON.stringify(e)).join('\n')}\n`, 'utf8');
    const snap = obs.poll(startMs + 1500);

    // totalInput = 100,000; cacheRead = 92,000 (92%); uncached = 8,000; out = 3,000; peakIn = 80,000; avgTools = 1.5
    assert.equal(snap.totalInputTokens, 100000);
    assert.equal(snap.totalCacheReadTokens, 92000);
    assert.equal(snap.totalUncachedInputTokens, 8000);
    assert.equal(snap.cacheHitPct, 92);
    assert.equal(snap.peakInputTokens, 80000);
    assert.equal(snap.totalOutputTokens, 3000);
    assert.equal(snap.avgToolsPerCall, 1.5);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('renderReportMarkdown surfaces cache breakdown and avgToolsPerCall in EXECUTION TIMELINE while staying backward compatible', () => {
  const baseChecks = {
    scope: { status: 'PASS', detail: '1 in-scope' },
    mainRepo: { status: 'PASS', detail: 'clean' },
    test: { status: 'PASS', detail: 'exit=0 (1.0s)' },
    timeout: { status: 'PASS', detail: '10s / 600s' },
    executor: { status: 'PASS', detail: 'exit=0' },
  };

  const mdWithCache = renderReportMarkdown({
    taskId: 't-cache',
    executor: 'glm-high',
    attempt: 1,
    status: 'PASS',
    checks: baseChecks,
    telemetry: {
      phase: 'turn_completed',
      iteration: 3,
      modelCallsCompleted: 70,
      maxModelCallSec: 15,
      toolCallCount: 69,
      avgToolsPerCall: 1.0,
      totalTokens: 6727611,
      totalInputTokens: 6659611,
      totalCacheReadTokens: 6514611,
      totalUncachedInputTokens: 145000,
      totalOutputTokens: 68000,
      cacheHitPct: 98,
    },
  });
  assert.match(mdWithCache, /tokens=6\.73M \(98% cache, 145k new \+ 68k out\)/);
  assert.match(mdWithCache, /tools=69 \(1\/call\)|tools=69 \(1\.00\/call\)/);

  const mdLegacy = renderReportMarkdown({
    taskId: 't-legacy',
    executor: 'glm-high',
    attempt: 1,
    status: 'PASS',
    checks: baseChecks,
    telemetry: {
      phase: 'turn_completed',
      iteration: 1,
      modelCallsCompleted: 5,
      maxModelCallSec: 10,
      toolCallCount: 5,
      totalTokens: 120000,
    },
  });
  assert.match(mdLegacy, /tokens=120k/);
  assert.doesNotMatch(mdLegacy, /% cache/);
});

test('renderWorkerRulesMarkdown produces concise rules (<15 lines) and buildShortPrompt references WORKER_RULES.md', () => {
  const rules = renderWorkerRulesMarkdown({
    worktreeLinks: ['backend/.venv', 'frontend/node_modules'],
  });
  const nonEmptyLines = rules.trim().split(/\r?\n/).filter(Boolean);
  assert.ok(nonEmptyLines.length <= 15, `expected concise <=15 lines, got ${nonEmptyLines.length}`);
  assert.match(rules, /allowed_paths/);
  assert.match(rules, /Read/i);
  assert.match(rules, /runInBackground=true/);
  assert.match(rules, /skip/);
  assert.match(rules, /backend\/\.venv/);
  assert.match(rules, /frontend\/node_modules/);

  const prompt = buildShortPrompt(0);
  assert.match(prompt, /\.amr\/WORKER_RULES\.md/);
  assert.match(prompt, /\.amr\/TASK_SPEC\.md/);
});

test('E2E v1.2.1: amr run writes .amr/WORKER_RULES.md into worktree with worktree_links and keeps scope clean', () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'amr-v121-e2e-'));
  const repo = path.join(root, 'repo');
  const globalCfg = path.join(root, 'executors.yaml');
  try {
    fs.mkdirSync(repo, { recursive: true });
    execFileSync('git', ['init', '-b', 'main'], { cwd: repo });
    execFileSync('git', ['config', 'user.name', 'amr-v121'], { cwd: repo });
    execFileSync('git', ['config', 'user.email', 'amr-v121@local'], { cwd: repo });
    fs.mkdirSync(path.join(repo, 'deps', 'env'), { recursive: true });
    fs.writeFileSync(path.join(repo, '.gitignore'), 'deps/env/\n', 'utf8');
    fs.writeFileSync(path.join(repo, '.amr.yaml'), 'worktree_links:\n  - deps/env\n', 'utf8');
    fs.writeFileSync(path.join(repo, 'package.json'), '{"name":"v121","type":"module"}\n', 'utf8');
    execFileSync('git', ['add', '.'], { cwd: repo });
    execFileSync('git', ['-c', 'commit.gpgsign=false', 'commit', '-m', 'init'], { cwd: repo });

    fs.writeFileSync(
      globalCfg,
      `clis:\n  fake:\n    cmd: [${JSON.stringify(process.execPath)}, ${JSON.stringify(FAKE_EXEC)}]\n    prompt_args: [-p, '{prompt}', --cwd, '{cwd}', --json]\n    output_format: zcode-json\n    ignored_artifacts: ['.mimosa/']\nexecutors:\n  fake-main: { cli: fake }\n`,
      'utf8'
    );
    const specPath = path.join(root, 'spec.md');
    fs.writeFileSync(
      specPath,
      '---\nid: v121-rules\nexecutor: fake-main\nallowed_paths:\n  - src/auth/**\n  - tests/auth/**\ntest: node tests/auth/login.test.js\n---\n验证 WORKER_RULES.md 注入\n',
      'utf8'
    );

    const res = spawnSync(process.execPath, [AMR_BIN, 'run', '--spec', specPath], {
      cwd: repo,
      encoding: 'utf8',
      env: { ...process.env, AMR_CONFIG_PATH: globalCfg, FAKE_SCENARIO: 'ok' },
    });
    assert.equal(res.status, 0, (res.stdout || '') + (res.stderr || ''));
    assert.match(res.stdout || '', /STATUS: PASS/);
    assert.match(res.stdout || '', /scope=PASS/);

    const rulesFile = path.join(`${repo}.amr-wt`, 'v121-rules', '.amr', 'WORKER_RULES.md');
    assert.equal(fs.existsSync(rulesFile), true);
    const rulesContent = fs.readFileSync(rulesFile, 'utf8');
    assert.match(rulesContent, /deps\/env/);
    assert.match(rulesContent, /runInBackground=true/);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});
