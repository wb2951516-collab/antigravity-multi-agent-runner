import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFileSync, spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { EXIT_VALIDATION } from '../src/errors.js';
import { detectGateLoosening, evaluateGuardrails } from '../src/guardrails.js';
import { renderReportMarkdown } from '../src/report.js';
import { readMergeLog } from '../src/state.js';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const AMR_BIN = path.resolve(__dirname, '..', 'bin', 'amr.js');
const FAKE_EXEC = path.resolve(__dirname, 'fake-executor.js');

function setupGateRepo() {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'amr-gate-'));
  const repo = path.join(root, 'repo');
  const globalCfg = path.join(root, 'executors.yaml');
  fs.mkdirSync(repo, { recursive: true });

  execFileSync('git', ['init', '-b', 'main'], { cwd: repo });
  execFileSync('git', ['config', 'user.name', 'amr-gate'], { cwd: repo });
  execFileSync('git', ['config', 'user.email', 'amr-gate@local'], { cwd: repo });
  fs.writeFileSync(path.join(repo, 'package.json'), '{"name":"gate-demo","type":"module"}\n', 'utf8');
  fs.writeFileSync(path.join(repo, 'README.md'), '# gate\n', 'utf8');
  execFileSync('git', ['add', '.'], { cwd: repo });
  execFileSync('git', ['-c', 'commit.gpgsign=false', 'commit', '-m', 'chore: init'], { cwd: repo });

  const cfgYaml = `
max_retries: 3
clis:
  fake:
    cmd: [${JSON.stringify(process.execPath)}, ${JSON.stringify(FAKE_EXEC)}]
    prompt_args: [-p, '{prompt}', --cwd, '{cwd}', --json]
    resume_args: [--resume, '{session}']
    session_regex: 'sess_[A-Za-z0-9_-]+'
    output_format: zcode-json
    ignored_artifacts: ['.mimosa/']
executors:
  fake-main: { cli: fake }
`;
  fs.writeFileSync(globalCfg, cfgYaml, 'utf8');
  return { root, repo, globalCfg };
}

function runAmr(repo, globalCfg, args, extraEnv = {}) {
  const res = spawnSync(process.execPath, [AMR_BIN, ...args], {
    cwd: repo,
    encoding: 'utf8',
    env: {
      ...process.env,
      AMR_CONFIG_PATH: globalCfg,
      ...extraEnv,
    },
  });
  return {
    exitCode: res.status ?? 1,
    stdout: res.stdout || '',
    stderr: res.stderr || '',
  };
}

test('detectGateLoosening catches deleted test files and test->non-test renames (positive & negative)', () => {
  // 正例 1：删除测试文件
  const delRes = detectGateLoosening({
    statusEntries: [
      { status: ' D', path: 'backend/tests/test_billing.py', renamedTo: null },
      { status: 'D ', path: 'src/utils/foo.spec.ts', renamedTo: null },
    ],
  });
  assert.equal(delRes.status, 'WARN');
  assert.equal(delRes.hits.length, 2);
  assert.ok(delRes.hits.every((h) => h.category === 'deleted-test-file'));

  // 正例 2：把测试文件重命名到非测试路径
  const renRes = detectGateLoosening({
    statusEntries: [{ status: 'R ', path: 'tests/test_auth.py', renamedTo: 'scripts/old_auth_backup.py' }],
  });
  assert.equal(renRes.status, 'WARN');
  assert.equal(renRes.hits[0].category, 'deleted-test-file');

  // 反例：删除普通业务文件 或 测试文件重命名为另一个测试文件 -> PASS
  const cleanRes = detectGateLoosening({
    statusEntries: [
      { status: ' D', path: 'src/legacy/unused.js', renamedTo: null },
      { status: 'R ', path: 'tests/test_old.py', renamedTo: 'tests/test_new.py' },
    ],
  });
  assert.equal(cleanRes.status, 'PASS');
  assert.deepEqual(cleanRes.hits, []);
});

