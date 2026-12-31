import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {
  prepareZCodeModelOverride,
  inspectZCodeActualRoute,
  checkZCodeAccountCredentialReady,
} from '../src/zcode.js';
import { detectQuotaExhaustion, parseExecutorOutput } from '../src/parser.js';
import { evaluateGuardrails } from '../src/guardrails.js';
import { renderReportMarkdown } from '../src/report.js';

test('prepareZCodeModelOverride creates temp snapshot without modifying original file and cleans up', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'amr-zcode-ov-'));
  try {
    const srcPath = path.join(dir, 'provider_config.json');
    const origContent = JSON.stringify(
      {
        schemaVersion: 1,
        config: {
          providerOrder: ['deepseek'],
          providerConfigRules: { providerRules: [] },
          modelConfigRules: { providerModelRules: [] },
        },
      },
      null,
      2
    );
    fs.writeFileSync(srcPath, origContent, 'utf8');

    const { overridePath, cleanup } = prepareZCodeModelOverride({
      zcodeModel: {
        providerId: 'account:bigmodel-individual-coding-plan',
        modelId: 'GLM-5.4',
        reasoningLevel: 'max',
      },
      basePersonalConfigPath: srcPath,
    });

    assert.notEqual(path.resolve(overridePath), path.resolve(srcPath));
    const ov = JSON.parse(fs.readFileSync(overridePath, 'utf8'));
    assert.deepEqual(ov.config.defaultModelSelection, {
      providerId: 'account:bigmodel-individual-coding-plan',
      modelId: 'GLM-5.4',
      options: { reasoningLevel: 'max' },
    });
    // 原文件必须一字未改
    assert.equal(fs.readFileSync(srcPath, 'utf8'), origContent);

    cleanup();
    assert.equal(fs.existsSync(overridePath), false);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('inspectZCodeActualRoute reads actual providerId/modelId and error by traceId from jsonl log', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'amr-zcode-log-'));
  try {
    const today = new Date().toISOString().slice(0, 10);
    const logFile = path.join(dir, `zcode-${today}.jsonl`);
    const lines = [
      JSON.stringify({
        event: 'bootstrap.app.startup.runtime_config.completed',
        traceId: 'trace-abc-1',
        context: { model: 'deepseek/deepseek-flash' },
      }),
      JSON.stringify({
        event: 'model.request.completed',
        traceId: 'trace-abc-1',
        context: { providerId: 'deepseek', modelId: 'deepseek-flash' },
      }),
      JSON.stringify({
        event: 'model.request.failed',
        traceId: 'trace-quota-2',
        level: 'error',
        message: 'Rate limit exceeded (429): 5小时额度已用完，将于 15:00 重置',
        context: { providerId: 'account:bigmodel-individual-coding-plan', modelId: 'GLM-5.4', code: 'model_rate_limited' },
      }),
    ];
    fs.writeFileSync(logFile, `${lines.join('\n')}\n`, 'utf8');

    const r1 = inspectZCodeActualRoute({ traceId: 'trace-abc-1', logDir: dir });
    assert.equal(r1.providerId, 'deepseek');
    assert.equal(r1.modelId, 'deepseek-flash');

    const r2 = inspectZCodeActualRoute({ traceId: 'trace-quota-2', logDir: dir });
    assert.equal(r2.providerId, 'account:bigmodel-individual-coding-plan');
    assert.equal(r2.modelId, 'GLM-5.4');
    assert.match(r2.errorText, /429|model_rate_limited|5小时/);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('checkZCodeAccountCredentialReady validates standalone credential key without hardcoding start-plan block', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'amr-zcode-cred-'));
  try {
    const credDir = path.join(dir, '.zcode', 'v2');
    fs.mkdirSync(credDir, { recursive: true });
    fs.writeFileSync(
      path.join(credDir, 'credentials.json'),
      JSON.stringify({ 'oauth:linked_bigmodel': 'enc:v2:os:xxx' }),
      'utf8'
    );

    const missing = checkZCodeAccountCredentialReady({
      providerId: 'account:bigmodel-individual-coding-plan',
      env: { ZCODE_DATA_BASE_DIR: dir },
    });
    assert.equal(missing.ok, false);
    assert.match(missing.reason, /zcode login bigmodel/i);

    // start-plan 不再写死“源码不支持”：无对应凭证时按凭证缺失提示并引导 --probe start-plan
    const startPlanMissing = checkZCodeAccountCredentialReady({
      providerId: 'account:bigmodel-start-plan',
      env: { ZCODE_DATA_BASE_DIR: dir },
    });
    assert.equal(startPlanMissing.ok, false);
    assert.doesNotMatch(startPlanMissing.reason, /源码不支持/);
    assert.match(startPlanMissing.reason, /--probe start-plan/i);

    // 写入合法 standalone key 后应通过（start-plan 附带实测建议 warning，不阻断）
    fs.writeFileSync(
      path.join(credDir, 'credentials.json'),
      JSON.stringify({
        'account-provider:account:bigmodel-individual-coding-plan:identity': 'enc:v2:os:abc',
        'account-provider:account:bigmodel-start-plan:identity': 'enc:v2:os:sp1',
      }),
      'utf8'
    );
    const ok = checkZCodeAccountCredentialReady({
      providerId: 'account:bigmodel-individual-coding-plan',
      env: { ZCODE_DATA_BASE_DIR: dir },
    });
    assert.equal(ok.ok, true);

    const spOk = checkZCodeAccountCredentialReady({
      providerId: 'account:bigmodel-start-plan',
      env: { ZCODE_DATA_BASE_DIR: dir },
    });
    assert.equal(spOk.ok, true);
    assert.match(spOk.warning || '', /--probe start-plan/i);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('detectQuotaExhaustion catches 429/rate_limit/403-subscription only on non-zero exit and avoids false positives on exit 0', () => {
  const normalExit0 = detectQuotaExhaustion({
    stdout: 'Added handler for HTTP 429 rate_limit_exceeded',
    stderr: '',
    exitCode: 0,
  });
  assert.equal(normalExit0.isQuotaExhausted, false);

  const zcode429 = detectQuotaExhaustion({
    stdout: '',
    stderr: 'Error: 429 rate_limit_exceeded - 5小时额度已用完，将于 2026-12-26 15:00 重置',
    exitCode: 1,
  });
  assert.equal(zcode429.isQuotaExhausted, true);
  assert.match(zcode429.reason, /429|rate_limit|额度/);

  const kimi403 = detectQuotaExhaustion({
    stdout: '',
    stderr: 'error: provider.api_error: 403 Your current subscription does not have access to Kimi Code right now.',
    exitCode: 1,
  });
  assert.equal(kimi403.isQuotaExhausted, true);

  const ordinaryCrash = detectQuotaExhaustion({
    stdout: '',
    stderr: 'SyntaxError: Unexpected token }',
    exitCode: 1,
  });
  assert.equal(ordinaryCrash.isQuotaExhausted, false);
});

test('evaluateGuardrails fails on silent model fallback and returns PAUSED_QUOTA on quota exhaustion', () => {
  const mismatch = evaluateGuardrails({
    changedFiles: ['src/a.js'],
    allowedPaths: ['src/**'],
    mainRepo: { pass: true, unauthorizedRefs: [], workspaceWarnings: [] },
    executorExitCode: 0,
    timedOut: false,
    testSpec: { command: 'node -e "0"', exemptReason: null },
    testResult: { exitCode: 0, timedOut: false, output: '' },
    expectedModel: { providerId: 'account:bigmodel-individual-coding-plan', modelId: 'GLM-5.4' },
    actualModel: { providerId: 'deepseek', modelId: 'deepseek-flash' },
  });
  assert.equal(mismatch.status, 'FAIL');
  assert.equal(mismatch.checks.modelRoute.status, 'FAIL');
  assert.match(mismatch.checks.modelRoute.detail, /deepseek\/deepseek-flash/);

  const paused = evaluateGuardrails({
    changedFiles: ['src/a.js'],
    allowedPaths: ['src/**'],
    mainRepo: { pass: true, unauthorizedRefs: [], workspaceWarnings: [] },
    executorExitCode: 1,
    timedOut: false,
    testSpec: { command: 'npm test', exemptReason: null },
    testResult: null,
    quota: { isQuotaExhausted: true, reason: '429 rate_limit_exceeded (5小时额度已用完)', resetHint: '15:00' },
  });
  assert.equal(paused.status, 'PAUSED_QUOTA');

  const md = renderReportMarkdown({
    taskId: 'login-api',
    executor: 'glm',
    attempt: 1,
    status: paused.status,
    checks: paused.checks,
    diffStat: ' src/a.js | 5 +++++',
    finalReply: 'Rate limit exceeded',
    session: { id: 'sess_1', resumed: false, reason: '首次执行' },
    modelInfo: {
      expected: { providerId: 'account:bigmodel-individual-coding-plan', modelId: 'GLM-5.4' },
      actual: { providerId: 'account:bigmodel-individual-coding-plan', modelId: 'GLM-5.4' },
    },
    quota: { isQuotaExhausted: true, reason: '429 rate_limit_exceeded', resetHint: '15:00', fallbackExecutor: 'kimi' },
  });
  assert.match(md, /STATUS: PAUSED_QUOTA/);
  assert.match(md, /MODEL:.*GLM-5\.4/);
  assert.match(md, /QUOTA EXHAUSTED:/);
  assert.match(md, /kimi/);
});

test('parseExecutorOutput extracts traceId from ZCode JSON output', () => {
  const parsed = parseExecutorOutput(
    JSON.stringify({ sessionId: 'sess_123', traceId: 'trace-xyz-9', response: 'done' }),
    { output_format: 'zcode-json', session_regex: 'sess_[A-Za-z0-9_-]+' }
  );
  assert.equal(parsed.sessionId, 'sess_123');
  assert.equal(parsed.traceId, 'trace-xyz-9');
});
