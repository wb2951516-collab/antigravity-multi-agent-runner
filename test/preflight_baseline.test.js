import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFileSync, spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { EXIT_VALIDATION } from '../src/errors.js';
import { classifyPreflightTestResult, evaluateGuardrails } from '../src/guardrails.js';
import { renderReportMarkdown } from '../src/report.js';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const AMR_BIN = path.resolve(__dirname, '..', 'bin', 'amr.js');
const FAKE_EXEC = path.resolve(__dirname, 'fake-executor.js');
const SPEC_FIXTURES = path.join(__dirname, 'fixtures', 'specs');

function setupPreflightRepo() {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'amr-preflight-'));
  const repo = path.join(root, 'repo');
  const globalCfg = path.join(root, 'executors.yaml');
  fs.mkdirSync(repo, { recursive: true });

  execFileSync('git', ['init', '-b', 'main'], { cwd: repo });
  execFileSync('git', ['config', 'user.name', 'amr-pf'], { cwd: repo });
  execFileSync('git', ['config', 'user.email', 'amr-pf@local'], { cwd: repo });
  fs.writeFileSync(path.join(repo, 'package.json'), '{"name":"pf-demo","type":"module"}\n', 'utf8');
  fs.writeFileSync(path.join(repo, 'README.md'), '# pf\n', 'utf8');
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

test('classifyPreflightTestResult distinguishes BROKEN runner vs TDD missing test file vs FAIL vs PASS', () => {
  // 1) 解释器缺失 / Shell 解析错误 / 超时 -> BROKEN
  assert.equal(
    classifyPreflightTestResult({
      testCommand: 'app/backend/.venv/Scripts/python.exe -m pytest tests/a.py',
      testResult: {
        exitCode: 1,
        timedOut: false,
        durationSec: 0.4,
        output: "The term 'app/backend/.venv/Scripts/python.exe' is not recognized as a name of a cmdlet. CommandNotFoundException",
      },
      allowedPaths: ['tests/a.py'],
    }).outcome,
    'BROKEN'
  );

  assert.equal(
    classifyPreflightTestResult({
      testCommand: 'missing_cmd --test',
      testResult: { exitCode: 127, timedOut: false, durationSec: 0.2, output: 'sh: missing_cmd: not found' },
      allowedPaths: ['src/**'],
    }).outcome,
    'BROKEN'
  );

  assert.equal(
    classifyPreflightTestResult({
      testCommand: 'npm test',
      testResult: { exitCode: 124, timedOut: true, durationSec: 30, output: '' },
      allowedPaths: ['src/**'],
    }).outcome,
    'BROKEN'
  );

  // 2) pytest exit 4: 缺失路径不在 allowed_paths -> BROKEN
  assert.equal(
    classifyPreflightTestResult({
      testCommand: 'python -m pytest tests/typo_wrong.py -q',
      testResult: {
        exitCode: 4,
        timedOut: false,
        durationSec: 0.8,
        output: 'ERROR: file or directory not found: tests/typo_wrong.py',
      },
      allowedPaths: ['src/auth/**', 'tests/auth/**'],
    }).outcome,
    'BROKEN'
  );

  // 3) TDD 豁免边界: pytest exit 4 但缺失测试文件落在 allowed_paths 内 -> FAIL（放行派发）
  const tddExempt = classifyPreflightTestResult({
    testCommand: 'python -m pytest app/backend/tests/test_capacity_service.py -q',
    testResult: {
      exitCode: 4,
      timedOut: false,
      durationSec: 0.7,
      output: 'ERROR: file or directory not found: app/backend/tests/test_capacity_service.py',
    },
    allowedPaths: ['app/backend/workbench/capacity_service.py', 'app/backend/tests/test_capacity_service.py'],
  });
  assert.equal(tddExempt.outcome, 'FAIL');
  assert.match(tddExempt.reason, /not created yet/);

  // 4) 普通测试失败 -> FAIL
  const normalFail = classifyPreflightTestResult({
    testCommand: 'npm test',
    testResult: { exitCode: 1, timedOut: false, durationSec: 1.5, output: 'AssertionError: 1 !== 2' },
    allowedPaths: ['src/**'],
  });
  assert.equal(normalFail.outcome, 'FAIL');

  // 5) base 上已通过 -> PASS
  const alreadyGreen = classifyPreflightTestResult({
    testCommand: 'npm test',
    testResult: { exitCode: 0, timedOut: false, durationSec: 1.1, output: '1 passed' },
    allowedPaths: ['src/**'],
  });
  assert.equal(alreadyGreen.outcome, 'PASS');
});

