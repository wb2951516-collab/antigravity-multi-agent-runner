import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { loadConfig, buildExecutorInvocation } from '../src/config.js';
import { parseExecutorOutput } from '../src/parser.js';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const FIXTURES = path.join(__dirname, 'fixtures', 'cli');

test('loadConfig merges global executors.yaml with repo .amr.yaml overrides', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'amr-cfg-test-'));
  try {
    const globalCfg = path.join(dir, 'global.yaml');
    const repoDir = path.join(dir, 'repo');
    fs.mkdirSync(repoDir, { recursive: true });
    const repoCfg = path.join(repoDir, '.amr.yaml');

    fs.writeFileSync(
      globalCfg,
      `
max_retries: 3
clis:
  zcode:
    cmd: [node, 'D:\\ZCode\\zcode.cjs']
    prompt_args: [-p, '{prompt}', --cwd, '{cwd}', --json]
    resume_args: [--resume, '{session}']
    session_regex: 'sess_[A-Za-z0-9_-]+'
    output_format: zcode-json
    ignored_artifacts: ['.mimosa/']
  kimi:
    cmd: ['C:\\kimi.exe']
    prompt_args: [-p, '{prompt}', --output-format, stream-json]
    resume_args: [-S, '{session}']
    session_regex: 'session_[A-Za-z0-9_-]+'
    output_format: kimi-stream-json
executors:
  glm: { cli: zcode }
  kimi: { cli: kimi, args: [-m, 'kimi-code/kimi-for-coding'] }
`,
      'utf8'
    );

    fs.writeFileSync(
      repoCfg,
      `
max_retries: 5
executors:
  kimi: { cli: kimi, args: [-m, 'kimi-code/k3.1-pro'] }
  custom: { cli: zcode, args: [--locale, zh-CN] }
`,
      'utf8'
    );

    const cfg = loadConfig({ repoRoot: repoDir, globalConfigPath: globalCfg });
    assert.equal(cfg.max_retries, 5);
    assert.deepEqual(cfg.executors.kimi.args, ['-m', 'kimi-code/k3.1-pro']);
    assert.deepEqual(cfg.executors.custom.args, ['--locale', 'zh-CN']);
    assert.deepEqual(cfg.clis.zcode.ignored_artifacts, ['.mimosa/']);
    assert.ok(Array.isArray(cfg.diff_exclude) && cfg.diff_exclude.includes('package-lock.json'));
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('buildExecutorInvocation substitutes placeholders, handles resume and supports_resume=false', () => {
  const cfg = {
    clis: {
      zcode: {
        cmd: ['node', 'zcode.cjs'],
        prompt_args: ['-p', '{prompt}', '--cwd', '{cwd}', '--json'],
        resume_args: ['--resume', '{session}'],
        extra_args: ['--disallowed-tools', 'AskUserQuestion'],
        env: { FOO: 'bar' },
      },
      dsh: {
        cmd: ['dsh.ps1'],
        prompt_args: ['--profile', 'headless', '{prompt}'],
        supports_resume: false,
      },
    },
    executors: {
      glm: { cli: 'zcode', args: ['--no-color'] },
      dsh: { cli: 'dsh' },
    },
  };

  const inv1 = buildExecutorInvocation(cfg, 'glm', { prompt: 'hello', cwd: '/wt/a' });
  assert.equal(inv1.cmd, 'node');
  assert.deepEqual(inv1.args, [
    'zcode.cjs',
    '-p', 'hello', '--cwd', '/wt/a', '--json',
    '--disallowed-tools', 'AskUserQuestion',
    '--no-color',
    '--toolsearch-mode', 'auto',
  ]);
  assert.equal(inv1.env.FOO, 'bar');
  assert.equal(inv1.resumed, false);
  assert.equal(inv1.leanHeadless, true);

  const inv2 = buildExecutorInvocation(cfg, 'glm', {
    prompt: 'fix it',
    cwd: '/wt/a',
    sessionId: 'sess_123',
  });
  assert.equal(inv2.resumed, true);
  assert.deepEqual(inv2.args.slice(0, 3), ['zcode.cjs', '--resume', 'sess_123']);

  const invDsh = buildExecutorInvocation(cfg, 'dsh', {
    prompt: 'hello',
    cwd: '/wt/a',
    sessionId: 'sess_999',
  });
  assert.equal(invDsh.resumed, false);
  assert.match(invDsh.sessionReason, /不支持续会话/);
});

test('parseExecutorOutput extracts sessionId and final reply from real Phase 0 ZCode fixtures', () => {
  const cliCfg = { session_regex: 'sess_[A-Za-z0-9_-]+', output_format: 'zcode-json' };
  const raw1 = fs.readFileSync(path.join(FIXTURES, 'zcode', 'run1.stdout.txt'), 'utf8');
  const p1 = parseExecutorOutput(raw1, cliCfg);
  assert.equal(p1.sessionId, 'sess_20c179c4-d7b5-4c74-9e82-d31405e89353');
  assert.match(p1.finalReply, /导出 `add\(a, b\)`/);

  const raw2 = fs.readFileSync(path.join(FIXTURES, 'zcode', 'run2.stdout.txt'), 'utf8');
  const p2 = parseExecutorOutput(raw2, cliCfg);
  assert.equal(p2.sessionId, 'sess_20c179c4-d7b5-4c74-9e82-d31405e89353');
  assert.match(p2.finalReply, /新增并导出 `sub\(a, b\)`/);
});

test('parseExecutorOutput extracts sessionId and final reply from real Phase 0 Kimi fixtures', () => {
  const cliCfg = { session_regex: 'session_[A-Za-z0-9_-]+', output_format: 'kimi-stream-json' };
  const raw1 = fs.readFileSync(path.join(FIXTURES, 'kimi', 'run1.stdout.txt'), 'utf8');
  const p1 = parseExecutorOutput(raw1, cliCfg);
  assert.equal(p1.sessionId, 'session_af056157-852f-45b3-bbba-3f0df27a66ca');
  assert.match(p1.finalReply, /已完成，只改动了两个文件/);

  const raw2 = fs.readFileSync(path.join(FIXTURES, 'kimi', 'run2.stdout.txt'), 'utf8');
  const p2 = parseExecutorOutput(raw2, cliCfg);
  assert.equal(p2.sessionId, 'session_af056157-852f-45b3-bbba-3f0df27a66ca');
  assert.match(p2.finalReply, /我已导出 `sub\(a, b\)`/);
});

test('parseExecutorOutput truncates final reply to tail 600 chars and handles missing sessionId', () => {
  const longText = 'A'.repeat(300) + 'TAIL_MARKER_' + 'B'.repeat(595);
  const res = parseExecutorOutput(longText, { session_regex: 'sess_[0-9]+', output_format: 'plain-text' });
  assert.equal(res.sessionId, null);
  assert.ok(res.finalReply.length <= 600);
  assert.ok(res.finalReply.endsWith('B'.repeat(50)));
});
