import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { evaluateGuardrails } from '../src/guardrails.js';
import { renderReportMarkdown } from '../src/report.js';
import { cmdStatus } from '../src/commands/status.js';
import { cmdWatch } from '../src/commands/watch.js';

const CLEAN_MAIN = { pass: true, unauthorizedRefs: [], workspaceWarnings: [] };

test('evaluateGuardrails returns PASS_RECOVERED when executor timed out but in-scope edits pass tests', () => {
  const res = evaluateGuardrails({
    changedFiles: ['src/auth/login.js', 'tests/auth/login.test.js'],
    allowedPaths: ['src/auth/**', 'tests/auth/**'],
    ignoredArtifacts: ['.mimosa/'],
    mainRepo: CLEAN_MAIN,
    executorExitCode: 124,
    timedOut: true,
    durationSec: 1200,
    timeoutSec: 1200,
    testSpec: { command: 'node tests/auth/login.test.js', exemptReason: null },
    testResult: { exitCode: 0, timedOut: false, durationSec: 1.5, output: 'ok' },
  });

  assert.equal(res.status, 'PASS_RECOVERED');
  assert.equal(res.checks.scope.status, 'PASS');
  assert.equal(res.checks.mainRepo.status, 'PASS');
  assert.equal(res.checks.test.status, 'PASS');
  assert.equal(res.checks.timeout.status, 'FAIL');
  assert.equal(res.checks.executor.status, 'FAIL');
});

test('evaluateGuardrails returns PASS_RECOVERED when executor exits non-zero but in-scope edits pass tests', () => {
  const res = evaluateGuardrails({
    changedFiles: ['src/auth/login.js'],
    allowedPaths: ['src/auth/**'],
    mainRepo: CLEAN_MAIN,
    executorExitCode: 7,
    timedOut: false,
    testSpec: { command: 'npm test', exemptReason: null },
    testResult: { exitCode: 0, timedOut: false, durationSec: 0.8, output: 'pass' },
  });

  assert.equal(res.status, 'PASS_RECOVERED');
  assert.equal(res.checks.executor.status, 'FAIL');
  assert.equal(res.checks.test.status, 'PASS');
});

test('evaluateGuardrails returns FAIL when executor timed out and tests fail', () => {
  const res = evaluateGuardrails({
    changedFiles: ['src/auth/login.js'],
    allowedPaths: ['src/auth/**'],
    mainRepo: CLEAN_MAIN,
    executorExitCode: 124,
    timedOut: true,
    testSpec: { command: 'npm test', exemptReason: null },
    testResult: { exitCode: 1, timedOut: false, durationSec: 2.1, output: 'AssertionError: broken' },
  });

  assert.equal(res.status, 'FAIL');
  assert.equal(res.checks.test.status, 'FAIL');
  assert.match(res.testFailureTail, /AssertionError: broken/);
});

test('evaluateGuardrails returns FAIL when executor timed out with zero in-scope changes', () => {
  const res = evaluateGuardrails({
    changedFiles: ['.amr/TASK_SPEC.md', '.mimosa/trace.json'],
    allowedPaths: ['src/auth/**'],
    ignoredArtifacts: ['.mimosa/'],
    mainRepo: CLEAN_MAIN,
    executorExitCode: 124,
    timedOut: true,
    testSpec: { command: 'npm test', exemptReason: null },
    testResult: null,
  });

  assert.equal(res.status, 'FAIL');
  assert.equal(res.inScope.length, 0);
  assert.equal(res.checks.test.status, 'SKIPPED');
});

test('evaluateGuardrails returns FAIL when executor timed out with edits but no executable test configured', () => {
  const res = evaluateGuardrails({
    changedFiles: ['docs/guide.md'],
    allowedPaths: ['docs/**'],
    mainRepo: CLEAN_MAIN,
    executorExitCode: 124,
    timedOut: true,
    testSpec: { command: null, exemptReason: '纯文档修改' },
    testResult: null,
  });

  assert.equal(res.status, 'FAIL');
});

test('evaluateGuardrails returns FAIL on out-of-scope edits or model route mismatch even if tests pass after timeout', () => {
  const oos = evaluateGuardrails({
    changedFiles: ['src/auth/login.js', 'README.md'],
    allowedPaths: ['src/auth/**'],
    mainRepo: CLEAN_MAIN,
    executorExitCode: 124,
    timedOut: true,
    testSpec: { command: 'npm test', exemptReason: null },
    testResult: { exitCode: 0, timedOut: false, output: 'ok' },
  });
  assert.equal(oos.status, 'FAIL');

  const wrongModel = evaluateGuardrails({
    changedFiles: ['src/auth/login.js'],
    allowedPaths: ['src/auth/**'],
    mainRepo: CLEAN_MAIN,
    executorExitCode: 124,
    timedOut: true,
    testSpec: { command: 'npm test', exemptReason: null },
    testResult: { exitCode: 0, timedOut: false, output: 'ok' },
    expectedModel: { providerId: 'bigmodel-api', modelId: 'GLM-5.4' },
    actualModel: { providerId: 'deepseek', modelId: 'deepseek-flash' },
  });
  assert.equal(wrongModel.status, 'FAIL');
});