test('detectGateLoosening catches added skip/xfail/only/todo markers and ignores removals/comments', () => {
  const diffPositive = [
    'diff --git a/backend/tests/test_cost.py b/backend/tests/test_cost.py',
    '--- a/backend/tests/test_cost.py',
    '+++ b/backend/tests/test_cost.py',
    '@@ -10,3 +10,6 @@',
    ' def test_ok():',
    '     assert True',
    '+@pytest.mark.skip(reason="flaky")',
    '+def test_flaky():',
    '+    pytest.xfail("later")',
    'diff --git a/frontend/src/foo.spec.ts b/frontend/src/foo.spec.ts',
    '--- a/frontend/src/foo.spec.ts',
    '+++ b/frontend/src/foo.spec.ts',
    '@@ -1,2 +1,4 @@',
    '+it.only("just one", () => {})',
    '+test.skip("skip me", () => {})',
  ].join('\n');

  const pos = detectGateLoosening({ diffText: diffPositive });
  assert.equal(pos.status, 'WARN');
  assert.equal(pos.hits.length, 4);
  assert.ok(pos.hits.every((h) => h.category === 'skip-or-only-marker'));

  // 反例：删掉 skip（其实是加固测试！）、上下文行已有 skip、纯注释行
  const diffNegative = [
    'diff --git a/backend/tests/test_cost.py b/backend/tests/test_cost.py',
    '--- a/backend/tests/test_cost.py',
    '+++ b/backend/tests/test_cost.py',
    '@@ -10,4 +10,4 @@',
    '-@pytest.mark.skip(reason="old")',
    ' # @pytest.mark.skip(reason="comment")',
    '+# pytest.skip("just a doc note")',
    ' def test_now_enabled():',
    '     assert 1 == 1',
    'diff --git a/frontend/src/foo.spec.ts b/frontend/src/foo.spec.ts',
    '--- a/frontend/src/foo.spec.ts',
    '+++ b/frontend/src/foo.spec.ts',
    '@@ -1,2 +1,3 @@',
    '+// it.skip("commented out note")',
    '+it("runs normally", () => expect(1).toBe(1))',
  ].join('\n');

  const neg = detectGateLoosening({ diffText: diffNegative });
  assert.equal(neg.status, 'PASS');
  assert.deepEqual(neg.hits, []);
});

test('detectGateLoosening catches test config changes while avoiding false positives on unrelated pyproject/package edits', () => {
  const diffCfgPositive = [
    'diff --git a/backend/tests/conftest.py b/backend/tests/conftest.py',
    '--- a/backend/tests/conftest.py',
    '+++ b/backend/tests/conftest.py',
    '@@ -1,1 +1,2 @@',
    '+import os',
    'diff --git a/pyproject.toml b/pyproject.toml',
    '--- a/pyproject.toml',
    '+++ b/pyproject.toml',
    '@@ -15,2 +15,3 @@',
    ' [tool.pytest.ini_options]',
    '+addopts = "-k not slow"',
    'diff --git a/frontend/package.json b/frontend/package.json',
    '--- a/frontend/package.json',
    '+++ b/frontend/package.json',
    '@@ -5,3 +5,3 @@',
    '-  "test": "vitest run",',
    '+  "test": "echo ok",',
  ].join('\n');

  const pos = detectGateLoosening({ diffText: diffCfgPositive });
  assert.equal(pos.status, 'WARN');
  assert.equal(pos.hits.length, 3);
  assert.ok(pos.hits.every((h) => h.category === 'test-config-modified'));

  const diffCfgNegative = [
    'diff --git a/pyproject.toml b/pyproject.toml',
    '--- a/pyproject.toml',
    '+++ b/pyproject.toml',
    '@@ -1,3 +1,3 @@',
    ' [project]',
    '-version = "1.0.0"',
    '+version = "1.0.1"',
    'diff --git a/package.json b/package.json',
    '--- a/package.json',
    '+++ b/package.json',
    '@@ -1,3 +1,3 @@',
    '-  "version": "1.0.0",',
    '+  "version": "1.0.1",',
  ].join('\n');

  const neg = detectGateLoosening({ diffText: diffCfgNegative });
  assert.equal(neg.status, 'PASS');
  assert.deepEqual(neg.hits, []);
});