test('evaluateGuardrails and renderReportMarkdown surface BASELINE line and already green at base tag without changing PASS threshold', () => {
  const passGreenBase = evaluateGuardrails({
    changedFiles: ['src/a.js'],
    allowedPaths: ['src/**'],
    mainRepo: { pass: true, unauthorizedRefs: [], workspaceWarnings: [] },
    executorExitCode: 0,
    timedOut: false,
    testSpec: { command: 'npm test', exemptReason: null },
    testResult: { exitCode: 0, timedOut: false, durationSec: 1.2, output: 'ok' },
    baselineTest: { status: 'PASS', exitCode: 0, durationSec: 0.9, reason: null },
  });
  assert.equal(passGreenBase.status, 'PASS');
  assert.match(passGreenBase.checks.test.detail, /already green at base/);

  const mdGreen = renderReportMarkdown({
    taskId: 't-base-green',
    executor: 'fake-main',
    attempt: 1,
    status: passGreenBase.status,
    checks: passGreenBase.checks,
    baselineTest: { status: 'PASS', exitCode: 0, durationSec: 0.9, reason: null },
  });
  assert.match(mdGreen, /CHECKS:.*\nBASELINE: PASS \(exit=0, 0\.9s\)/);
  assert.match(mdGreen, /already green at base/);

  // Q4: base 失败不降低最终 PASS 门槛（最终 test 失败仍须判 FAIL）
  const failAfterFailBase = evaluateGuardrails({
    changedFiles: ['src/a.js'],
    allowedPaths: ['src/**'],
    mainRepo: { pass: true, unauthorizedRefs: [], workspaceWarnings: [] },
    executorExitCode: 0,
    timedOut: false,
    testSpec: { command: 'npm test', exemptReason: null },
    testResult: { exitCode: 1, timedOut: false, durationSec: 1.0, output: 'fail' },
    baselineTest: { status: 'FAIL', exitCode: 1, durationSec: 0.8, reason: null },
  });
  assert.equal(failAfterFailBase.status, 'FAIL');

  const mdSkipped = renderReportMarkdown({
    taskId: 't-base-skip',
    executor: 'fake-main',
    attempt: 1,
    status: 'PASS',
    checks: passGreenBase.checks,
    baselineTest: { status: 'SKIPPED', exitCode: null, durationSec: 0, reason: 'preflight=false' },
  });
  assert.match(mdSkipped, /CHECKS:.*\nBASELINE: SKIPPED \(preflight=false\)/);
});

