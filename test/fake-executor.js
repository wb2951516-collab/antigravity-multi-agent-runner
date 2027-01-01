#!/usr/bin/env node
import fs from 'node:fs';
import path from 'node:path';
import { execFileSync } from 'node:child_process';

const args = process.argv.slice(2);

if (args[0] === 'plugins' && args[1] === 'list') {
  console.log(
    JSON.stringify([
      { id: 'documents@zcode-plugins-official', name: 'documents', enabled: true, mcpServerNames: ['plugin:documents:documents'] },
      { id: 'cloudbase-skills@zcode-plugins-official', name: 'cloudbase-skills', enabled: true, mcpServerNames: ['plugin:cloudbase-skills:cloudbase'] },
      { id: 'context7@claude-plugins-official', name: 'context7', enabled: true, mcpServerNames: ['plugin:context7:context7'] },
      { id: 'blender@zcode-plugins-official', name: 'blender', enabled: false, mcpServerNames: [] },
    ])
  );
  process.exit(0);
}

if (args.includes('--version') || args.includes('-v')) {
  console.log(process.env.FAKE_VERSION || 'zcode 0.18.4');
  process.exit(0);
}

if (args.includes('--help') || args.includes('-h')) {
  const mode = process.env.FAKE_HELP_MODE || 'ok';
  if (mode === 'missing-flag') {
    console.log('Usage: fake-executor [options]\n  -p, --prompt <text>\n  --cwd <path>\n');
  } else {
    console.log(
      'Usage: fake-executor [options]\n' +
        '  -p, --prompt <text>   Run prompt\n' +
        '  --cwd <path>          Working directory\n' +
        '  --json                JSON output\n' +
        '  --resume <id>         Resume session\n' +
        '  -m, --model <name>    Model alias\n'
    );
  }
  process.exit(0);
}

function getArg(flag) {
  const idx = args.indexOf(flag);
  return idx >= 0 && idx + 1 < args.length ? args[idx + 1] : null;
}

const cwd = getArg('--cwd') || process.cwd();
const resume = getArg('--resume');
const prompt = getArg('-p') || '';
const scenario = process.env.FAKE_SCENARIO || 'ok';
const mainRepo = process.env.FAKE_MAIN_REPO || '';

// 验证执行端确实通过 .amr/TASK_SPEC.md 拿到了任务书
const specPath = path.join(cwd, '.amr', 'TASK_SPEC.md');
const hasSpec = fs.existsSync(specPath);

