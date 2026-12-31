import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFileSync, spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { parseAndValidateSpec } from '../src/spec.js';
import { buildExecutorInvocation } from '../src/config.js';
import { prepareZCodeLeanWorkspace } from '../src/zcode.js';
import { renderReportMarkdown } from '../src/report.js';
import { EXIT_VALIDATION } from '../src/errors.js';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const AMR_BIN = path.resolve(__dirname, '..', 'bin', 'amr.js');
const FAKE_EXEC = path.resolve(__dirname, 'fake-executor.js');

function makeSpec(extra = '') {
  return `---
id: demo-wp5
executor: glm
allowed_paths:
  - src/**
${extra}---
实现功能
`;
}

test('parseAndValidateSpec validates toolsearch_mode, workflow_mode, lean_headless, keep_plugins and rejects invalid values', () => {
  const avail = new Set(['glm']);

  const valid = parseAndValidateSpec(
    makeSpec(
      'toolsearch_mode: auto\nworkflow_mode: onDemand\nlean_headless: true\nkeep_plugins:\n  - context7@claude-plugins-official\n'
    ),
    avail
  );
  assert.equal(valid.toolsearch_mode, 'auto');
  assert.equal(valid.workflow_mode, 'onDemand');
  assert.equal(valid.lean_headless, true);
  assert.deepEqual(valid.keep_plugins, ['context7@claude-plugins-official']);

  const defaults = parseAndValidateSpec(makeSpec(''), avail);
  assert.equal(defaults.toolsearch_mode, null);
  assert.equal(defaults.workflow_mode, null);
  assert.equal(defaults.lean_headless, null);
  assert.equal(defaults.keep_plugins, null);

  assert.throws(
    () => parseAndValidateSpec(makeSpec('toolsearch_mode: invalid\n'), avail),
    (err) => err.exitCode === EXIT_VALIDATION && /toolsearch_mode/.test(err.message)
  );
  assert.throws(
    () => parseAndValidateSpec(makeSpec('workflow_mode: auto\n'), avail),
    (err) => err.exitCode === EXIT_VALIDATION && /workflow_mode/.test(err.message)
  );
  assert.throws(
    () => parseAndValidateSpec(makeSpec('lean_headless: "yes"\n'), avail),
    (err) => err.exitCode === EXIT_VALIDATION && /lean_headless/.test(err.message)
  );
  assert.throws(
    () => parseAndValidateSpec(makeSpec('keep_plugins: context7\n'), avail),
    (err) => err.exitCode === EXIT_VALIDATION && /keep_plugins/.test(err.message)
  );
});

test('buildExecutorInvocation passes --toolsearch-mode and --workflow-mode with spec > executor > cli precedence', () => {
  const cfg = {
    clis: {
      zcode: {
        cmd: ['node', 'zcode.cjs'],
        prompt_args: ['-p', '{prompt}', '--cwd', '{cwd}', '--json'],
        toolsearch_mode: 'local',
        workflow_mode: 'disabled',
        lean_headless: false,
        keep_plugins: ['context7'],
      },
      kimi: {
        cmd: ['kimi.exe'],
        prompt_args: ['-p', '{prompt}'],
      },
    },
    executors: {
      glm: {
        cli: 'zcode',
        toolsearch_mode: 'auto',
        lean_headless: true,
        keep_plugins: ['context7@claude-plugins-official'],
      },
      kimi: { cli: 'kimi' },
    },
  };

  // executor 覆盖 cli
  const inv1 = buildExecutorInvocation(cfg, 'glm', { prompt: 'hi', cwd: '/wt' });
  assert.equal(inv1.toolsearchMode, 'auto');
  assert.equal(inv1.workflowMode, 'disabled');
  assert.equal(inv1.leanHeadless, true);
  assert.deepEqual(inv1.keepPlugins, ['context7@claude-plugins-official']);
  assert.ok(inv1.args.includes('--toolsearch-mode'));
  assert.equal(inv1.args[inv1.args.indexOf('--toolsearch-mode') + 1], 'auto');
  assert.ok(inv1.args.includes('--workflow-mode'));
  assert.equal(inv1.args[inv1.args.indexOf('--workflow-mode') + 1], 'disabled');

  // spec 覆盖 executor
  const inv2 = buildExecutorInvocation(cfg, 'glm', {
    prompt: 'hi',
    cwd: '/wt',
    specOptions: {
      toolsearch_mode: 'off',
      workflow_mode: 'onDemand',
      lean_headless: false,
      keep_plugins: [],
    },
  });
  assert.equal(inv2.toolsearchMode, 'off');
  assert.equal(inv2.workflowMode, 'onDemand');
  assert.equal(inv2.leanHeadless, false);
  assert.deepEqual(inv2.keepPlugins, []);
  assert.equal(inv2.args[inv2.args.indexOf('--toolsearch-mode') + 1], 'off');
  assert.equal(inv2.args[inv2.args.indexOf('--workflow-mode') + 1], 'onDemand');

  // 非 zcode CLI 不注入 zcode 专有参数
  const invKimi = buildExecutorInvocation(cfg, 'kimi', {
    prompt: 'hi',
    cwd: '/wt',
    specOptions: { toolsearch_mode: 'auto', workflow_mode: 'onDemand' },
  });
  assert.equal(invKimi.args.includes('--toolsearch-mode'), false);
  assert.equal(invKimi.args.includes('--workflow-mode'), false);
});