test('E2E P3: real missing .venv spec is blocked at preflight (exit 2, zero executor run, worktree cleaned) and succeeds when linked or preflight=false', () => {
  const { root, repo, globalCfg } = setupPreflightRepo();
  try {
    // 1) 使用 P0 归档的真实后端缺 .venv fixture（仅将 executor 映射为 fake-main）
    const realVenvRaw = fs
      .readFileSync(path.join(SPEC_FIXTURES, 'real-missing-venv-backend.md'), 'utf8')
      .replace(/^executor:\s*glm-high$/m, 'executor: fake-main');
    const venvSpecPath = path.join(root, 'real-venv.md');
    fs.writeFileSync(venvSpecPath, realVenvRaw, 'utf8');

    // 未配置 worktree_links -> 预检 exit 2 拦截，空 worktree 与任务目录被清理干净
    const blocked = runAmr(repo, globalCfg, ['run', '--spec', venvSpecPath], { FAKE_SCENARIO: 'ok' });
    assert.equal(blocked.exitCode, EXIT_VALIDATION, blocked.stdout + blocked.stderr);
    assert.match(blocked.stderr, /预检|preflight/i);
    assert.equal(fs.existsSync(path.join(`${repo}.amr-wt`, 'fixture-missing-venv-backend')), false);
    assert.equal(fs.existsSync(path.join(repo, '.git', 'amr', 'tasks', 'fixture-missing-venv-backend')), false);

    // 2) 配置 worktree_links 并在主仓放一个可执行哨兵目录，再测一个有联接且 base 已绿的任务
    const linkedBin = path.join(repo, 'vendor', 'env');
    fs.mkdirSync(linkedBin, { recursive: true });
    fs.writeFileSync(path.join(linkedBin, 'check.mjs'), 'console.log("linked-runner-ok");\n', 'utf8');
    fs.writeFileSync(path.join(repo, '.amr.yaml'), 'worktree_links:\n  - vendor/env\n', 'utf8');
    execFileSync('git', ['add', '.amr.yaml'], { cwd: repo });
    execFileSync('git', ['-c', 'commit.gpgsign=false', 'commit', '-m', 'chore: add worktree_links'], { cwd: repo });

    // 2a) 有联接且预检命令在 base 上仍跑不起来 -> 清理空 worktree 但主仓 vendor/env/check.mjs 必须 100% 完好
    const brokenWithLinkSpec = path.join(root, 'broken-with-link.md');
    fs.writeFileSync(
      brokenWithLinkSpec,
      `---
id: broken-with-link
executor: fake-main
allowed_paths:
  - src/auth/**
test: nonexistent_bin_xyz_999 --version
---
测试预检失败清理联接不穿透
`,
      'utf8'
    );
    const blocked2 = runAmr(repo, globalCfg, ['run', '--spec', brokenWithLinkSpec], { FAKE_SCENARIO: 'ok' });
    assert.equal(blocked2.exitCode, EXIT_VALIDATION);
    assert.equal(fs.existsSync(path.join(`${repo}.amr-wt`, 'broken-with-link')), false);
    assert.equal(
      fs.readFileSync(path.join(linkedBin, 'check.mjs'), 'utf8'),
      'console.log("linked-runner-ok");\n',
      'main repo linked dir must survive preflight-failure worktree cleanup'
    );

    // 2b) 有联接且在 base 上已绿 -> 正常派发，报告含 BASELINE: PASS 与 already green at base
    const greenBaseSpec = path.join(root, 'green-base.md');
    fs.writeFileSync(
      greenBaseSpec,
      `---
id: green-base-task
executor: fake-main
allowed_paths:
  - src/auth/**
  - tests/auth/**
test: node vendor/env/check.mjs
---
base 已绿任务
`,
      'utf8'
    );
    const greenRes = runAmr(repo, globalCfg, ['run', '--spec', greenBaseSpec], { FAKE_SCENARIO: 'ok' });
    assert.equal(greenRes.exitCode, 0, greenRes.stdout + greenRes.stderr);
    assert.match(greenRes.stdout, /BASELINE: PASS \(exit=0,/);
    assert.match(greenRes.stdout, /already green at base/);

    // 3) preflight: false 显式关闭预检（使用互斥路径避免与 green-base-task 冲突）
    const skipPfSpec = path.join(root, 'skip-pf.md');
    fs.writeFileSync(
      skipPfSpec,
      `---
id: skip-pf-task
executor: fake-main
allowed_paths:
  - src/billing/**
  - tests/billing/**
test: node tests/billing/bill.test.js
preflight: false
---
跳过预检
`,
      'utf8'
    );
    const skipRes = runAmr(repo, globalCfg, ['run', '--spec', skipPfSpec], { FAKE_SCENARIO: 'parallel-b' });
    assert.equal(skipRes.exitCode, 0, skipRes.stdout + skipRes.stderr);
    assert.match(skipRes.stdout, /BASELINE: SKIPPED \(preflight=false\)/);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});