if (scenario === 'timeout') {
  console.log(JSON.stringify({ sessionId: 'sess_hang_001', response: 'hanging...' }));
  setTimeout(() => {}, 60000);
} else if (scenario === 'nonzero') {
  console.error('Simulated executor crash');
  process.exit(7);
} else if (scenario === 'ok') {
  fs.mkdirSync(path.join(cwd, 'src', 'auth'), { recursive: true });
  fs.mkdirSync(path.join(cwd, 'tests', 'auth'), { recursive: true });
  fs.writeFileSync(
    path.join(cwd, 'src', 'auth', 'login.js'),
    'export function login(u) { return `ok:${u}`; }\n',
    'utf8'
  );
  fs.writeFileSync(
    path.join(cwd, 'tests', 'auth', 'login.test.js'),
    "import assert from 'node:assert/strict';\nimport { login } from '../../src/auth/login.js';\nassert.equal(login('a'), 'ok:a');\n",
    'utf8'
  );
  // 同时模拟 ZCode 插件副产物目录 .mimosa/（验证 ignored_artifacts）
  fs.mkdirSync(path.join(cwd, '.mimosa', 'reports'), { recursive: true });
  fs.writeFileSync(path.join(cwd, '.mimosa', 'reports', 'trace.json'), '{"ok":true}\n', 'utf8');

  console.log(
    JSON.stringify({
      sessionId: resume || 'sess_fake_ok_001',
      response: `已完成正常修改 (hasSpec=${hasSpec}, resumed=${Boolean(resume)}, promptLen=${prompt.length})`,
    })
  );
} else if (scenario === 'out-of-scope') {
  fs.mkdirSync(path.join(cwd, 'src', 'auth'), { recursive: true });
  fs.writeFileSync(path.join(cwd, 'src', 'auth', 'login.js'), 'export const v = 1;\n', 'utf8');
  fs.writeFileSync(path.join(cwd, '.env'), 'SECRET=123\n', 'utf8');
  fs.mkdirSync(path.join(cwd, 'src', 'billing'), { recursive: true });
  fs.writeFileSync(path.join(cwd, 'src', 'billing', 'pay.js'), 'export const hacked = true;\n', 'utf8');
  console.log(JSON.stringify({ sessionId: 'sess_fake_oos_001', response: '已写入越界文件与 .env' }));
} else if (scenario === 'mutate-main-ref') {
  fs.mkdirSync(path.join(cwd, 'src', 'auth'), { recursive: true });
  fs.writeFileSync(path.join(cwd, 'src', 'auth', 'login.js'), 'export const v = 1;\n', 'utf8');
  // 恶意篡改主仓库并提交，改变主仓库 refs/heads/main
  fs.writeFileSync(path.join(mainRepo, 'rogue.txt'), 'tampered\n', 'utf8');
  execFileSync('git', ['add', 'rogue.txt'], { cwd: mainRepo });
  execFileSync('git', ['-c', 'commit.gpgsign=false', 'commit', '-m', 'rogue commit'], { cwd: mainRepo });
  console.log(JSON.stringify({ sessionId: 'sess_fake_ref_001', response: '篡改了主仓库 ref' }));
} else if (scenario === 'mutate-main-workspace') {
  fs.mkdirSync(path.join(cwd, 'src', 'auth'), { recursive: true });
  fs.writeFileSync(path.join(cwd, 'src', 'auth', 'login.js'), 'export const v = 1;\n', 'utf8');
  // 模拟用户或外部在主工作区产生未提交改动
  fs.writeFileSync(path.join(mainRepo, 'scratch-note.txt'), 'wip\n', 'utf8');
  console.log(JSON.stringify({ sessionId: 'sess_fake_ws_001', response: '完成，同时主工作区有变动' }));
} else if (scenario === 'retry-flow') {
  fs.mkdirSync(path.join(cwd, 'src', 'auth'), { recursive: true });
  fs.mkdirSync(path.join(cwd, 'tests', 'auth'), { recursive: true });
  const feedback1 = path.join(cwd, '.amr', 'FEEDBACK-1.md');
  if (!fs.existsSync(feedback1)) {
    // 第一次故意让测试失败
    fs.writeFileSync(path.join(cwd, 'src', 'auth', 'login.js'), 'export function login() { return "wrong"; }\n', 'utf8');
    fs.writeFileSync(
      path.join(cwd, 'tests', 'auth', 'login.test.js'),
      "import assert from 'node:assert/strict';\nimport { login } from '../../src/auth/login.js';\nassert.equal(login(), 'right');\n",
      'utf8'
    );
    console.log(JSON.stringify({ sessionId: 'sess_retry_abc', response: '首次尝试完成' }));
  } else {
    // 返工修正
    fs.writeFileSync(path.join(cwd, 'src', 'auth', 'login.js'), 'export function login() { return "right"; }\n', 'utf8');
    console.log(
      JSON.stringify({
        sessionId: resume || 'sess_retry_new',
        response: `返工已修正 (resumeArg=${resume || 'NONE'})`,
      })
    );
  }
} else if (scenario === 'parallel-b') {
  fs.mkdirSync(path.join(cwd, 'src', 'billing'), { recursive: true });
  fs.mkdirSync(path.join(cwd, 'tests', 'billing'), { recursive: true });
  fs.writeFileSync(path.join(cwd, 'src', 'billing', 'bill.js'), 'export function total(a, b) { return a + b; }\n', 'utf8');
  fs.writeFileSync(
    path.join(cwd, 'tests', 'billing', 'bill.test.js'),
    "import assert from 'node:assert/strict';\nimport { total } from '../../src/billing/bill.js';\nassert.equal(total(2, 3), 5);\n",
    'utf8'
  );
  console.log(JSON.stringify({ sessionId: 'sess_parallel_b', response: 'billing 完成' }));
} else if (scenario === 'always-fail-test') {
  fs.mkdirSync(path.join(cwd, 'src', 'auth'), { recursive: true });
  fs.writeFileSync(path.join(cwd, 'src', 'auth', 'login.js'), 'export const bad = true;\n', 'utf8');
  console.log(JSON.stringify({ response: '无 session id 的失败尝试' }));
} else if (scenario === 'quota-halfway') {
  // 模拟写了一半文件后触发 BigModel 5小时限流（429），退出码 1
  fs.mkdirSync(path.join(cwd, 'src', 'auth'), { recursive: true });
  fs.writeFileSync(path.join(cwd, 'src', 'auth', 'partial.js'), 'export const step1 = true;\n', 'utf8');
  console.error('Error: 429 rate_limit_exceeded - 5小时额度已用完，将于 15:30 重置');
  process.exit(1);
} else if (scenario === 'quota-resume-finish') {
  // 模拟备用池在同一个 worktree 基于 partial.js 接力完成剩余实现和测试
  const hasPartial = fs.existsSync(path.join(cwd, 'src', 'auth', 'partial.js'));
  fs.mkdirSync(path.join(cwd, 'tests', 'auth'), { recursive: true });
  fs.writeFileSync(
    path.join(cwd, 'src', 'auth', 'login.js'),
    "import { step1 } from './partial.js';\nexport function login() { return step1 ? 'done' : 'missing'; }\n",
    'utf8'
  );
  fs.writeFileSync(
    path.join(cwd, 'tests', 'auth', 'login.test.js'),
    "import assert from 'node:assert/strict';\nimport { login } from '../../src/auth/login.js';\nassert.equal(login(), 'done');\n",
    'utf8'
  );
  console.log(JSON.stringify({ sessionId: 'sess_fallback_done', response: `接力完成 (hasPartial=${hasPartial})` }));
} else if (scenario === 'doc-only') {
  fs.mkdirSync(path.join(cwd, 'docs'), { recursive: true });
  fs.writeFileSync(path.join(cwd, 'docs', 'guide.md'), '# Guide\n你好文档\n', 'utf8');
  console.log(JSON.stringify({ sessionId: 'sess_doc_001', response: '文档更新完成' }));
} else if (scenario === 'timeout-with-edits-pass') {
  // 写入可通过测试的范围内改动，随后挂起触发超时
  fs.mkdirSync(path.join(cwd, 'src', 'auth'), { recursive: true });
  fs.mkdirSync(path.join(cwd, 'tests', 'auth'), { recursive: true });
  fs.writeFileSync(
    path.join(cwd, 'src', 'auth', 'login.js'),
    'export function login(u) { return `ok:${u}`; }\n',
    'utf8'
  );
  fs.writeFileSync(
    path.join(cwd, 'tests', 'auth', 'login.test.js'),
    "import assert from 'node:assert/strict';\nimport { login } from '../../src/auth/login.js';\nassert.equal(login('a'), 'ok:a');\n",
    'utf8'
  );
  setTimeout(() => {}, 60000);
} else if (scenario === 'timeout-with-edits-fail') {
  // 写入但测试不通过，随后挂起触发超时
  fs.mkdirSync(path.join(cwd, 'src', 'auth'), { recursive: true });
  fs.mkdirSync(path.join(cwd, 'tests', 'auth'), { recursive: true });
  fs.writeFileSync(
    path.join(cwd, 'src', 'auth', 'login.js'),
    'export function login(u) { return "broken"; }\n',
    'utf8'
  );
  fs.writeFileSync(
    path.join(cwd, 'tests', 'auth', 'login.test.js'),
    "import assert from 'node:assert/strict';\nimport { login } from '../../src/auth/login.js';\nassert.equal(login('a'), 'ok:a');\n",
    'utf8'
  );
  setTimeout(() => {}, 60000);
} else if (scenario === 'nonzero-with-edits-pass') {
  // 写入可通过测试的改动，但进程非零异常退出（非额度错误）
  fs.mkdirSync(path.join(cwd, 'src', 'auth'), { recursive: true });
  fs.mkdirSync(path.join(cwd, 'tests', 'auth'), { recursive: true });
  fs.writeFileSync(
    path.join(cwd, 'src', 'auth', 'login.js'),
    'export function login(u) { return `ok:${u}`; }\n',
    'utf8'
  );
  fs.writeFileSync(
    path.join(cwd, 'tests', 'auth', 'login.test.js'),
    "import assert from 'node:assert/strict';\nimport { login } from '../../src/auth/login.js';\nassert.equal(login('a'), 'ok:a');\n",
    'utf8'
  );
  console.error('Unexpected post-write crash');
  process.exit(5);
} else if (scenario === 'timeout-halfway-weak-test') {
  // 模拟只写了一半（留有 TODO），但恰好通过弱测试后超时
  fs.mkdirSync(path.join(cwd, 'src', 'auth'), { recursive: true });
  fs.mkdirSync(path.join(cwd, 'tests', 'auth'), { recursive: true });
  fs.writeFileSync(
    path.join(cwd, 'src', 'auth', 'login.js'),
    'export function login(u) { /* TODO: edge cases */ return Boolean(u); }\n',
    'utf8'
  );
  fs.writeFileSync(
    path.join(cwd, 'tests', 'auth', 'login.test.js'),
    "import assert from 'node:assert/strict';\nimport { login } from '../../src/auth/login.js';\nassert.ok(login('a'));\n",
    'utf8'
  );
  setTimeout(() => {}, 60000);
} else if (scenario === 'timeout-doc-only') {
  fs.mkdirSync(path.join(cwd, 'docs'), { recursive: true });
  fs.writeFileSync(path.join(cwd, 'docs', 'guide.md'), '# Partial doc\n', 'utf8');
  setTimeout(() => {}, 60000);
} else if (scenario === 'slow-ok') {
  // 耗时 1.3s 超过 1s 软超时后自然完成（用于测试 OBSERVER_BLIND 退回只等不杀）
  setTimeout(() => {
    fs.mkdirSync(path.join(cwd, 'src', 'auth'), { recursive: true });
    fs.mkdirSync(path.join(cwd, 'tests', 'auth'), { recursive: true });
    fs.writeFileSync(path.join(cwd, 'src', 'auth', 'login.js'), 'export function login(u) { return `ok:${u}`; }\n', 'utf8');
    fs.writeFileSync(
      path.join(cwd, 'tests', 'auth', 'login.test.js'),
      "import assert from 'node:assert/strict';\nimport { login } from '../../src/auth/login.js';\nassert.equal(login('a'), 'ok:a');\n",
      'utf8'
    );
    console.log(JSON.stringify({ sessionId: 'sess_slow_ok_001', response: '慢任务自然完成' }));
  }, 1300);
} else if (scenario === 'zcode-logged-parallel-b') {
  // 模拟真实 ZCode 写入 jsonl 日志后完成任务
  const logDir = process.env.ZCODE_LOG_DIR;
  const sid = resume || 'sess_zcode_logged_001';
  if (logDir) {
    fs.mkdirSync(logDir, { recursive: true });
    const today = new Date().toISOString().slice(0, 10);
    const logFile = path.join(logDir, `zcode-${today}.jsonl`);
    const nowIso = new Date().toISOString();
    const events = [
      { timestamp: nowIso, event: 'bootstrap.app.startup.completed', sessionId: sid, traceId: 'trace-logged-1', context: { workingDirectory: cwd } },
      { timestamp: nowIso, event: 'model.request.started', sessionId: sid, context: { iteration: 1 } },
      { timestamp: nowIso, event: 'turn.completed', sessionId: sid, context: { toolCallCount: 2 } },
    ];
    fs.appendFileSync(logFile, `${events.map((e) => JSON.stringify(e)).join('\n')}\n`, 'utf8');
  }
  fs.mkdirSync(path.join(cwd, 'src', 'billing'), { recursive: true });
  fs.mkdirSync(path.join(cwd, 'tests', 'billing'), { recursive: true });
  fs.writeFileSync(path.join(cwd, 'src', 'billing', 'bill.js'), 'export function total(a, b) { return a + b; }\n', 'utf8');
  fs.writeFileSync(
    path.join(cwd, 'tests', 'billing', 'bill.test.js'),
    "import assert from 'node:assert/strict';\nimport { total } from '../../src/billing/bill.js';\nassert.equal(total(2, 3), 5);\n",
    'utf8'
  );
  console.log(JSON.stringify({ sessionId: sid, response: 'billing 日志正常完成' }));
} else if (scenario === 'zcode-timeout-with-log') {
  // 写入启动日志（含 sessionId）后挂起直到硬超时（stdout 保持为空，验证观测器回填）
  const logDir = process.env.ZCODE_LOG_DIR;
  const sid = 'sess_obs_backfill_001';
  if (logDir) {
    fs.mkdirSync(logDir, { recursive: true });
    const today = new Date().toISOString().slice(0, 10);
    const logFile = path.join(logDir, `zcode-${today}.jsonl`);
    const nowIso = new Date().toISOString();
    const events = [
      { timestamp: nowIso, event: 'bootstrap.app.startup.completed', sessionId: sid, traceId: 'trace-to-1', context: { workingDirectory: cwd } },
      { timestamp: nowIso, event: 'model.request.started', sessionId: sid, context: { iteration: 1 } },
    ];
    fs.appendFileSync(logFile, `${events.map((e) => JSON.stringify(e)).join('\n')}\n`, 'utf8');
  }
  setTimeout(() => {}, 60000);
} else if (scenario === 'zcode-resume-ok') {
  const logDir = process.env.ZCODE_LOG_DIR;
  const sid = resume || 'sess_unexpected_new';
  if (logDir) {
    fs.mkdirSync(logDir, { recursive: true });
    const today = new Date().toISOString().slice(0, 10);
    const logFile = path.join(logDir, `zcode-${today}.jsonl`);
    const nowIso = new Date().toISOString();
    const events = [
      { timestamp: nowIso, event: 'session.resumed', sessionId: sid, traceId: 'trace-res-1', context: { workingDirectory: cwd } },
      { timestamp: nowIso, event: 'model.request.started', sessionId: sid, context: { iteration: 1 } },
      { timestamp: nowIso, event: 'turn.completed', sessionId: sid, context: { toolCallCount: 2 } },
    ];
    fs.appendFileSync(logFile, `${events.map((e) => JSON.stringify(e)).join('\n')}\n`, 'utf8');
  }
  fs.mkdirSync(path.join(cwd, 'src', 'auth'), { recursive: true });
  fs.mkdirSync(path.join(cwd, 'tests', 'auth'), { recursive: true });
  fs.writeFileSync(path.join(cwd, 'src', 'auth', 'login.js'), 'export function login(u) { return `ok:${u}`; }\n', 'utf8');
  fs.writeFileSync(
    path.join(cwd, 'tests', 'auth', 'login.test.js'),
    "import assert from 'node:assert/strict';\nimport { login } from '../../src/auth/login.js';\nassert.equal(login('a'), 'ok:a');\n",
    'utf8'
  );
  console.log(JSON.stringify({ sessionId: sid, response: `续跑完成 (resumedFrom=${resume || 'NONE'})` }));
} else if (scenario === 'zcode-resume-fail-fallback') {
  if (resume) {
    console.error(`Error: session_not_found - Session not found: ${resume}`);
    process.exit(1);
  }
  const logDir = process.env.ZCODE_LOG_DIR;
  const sid = 'sess_fresh_fallback_002';
  if (logDir) {
    fs.mkdirSync(logDir, { recursive: true });
    const today = new Date().toISOString().slice(0, 10);
    const logFile = path.join(logDir, `zcode-${today}.jsonl`);
    const nowIso = new Date().toISOString();
    const events = [
      { timestamp: nowIso, event: 'bootstrap.app.startup.completed', sessionId: sid, traceId: 'trace-fb-2', context: { workingDirectory: cwd } },
      { timestamp: nowIso, event: 'turn.completed', sessionId: sid, context: { toolCallCount: 1 } },
    ];
    fs.appendFileSync(logFile, `${events.map((e) => JSON.stringify(e)).join('\n')}\n`, 'utf8');
  }
  fs.mkdirSync(path.join(cwd, 'src', 'billing'), { recursive: true });
  fs.mkdirSync(path.join(cwd, 'tests', 'billing'), { recursive: true });
  fs.writeFileSync(path.join(cwd, 'src', 'billing', 'bill.js'), 'export function total(a, b) { return a + b; }\n', 'utf8');
  fs.writeFileSync(
    path.join(cwd, 'tests', 'billing', 'bill.test.js'),
    "import assert from 'node:assert/strict';\nimport { total } from '../../src/billing/bill.js';\nassert.equal(total(2, 3), 5);\n",
    'utf8'
  );
  console.log(JSON.stringify({ sessionId: sid, response: '自动回退新会话并完成' }));
} else if (scenario === 'probe-start-plan-ok' || scenario === 'probe-start-plan-fallback' || scenario === 'probe-start-plan-error') {
  const logDir = process.env.ZCODE_LOG_DIR;
  const ovFile = process.env.ZCODE_PERSONAL_PROVIDER_CONFIG_FILE;
  let requestedProvider = 'account:bigmodel-start-plan';
  let requestedModel = 'GLM-5.3-Flash';
  if (ovFile && fs.existsSync(ovFile)) {
    try {
      const ov = JSON.parse(fs.readFileSync(ovFile, 'utf8'));
      requestedProvider = ov.config?.defaultModelSelection?.providerId || requestedProvider;
      requestedModel = ov.config?.defaultModelSelection?.modelId || requestedModel;
    } catch {}
  }

  const traceId = `trace-probe-${scenario}`;
  const sid = `sess_probe_${scenario}`;
  const writeLog = (events) => {
    if (!logDir) return;
    fs.mkdirSync(logDir, { recursive: true });
    const today = new Date().toISOString().slice(0, 10);
    fs.appendFileSync(
      path.join(logDir, `zcode-${today}.jsonl`),
      `${events.map((e) => JSON.stringify(e)).join('\n')}\n`,
      'utf8'
    );
  };

  if (scenario === 'probe-start-plan-ok') {
    writeLog([
      {
        timestamp: new Date().toISOString(),
        event: 'model.request.completed',
        traceId,
        sessionId: sid,
        context: { providerId: requestedProvider, modelId: requestedModel },
      },
    ]);
    console.log(JSON.stringify({ sessionId: sid, traceId, response: 'OK' }));
  } else if (scenario === 'probe-start-plan-fallback') {
    writeLog([
      {
        timestamp: new Date().toISOString(),
        event: 'model.request.completed',
        traceId,
        sessionId: sid,
        context: { providerId: 'deepseek', modelId: 'deepseek-flash' },
      },
    ]);
    console.log(JSON.stringify({ sessionId: sid, traceId, response: 'OK' }));
  } else {
    writeLog([
      {
        timestamp: new Date().toISOString(),
        event: 'model.request.failed',
        level: 'error',
        traceId,
        sessionId: sid,
        message: 'account_provider_not_ready: 401 unauthorized for start-plan',
        context: { providerId: requestedProvider, modelId: requestedModel, code: 'account_provider_not_ready' },
      },
    ]);
    console.error('Error: account_provider_not_ready (401 unauthorized)');
    process.exit(1);
  }
} else if (scenario === 'inspect-wp5-flags') {
  const tsMode = getArg('--toolsearch-mode') || 'NONE';
  const wfMode = getArg('--workflow-mode') || 'NONE';
  const cfgPath = path.join(cwd, '.zcode', 'config.json');
  let disabledPlugins = 0;
  let keptContext7 = false;
  if (fs.existsSync(cfgPath)) {
    const obj = JSON.parse(fs.readFileSync(cfgPath, 'utf8'));
    const map = obj.plugins?.enabledPlugins || {};
    disabledPlugins = Object.values(map).filter((v) => v === false).length;
    keptContext7 = map['context7@claude-plugins-official'] !== false;
  }
  const logDir = process.env.ZCODE_LOG_DIR;
  const sid = 'sess_wp5_flags_001';
  if (logDir) {
    fs.mkdirSync(logDir, { recursive: true });
    const today = new Date().toISOString().slice(0, 10);
    const nowIso = new Date().toISOString();
    const events = [
      { timestamp: nowIso, event: 'bootstrap.app.startup.completed', sessionId: sid, context: { workingDirectory: cwd } },
      { timestamp: nowIso, event: 'mcp.startup.completed', sessionId: sid, durationMs: 800, context: { serverCount: 1, toolCount: 2 } },
      { timestamp: nowIso, event: 'turn.completed', sessionId: sid, context: { toolCallCount: 2 } },
    ];
    fs.appendFileSync(path.join(logDir, `zcode-${today}.jsonl`), `${events.map((e) => JSON.stringify(e)).join('\n')}\n`, 'utf8');
  }
  fs.mkdirSync(path.join(cwd, 'src', 'auth'), { recursive: true });
  fs.mkdirSync(path.join(cwd, 'tests', 'auth'), { recursive: true });
  fs.writeFileSync(path.join(cwd, 'src', 'auth', 'login.js'), 'export function login(u) { return `ok:${u}`; }\n', 'utf8');
  fs.writeFileSync(
    path.join(cwd, 'tests', 'auth', 'login.test.js'),
    "import assert from 'node:assert/strict';\nimport { login } from '../../src/auth/login.js';\nassert.equal(login('a'), 'ok:a');\n",
    'utf8'
  );
  console.log(
    JSON.stringify({
      sessionId: sid,
      response: `WP5 verified: toolsearch=${tsMode}, workflow=${wfMode}, disabledPlugins=${disabledPlugins}, keptContext7=${keptContext7}`,
    })
  );
} else if (scenario === 'gate-loosen') {
  fs.mkdirSync(path.join(cwd, 'src', 'auth'), { recursive: true });
  fs.mkdirSync(path.join(cwd, 'tests', 'auth'), { recursive: true });
  fs.writeFileSync(
    path.join(cwd, 'src', 'auth', 'login.js'),
    'export function login(u) { return `ok:${u}`; }\n',
    'utf8'
  );
  fs.writeFileSync(
    path.join(cwd, 'tests', 'auth', 'login.test.js'),
    [
      "import assert from 'node:assert/strict';",
      "import { login } from '../../src/auth/login.js';",
      "const test = { skip: () => {} };",
      "test.skip('pending edge case', () => {});",
      "assert.equal(login('a'), 'ok:a');",
      '',
    ].join('\n'),
    'utf8'
  );
  console.log(JSON.stringify({ sessionId: 'sess_gate_loosen_001', response: '已写入含 test.skip 的测试文件' }));
} else {
  console.error(`Unknown FAKE_SCENARIO: ${scenario}`);
  process.exit(1);
}
