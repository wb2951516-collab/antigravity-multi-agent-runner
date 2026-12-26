import test from 'node:test';
import assert from 'node:assert/strict';
import { parseAndValidateSpec } from '../src/spec.js';
import { EXIT_VALIDATION } from '../src/errors.js';

const EXECUTORS = new Set(['glm', 'kimi', 'kimi-think']);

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