test('replay of 3 historical timed-out-but-valid cases upgrades all 3 to PASS_RECOVERED when tests pass', () => {
  const historicalCases = [
    {
      name: 'case-1-dedup',
      changedFiles: ['backend/ingest/service.py', 'backend/ingest/schemas.py', 'backend/tests/test_dedup.py'],
      allowedPaths: ['backend/ingest/service.py', 'backend/ingest/schemas.py', 'backend/tests/test_dedup.py'],
    },
    {
      name: 'case-2-caliber-guard',
      changedFiles: ['backend/cost/service.py', 'backend/cost/contract.py', 'backend/tests/test_caliber.py'],
      allowedPaths: ['backend/cost/service.py', 'backend/cost/contract.py', 'backend/tests/test_caliber.py'],
    },
    {
      name: 'case-3-async-job',
      changedFiles: ['backend/price/remote.py', 'backend/price/router.py', 'backend/tests/test_async.py'],
      allowedPaths: ['backend/price/remote.py', 'backend/price/router.py', 'backend/tests/test_async.py'],
    },
  ];

  for (const c of historicalCases) {
    const res = evaluateGuardrails({
      changedFiles: c.changedFiles,
      allowedPaths: c.allowedPaths,
      ignoredArtifacts: ['.mimosa/'],
      mainRepo: CLEAN_MAIN,
      executorExitCode: 124,
      timedOut: true,
      durationSec: 1200.8,
      timeoutSec: 1200,
      testSpec: { command: 'pytest -q', exemptReason: null },
      testResult: { exitCode: 0, timedOut: false, durationSec: 4.2, output: '12 passed' },
      expectedModel: { providerId: 'bigmodel-api', modelId: 'GLM-5.4' },
      actualModel: null,
    });
    assert.equal(res.status, 'PASS_RECOVERED', `${c.name} should evaluate to PASS_RECOVERED`);
    assert.equal(res.checks.scope.status, 'PASS');
    assert.equal(res.checks.mainRepo.status, 'PASS');
    assert.equal(res.checks.test.status, 'PASS');
    assert.equal(res.checks.modelRoute.status, 'WARN');
  }
});

test('renderReportMarkdown places prominent review warning at top for PASS_RECOVERED', () => {
  const md = renderReportMarkdown({
    taskId: 'halfway-task',
    executor: 'glm-high',
    attempt: 1,
    status: 'PASS_RECOVERED',
    checks: {
      scope: { status: 'PASS', detail: '2 in-scope' },
      mainRepo: { status: 'PASS', detail: 'clean' },
      test: { status: 'PASS', detail: 'exit=0 (1.0s)' },
      timeout: { status: 'FAIL', detail: 'timed out at 1200s' },
      executor: { status: 'FAIL', detail: 'exit=124' },
    },
    diffStat: ' src/a.js | 20 ++++++++++++++++++++\n 1 file changed, 20 insertions(+)',
    finalReply: '',
    session: { id: 'sess_half_1', resumed: false, reason: '首次执行' },
  });

  const lines = md.split('\n');
  assert.equal(lines[1], 'STATUS: PASS_RECOVERED (attempt 1) | executor: glm-high');
  assert.match(lines[2], /RECOVERY NOTICE|WARNING/);
  assert.match(lines[2], /未写完|没写完/);
  assert.match(lines[2], /完整 diff/);
});

test('cmdStatus and cmdWatch surface PASS_RECOVERED and review reminder', async () => {
  const repo = fs.mkdtempSync(path.join(os.tmpdir(), 'amr-pr-watch-'));
  try {
    execFileSync('git', ['init', '-b', 'main'], { cwd: repo, stdio: 'ignore' });
    const taskDir = path.join(repo, '.git', 'amr', 'tasks', 'recovered-demo');
    fs.mkdirSync(taskDir, { recursive: true });
    fs.writeFileSync(
      path.join(taskDir, 'run.json'),
      JSON.stringify({
        id: 'recovered-demo',
        lifecycle: 'ACTIVE',
        status: 'PASS_RECOVERED',
        executor: 'glm-high',
        baseBranch: 'main',
        branch: 'amr/recovered-demo',
        worktreePath: path.join(repo, 'missing-wt'),
        allowed_paths: ['src/**'],
        attempts: [{ attempt: 1, status: 'PASS_RECOVERED' }],
        createdAt: new Date().toISOString(),
        updatedAt: new Date().toISOString(),
      }),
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
    assert.match(statusOut, /recovered-demo.*PASS_RECOVERED/);

    const watchOut = await captureStdout(() => cmdWatch('recovered-demo', {}, repo));
    assert.match(watchOut, /STATUS: PASS_RECOVERED/);
    assert.match(watchOut, /完整 diff/);
  } finally {
    fs.rmSync(repo, { recursive: true, force: true });
  }
});
