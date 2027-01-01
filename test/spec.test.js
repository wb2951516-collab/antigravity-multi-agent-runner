import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { parseAndValidateSpec } from '../src/spec.js';
import { EXIT_VALIDATION } from '../src/errors.js';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const SPEC_FIXTURES = path.join(__dirname, 'fixtures', 'specs');
const EXECUTORS = new Set(['glm', 'glm-high', 'kimi', 'kimi-think']);

test('parses valid spec with defaults', () => {
  const md = `---
id: login-api
executor: kimi-think
allowed_paths:
  - src/auth/**
  - tests/auth/**
test: npm test -- auth
---
## 目标
实现登录接口
`;
  const spec = parseAndValidateSpec(md, EXECUTORS);
  assert.equal(spec.id, 'login-api');
  assert.equal(spec.executor, 'kimi-think');
  assert.deepEqual(spec.allowed_paths, ['src/auth/**', 'tests/auth/**']);
  assert.deepEqual(spec.test, { command: 'npm test -- auth', exemptReason: null });
  assert.equal(spec.timeout_sec, 1800);
  assert.match(spec.body, /实现登录接口/);
});

test('supports test: { none: "<reason>" } exemption and omitted test', () => {
  const mdExempt = `---
id: doc-update
executor: glm
allowed_paths:
  - docs/**
test:
  none: 纯文档修改，无可执行单测
timeout_sec: 300
---
更新文档
`;
  const s1 = parseAndValidateSpec(mdExempt, EXECUTORS);
  assert.deepEqual(s1.test, { command: null, exemptReason: '纯文档修改，无可执行单测' });
  assert.equal(s1.timeout_sec, 300);

  const mdNoTest = `---
id: doc-update-2
executor: glm
allowed_paths:
  - docs/readme.md
---
更新文档
`;
  const s2 = parseAndValidateSpec(mdNoTest, EXECUTORS);
  assert.deepEqual(s2.test, { command: null, exemptReason: null });
});

test('rejects unknown top-level fields with exit code 2 and field name', () => {
  const md = `---
id: bad-field
executor: glm
allowed_paths:
  - src/**
model: gpt-5
---
正文
`;
  assert.throws(
    () => parseAndValidateSpec(md, EXECUTORS),
    (err) => err.exitCode === EXIT_VALIDATION && /model/.test(err.message)
  );
});

test('rejects missing frontmatter, invalid id, unknown executor, empty/overbroad allowed_paths', () => {
  const cases = [
    { name: 'no frontmatter', md: '# no yaml', field: /frontmatter/i },
    {
      name: 'invalid id uppercase/space',
      md: "---\nid: Bad ID!\nexecutor: glm\nallowed_paths: [src/**]\n---\nbody",
      field: /id/,
    },
    {
      name: 'unknown executor',
      md: "---\nid: t1\nexecutor: unknown-cli\nallowed_paths: [src/**]\n---\nbody",
      field: /executor/,
    },
    {
      name: 'empty allowed_paths',
      md: "---\nid: t1\nexecutor: glm\nallowed_paths: []\n---\nbody",
      field: /allowed_paths/,
    },
    {
      name: 'overbroad allowed_paths **',
      md: "---\nid: t1\nexecutor: glm\nallowed_paths:\n  - '**'\n---\nbody",
      field: /allowed_paths/,
    },
    {
      name: 'unsafe path traversal',
      md: "---\nid: t1\nexecutor: glm\nallowed_paths:\n  - '../outside/**'\n---\nbody",
      field: /allowed_paths/,
    },
    {
      name: 'invalid test object empty none',
      md: "---\nid: t1\nexecutor: glm\nallowed_paths: [src/**]\ntest:\n  none: '   '\n---\nbody",
      field: /test/,
    },
    {
      name: 'invalid test object unknown key',
      md: "---\nid: t1\nexecutor: glm\nallowed_paths: [src/**]\ntest:\n  skip: yes\n---\nbody",
      field: /test/,
    },
    {
      name: 'invalid timeout_sec negative',
      md: "---\nid: t1\nexecutor: glm\nallowed_paths: [src/**]\ntimeout_sec: -10\n---\nbody",
      field: /timeout_sec/,
    },
    {
      name: 'empty body',
      md: "---\nid: t1\nexecutor: glm\nallowed_paths: [src/**]\n---\n   \n",
      field: /正文|body/i,
    },
  ];

  for (const c of cases) {
    assert.throws(
      () => parseAndValidateSpec(c.md, EXECUTORS),
      (err) => err.exitCode === EXIT_VALIDATION && c.field.test(err.message),
      `case failed: ${c.name}`
    );
  }
});