test('buildExecutorInvocation defaults zcode to toolsearch_mode=auto, lean_headless=true, keep_plugins=[], workflow_mode=null and allows opting out', () => {
  const cfg = {
    clis: {
      zcode: {
        cmd: ['node', 'zcode.cjs'],
        prompt_args: ['-p', '{prompt}', '--cwd', '{cwd}', '--json'],
      },
      kimi: {
        cmd: ['kimi.exe'],
        prompt_args: ['-p', '{prompt}'],
      },
    },
    executors: {
      glm: { cli: 'zcode' },
      kimi: { cli: 'kimi' },
    },
  };

  const invDefault = buildExecutorInvocation(cfg, 'glm', { prompt: 'hi', cwd: '/wt' });
  assert.equal(invDefault.toolsearchMode, 'auto');
  assert.equal(invDefault.leanHeadless, true);
  assert.deepEqual(invDefault.keepPlugins, []);
  assert.equal(invDefault.workflowMode, null);
  assert.equal(invDefault.args[invDefault.args.indexOf('--toolsearch-mode') + 1], 'auto');
  assert.equal(invDefault.args.includes('--workflow-mode'), false);

  const invOptOut = buildExecutorInvocation(cfg, 'glm', {
    prompt: 'hi',
    cwd: '/wt',
    specOptions: { toolsearch_mode: 'off', lean_headless: false },
  });
  assert.equal(invOptOut.toolsearchMode, 'off');
  assert.equal(invOptOut.leanHeadless, false);
  assert.equal(invOptOut.args[invOptOut.args.indexOf('--toolsearch-mode') + 1], 'off');

  const invKimi = buildExecutorInvocation(cfg, 'kimi', { prompt: 'hi', cwd: '/wt' });
  assert.equal(invKimi.toolsearchMode, null);
  assert.equal(invKimi.leanHeadless, false);
});