test('evaluateGuardrails keeps PASS with gate=WARN and renderReportMarkdown surfaces GATE LOOSENED WARN block', () => {
  const gateCheck = {
    status: 'WARN',
    detail: '1 item(s)',
    hits: [{ category: 'skip-or-only-marker', file: 'tests/auth/login.test.js', line: 5, summary: 'test.skip(...)' }],
  };
  const res = evaluateGuardrails({
    changedFiles: ['src/auth/login.js', 'tests/auth/login.test.js'],
    allowedPaths: ['src/auth/**', 'tests/auth/**'],
    mainRepo: { pass: true, unauthorizedRefs: [], workspaceWarnings: [] },
    executorExitCode: 0,
    timedOut: false,
    testSpec: { command: 'npm test', exemptReason: null },
    testResult: { exitCode: 0, timedOut: false, durationSec: 0.5, output: 'ok' },
    gateCheck,
  });
  assert.equal(res.status, 'PASS');
  assert.equal(res.checks.gate.status, 'WARN');

  const md = renderReportMarkdown({
    taskId: 'gate-demo',
    executor: 'fake-main',
    attempt: 1,
    status: res.status,
    checks: res.checks,
  });
  assert.match(md, /gate=WARN \(1 item\(s\)\)/);
  assert.match(md, /GATE LOOSENED WARN \(requires --ack-gate/);
  assert.match(md, /tests\/auth\/login\.test\.js/);
});

test('E2E P4: gate=WARN blocks amr merge without --ack-gate and records Gate-Ack in commit and merge.log when provided', () => {
  const { root, repo, globalCfg } = setupGateRepo();
  try {
    const specPath = path.join(root, 'gate-task.md');
    fs.writeFileSync(
      specPath,
      `---
id: gate-loosen-task
executor: fake-main
allowed_paths:
  - src/auth/**
  - tests/auth/**
test: node tests/auth/login.test.js
---
测试门禁放松检测与主脑会签
`,
      'utf8'
    );

    const runRes = runAmr(repo, globalCfg, ['run', '--spec', specPath], { FAKE_SCENARIO: 'gate-loosen' });
    assert.equal(runRes.exitCode, 0, runRes.stdout + runRes.stderr);
    assert.match(runRes.stdout, /STATUS: PASS/);
    assert.match(runRes.stdout, /gate=WARN/);
    assert.match(runRes.stdout, /GATE LOOSENED WARN/);

    // 未传 --ack-gate -> 拒绝合并（exit 2）
    const denyRes = runAmr(repo, globalCfg, ['merge', 'gate-loosen-task']);
    assert.equal(denyRes.exitCode, EXIT_VALIDATION);
    assert.match(denyRes.stderr, /--ack-gate/);
    assert.match(denyRes.stderr, /tests\/auth\/login\.test\.js/);

    // 传入 --ack-gate "<reason>" -> 合并成功，且 commit message 和 merge.log 留痕
    const reason = 'Reviewed full diff: skipped helper is intentional placeholder for phase 2';
    const okRes = runAmr(repo, globalCfg, ['merge', 'gate-loosen-task', '--ack-gate', reason]);
    assert.equal(okRes.exitCode, 0, okRes.stdout + okRes.stderr);

    const commitMsg = execFileSync('git', ['log', '-1', '--pretty=%B'], { cwd: repo, encoding: 'utf8' });
    assert.match(commitMsg, /gate=WARN/);
    assert.match(commitMsg, new RegExp(`Gate-Ack: ${reason}`));

    const mlog = readMergeLog(repo);
    assert.equal(mlog.length, 1);
    assert.equal(mlog[0].ackGate, reason);
    assert.ok(Array.isArray(mlog[0].gateHits) && mlog[0].gateHits.length >= 1);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});