test('supports preflight boolean field (default true) and rejects non-boolean', () => {
  const mdDefault = `---
id: pf-default
executor: glm
allowed_paths:
  - src/**
test: npm test
---
body
`;
  assert.equal(parseAndValidateSpec(mdDefault, EXECUTORS).preflight, true);

  const mdFalse = `---
id: pf-false
executor: glm
allowed_paths:
  - src/**
test: npm test
preflight: false
---
body
`;
  assert.equal(parseAndValidateSpec(mdFalse, EXECUTORS).preflight, false);

  const mdInvalid = `---
id: pf-bad
executor: glm
allowed_paths:
  - src/**
test: npm test
preflight: "false"
---
body
`;
  assert.throws(
    () => parseAndValidateSpec(mdInvalid, EXECUTORS),
    (err) => err.exitCode === EXIT_VALIDATION && /preflight/.test(err.message)
  );
});

test('rejects nested pwsh/powershell -Command in test (including real frontend fixtures) with actionable fix', () => {
  const real1 = fs.readFileSync(path.join(SPEC_FIXTURES, 'real-nested-pwsh-frontend-1.md'), 'utf8');
  const real2 = fs.readFileSync(path.join(SPEC_FIXTURES, 'real-nested-pwsh-frontend-2.md'), 'utf8');

  for (const [label, md] of [
    ['real-nested-pwsh-frontend-1', real1],
    ['real-nested-pwsh-frontend-2', real2],
    [
      'powershell.exe -c',
      "---\nid: t-ps-c\nexecutor: glm\nallowed_paths: [src/**]\ntest: powershell.exe -c \"$x=1; exit 0\"\n---\nbody\n",
    ],
    [
      'pwsh -EncodedCommand',
      "---\nid: t-ps-ec\nexecutor: glm\nallowed_paths: [src/**]\ntest: pwsh -EncodedCommand ZQBjAGgAbwA=\n---\nbody\n",
    ],
  ]) {
    assert.throws(
      () => parseAndValidateSpec(md, EXECUTORS),
      (err) =>
        err.exitCode === EXIT_VALIDATION &&
        /test/.test(err.message) &&
        /YAML|多行|直接写/.test(err.message),
      `expected nested pwsh rejection for ${label}`
    );
  }
});

test('allows pwsh -File and multiline YAML block scalar in test', () => {
  const mdFile = `---
id: t-ps-file
executor: glm
allowed_paths:
  - src/**
test: pwsh -NoProfile -File tools/run-tests.ps1
---
body
`;
  const s1 = parseAndValidateSpec(mdFile, EXECUTORS);
  assert.equal(s1.test.command, 'pwsh -NoProfile -File tools/run-tests.ps1');

  const mdMultiline = `---
id: t-multiline
executor: glm
allowed_paths:
  - src/**
test: |
  $fe = 'app/frontend'
  Write-Output "target=$fe"
---
body
`;
  const s2 = parseAndValidateSpec(mdMultiline, EXECUTORS);
  assert.match(s2.test.command, /\$fe = 'app\/frontend'/);
  assert.match(s2.test.command, /\n/);
});