test('prepareZCodeLeanWorkspace disables non-whitelisted plugins in worktree .zcode/config.json and restores cleanly', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'amr-lean-unit-'));
  try {
    // 1) worktree 原先不存在 .zcode/config.json
    const wt1 = path.join(dir, 'wt1');
    fs.mkdirSync(wt1, { recursive: true });
    const res1 = await prepareZCodeLeanWorkspace({
      cmdArray: [process.execPath, FAKE_EXEC],
      worktreePath: wt1,
      keepPlugins: ['context7'],
    });
    assert.ok(fs.existsSync(res1.configPath));
    const cfg1 = JSON.parse(fs.readFileSync(res1.configPath, 'utf8'));
    assert.equal(cfg1.plugins.enabledPlugins['documents@zcode-plugins-official'], false);
    assert.equal(cfg1.plugins.enabledPlugins['cloudbase-skills@zcode-plugins-official'], false);
    assert.equal(cfg1.plugins.enabledPlugins['context7@claude-plugins-official'], undefined);
    assert.deepEqual(res1.keptPlugins, ['context7@claude-plugins-official']);

    res1.cleanup();
    assert.equal(fs.existsSync(res1.configPath), false);
    assert.equal(fs.existsSync(path.join(wt1, '.zcode')), false);

    // 2) worktree 原先已存在项目自带的 .zcode/config.json -> 合并写入，cleanup 后原样还原
    const wt2 = path.join(dir, 'wt2');
    fs.mkdirSync(path.join(wt2, '.zcode'), { recursive: true });
    const origPath = path.join(wt2, '.zcode', 'config.json');
    const origContent = JSON.stringify({ mcp: { servers: { localDemo: { command: 'echo' } } } }, null, 2);
    fs.writeFileSync(origPath, origContent, 'utf8');

    const res2 = await prepareZCodeLeanWorkspace({
      cmdArray: [process.execPath, FAKE_EXEC],
      worktreePath: wt2,
      keepPlugins: [],
    });
    const merged = JSON.parse(fs.readFileSync(origPath, 'utf8'));
    assert.deepEqual(merged.mcp.servers.localDemo, { command: 'echo' });
    assert.equal(merged.plugins.enabledPlugins['documents@zcode-plugins-official'], false);

    res2.cleanup();
    assert.equal(fs.readFileSync(origPath, 'utf8'), origContent);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('renderReportMarkdown includes mcp server/tool counts in EXECUTION TIMELINE when available', () => {
  const md = renderReportMarkdown({
    taskId: 'wp5-telemetry',
    executor: 'glm',
    attempt: 1,
    status: 'PASS',
    checks: {
      scope: { status: 'PASS', detail: '1 in-scope' },
      mainRepo: { status: 'PASS', detail: 'clean' },
      test: { status: 'PASS', detail: 'exit=0 (0.5s)' },
      timeout: { status: 'PASS', detail: '15s / 600s' },
      executor: { status: 'PASS', detail: 'exit=0' },
    },
    telemetry: {
      phase: 'turn_completed',
      iteration: 1,
      modelCallsCompleted: 2,
      maxModelCallSec: 4,
      toolCallCount: 3,
      totalTokens: 50000,
      mcpServerCount: 1,
      mcpToolCount: 1,
    },
    session: { id: 'sess_1', resumed: false, reason: '首次执行' },
  });
  assert.match(md, /mcp=1\/1/);
});

test('E2E WP5: spec passes --toolsearch-mode, --workflow-mode, and lean_headless config cleanly without polluting git', () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'amr-wp5-e2e-'));
  try {
    const repo = path.join(root, 'repo');
    const logDir = path.join(root, 'logs');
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
clis:
  zcode:
    cmd: [${JSON.stringify(process.execPath)}, ${JSON.stringify(FAKE_EXEC)}]
    prompt_args: [-p, '{prompt}', '--cwd', '{cwd}', '--json']
    resume_args: [--resume, '{session}']
    session_regex: 'sess_[A-Za-z0-9_-]+'
    output_format: zcode-json
    help_args: [--help]
    env:
      ZCODE_LOG_DIR: ${JSON.stringify(logDir)}
executors:
  glm: { cli: zcode }
`,
      'utf8'
    );

    const specPath = path.join(root, 'spec-wp5.md');
    fs.writeFileSync(
      specPath,
      `---
id: wp5-passthrough
executor: glm
allowed_paths:
  - src/auth/**
  - tests/auth/**
test: node tests/auth/login.test.js
toolsearch_mode: auto
workflow_mode: onDemand
lean_headless: true
keep_plugins:
  - context7@claude-plugins-official
---
验证参数透传与精简隔离
`,
      'utf8'
    );

    const res = spawnSync(process.execPath, [AMR_BIN, 'run', '--spec', specPath], {
      cwd: repo,
      encoding: 'utf8',
      env: {
        ...process.env,
        AMR_CONFIG_PATH: globalCfg,
        AMR_FINGERPRINT_PATH: fpStore,
        FAKE_SCENARIO: 'inspect-wp5-flags',
      },
    });
    assert.equal(res.status, 0, res.stdout + res.stderr);
    assert.match(res.stdout, /STATUS: PASS/);
    assert.match(res.stdout, /toolsearch=auto/);
    assert.match(res.stdout, /workflow=onDemand/);
    assert.match(res.stdout, /disabledPlugins=2/);
    assert.match(res.stdout, /keptContext7=true/);

    // 运行结束后 worktree 内临时 .zcode/config.json 必须已清理
    const wt = path.join(`${repo}.amr-wt`, 'wp5-passthrough');
    assert.equal(fs.existsSync(path.join(wt, '.zcode', 'config.json')), false);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});
