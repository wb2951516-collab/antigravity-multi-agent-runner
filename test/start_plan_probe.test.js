import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFileSync, spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { probeZCodeStartPlan } from '../src/zcode.js';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const AMR_BIN = path.resolve(__dirname, '..', 'bin', 'amr.js');
const FAKE_EXEC = path.resolve(__dirname, 'fake-executor.js');

test('probeZCodeStartPlan reports AVAILABLE only when actual route matches start-plan and exits 0', async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'amr-probe-unit-'));
  try {
    const logDir = path.join(root, 'logs');
    fs.mkdirSync(logDir, { recursive: true });
    const cliCfg = {
      cmd: [process.execPath, FAKE_EXEC],
      prompt_args: ['-p', '{prompt}', '--cwd', '{cwd}', '--json'],
      output_format: 'zcode-json',
      session_regex: 'sess_[A-Za-z0-9_-]+',
      env: { ZCODE_LOG_DIR: logDir, FAKE_SCENARIO: 'probe-start-plan-ok' },
    };

    const resOk = await probeZCodeStartPlan({ cliCfg, cwd: root });
    assert.equal(resOk.available, true);
    assert.equal(resOk.status, 'AVAILABLE');
    assert.equal(resOk.actualModel?.providerId, 'account:bigmodel-start-plan');

    // 静默回退到其他供应商 -> 必须判 UNAVAILABLE，防误报可用
    const resFallback = await probeZCodeStartPlan({
      cliCfg: { ...cliCfg, env: { ZCODE_LOG_DIR: logDir, FAKE_SCENARIO: 'probe-start-plan-fallback' } },
      cwd: root,
    });
    assert.equal(resFallback.available, false);
    assert.equal(resFallback.status, 'UNAVAILABLE');
    assert.match(resFallback.reason, /回退|deepseek\/deepseek-flash/);

    // CLI 鉴权或协议报错 -> UNAVAILABLE 并附原始原因
    const resErr = await probeZCodeStartPlan({
      cliCfg: { ...cliCfg, env: { ZCODE_LOG_DIR: logDir, FAKE_SCENARIO: 'probe-start-plan-error' } },
      cwd: root,
    });
    assert.equal(resErr.available, false);
    assert.equal(resErr.status, 'UNAVAILABLE');
    assert.match(resErr.reason, /account_provider_not_ready|401|unauthorized/i);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('E2E WP4: amr doctor --probe start-plan reports clear status in text/json and rejects unknown probe target', () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'amr-wp4-e2e-'));
  try {
    const repo = path.join(root, 'repo');
    const logDir = path.join(root, 'logs');
    const fpStore = path.join(root, 'fp.json');
    fs.mkdirSync(repo, { recursive: true });
    fs.mkdirSync(logDir, { recursive: true });

    execFileSync('git', ['init', '-b', 'main'], { cwd: repo });
    execFileSync('git', ['config', 'user.name', 'amr-e2e'], { cwd: repo });
    execFileSync('git', ['config', 'user.email', 'amr-e2e@local'], { cwd: repo });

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

    const runAmr = (args, extraEnv = {}) => {
      const res = spawnSync(process.execPath, [AMR_BIN, ...args], {
        cwd: repo,
        encoding: 'utf8',
        env: {
          ...process.env,
          AMR_CONFIG_PATH: globalCfg,
          AMR_FINGERPRINT_PATH: fpStore,
          ...extraEnv,
        },
      });
      return { exitCode: res.status ?? 1, stdout: res.stdout || '', stderr: res.stderr || '' };
    };

    // 1) --probe start-plan 可用 -> exit 0 + JSON/text 报告 AVAILABLE
    const pOk = runAmr(['doctor', '--probe', 'start-plan', '--json'], { FAKE_SCENARIO: 'probe-start-plan-ok' });
    assert.equal(pOk.exitCode, 0, pOk.stdout + pOk.stderr);
    const parsedOk = JSON.parse(pOk.stdout);
    assert.equal(parsedOk.probe.target, 'start-plan');
    assert.equal(parsedOk.probe.available, true);
    assert.equal(parsedOk.probe.status, 'AVAILABLE');

    // 2) --probe start-plan 不可用 -> 清晰输出 UNAVAILABLE 与原因（exit 1 表示探测目标不可用）
    const pFail = runAmr(['doctor', '--probe', 'start-plan'], { FAKE_SCENARIO: 'probe-start-plan-error' });
    assert.equal(pFail.exitCode, 1, pFail.stdout + pFail.stderr);
    assert.match(pFail.stdout, /Probe: start-plan/);
    assert.match(pFail.stdout, /UNAVAILABLE/);
    assert.match(pFail.stdout, /account_provider_not_ready|401/i);

    // 3) 未知 probe target -> 退出码 2
    const pBad = runAmr(['doctor', '--probe', 'unknown-target']);
    assert.equal(pBad.exitCode, 2);
    assert.match(pBad.stderr, /start-plan/);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});
