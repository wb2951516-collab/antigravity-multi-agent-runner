import test from 'node:test';
import assert from 'node:assert/strict';
import { evaluateMainRepo, evaluateGuardrails } from '../src/guardrails.js';
import { renderReportMarkdown, filterAndTruncateDiff } from '../src/report.js';

test('evaluateMainRepo allows ref advance explained by merge.log chain and rejects unexplained ref change', () => {
  const beforeRefs = { 'refs/heads/main': 'sha0', 'refs/heads/amr/t1': 'sha0' };
  const afterRefsGood = { 'refs/heads/main': 'sha2', 'refs/heads/amr/t1': 'sha0', 'refs/heads/amr/t2': 'sha1' };
  const mergeLog = [
    { taskId: 't0', ref: 'refs/heads/main', oldSha: 'sha0', newSha: 'sha1' },
    { taskId: 't2', ref: 'refs/heads/main', oldSha: 'sha1', newSha: 'sha2' },
  ];

  const rGood = evaluateMainRepo({
    beforeRefs,
    afterRefs: afterRefsGood,
    beforeStatus: {},
    afterStatus: { 'notes.txt': '??|abc' },
    mergeLog,
    knownTaskIds: new Set(['t1', 't2']),
  });
  assert.equal(rGood.pass, true);
  assert.deepEqual(rGood.unauthorizedRefs, []);
  assert.deepEqual(rGood.workspaceWarnings, ['added: notes.txt']);

  const afterRefsBad = { 'refs/heads/main': 'sha_rogue', 'refs/heads/amr/t1': 'sha0' };
  const rBad = evaluateMainRepo({
    beforeRefs,
    afterRefs: afterRefsBad,
    beforeStatus: {},
    afterStatus: {},
    mergeLog,
    knownTaskIds: new Set(['t1']),
  });
  assert.equal(rBad.pass, false);
  assert.equal(rBad.unauthorizedRefs.length, 1);
  assert.match(rBad.unauthorizedRefs[0], /refs\/heads\/main/);
});

test('evaluateGuardrails sets PASS, UNVERIFIED, and FAIL accurately including ignored_artifacts', () => {
  const passRes = evaluateGuardrails({
    changedFiles: ['.amr/TASK_SPEC.md', '.mimosa/reports/a.json', 'src/auth/a.js'],
    allowedPaths: ['src/auth/**'],
    ignoredArtifacts: ['.mimosa/'],
    mainRepo: { pass: true, unauthorizedRefs: [], workspaceWarnings: ['modified: README.md'] },
    executorExitCode: 0,
    timedOut: false,
    testSpec: { command: 'npm test', exemptReason: null },
    testResult: { exitCode: 0, timedOut: false, output: 'ok' },
  });
  assert.equal(passRes.status, 'PASS');
  assert.equal(passRes.checks.scope.status, 'PASS');
  assert.equal(passRes.checks.mainRepo.status, 'WARN');
  assert.equal(passRes.checks.test.status, 'PASS');

  const unverifiedRes = evaluateGuardrails({
    changedFiles: ['docs/a.md'],
    allowedPaths: ['docs/**'],
    ignoredArtifacts: [],
    mainRepo: { pass: true, unauthorizedRefs: [], workspaceWarnings: [] },
    executorExitCode: 0,
    timedOut: false,
    testSpec: { command: null, exemptReason: '仅文档修改' },
    testResult: null,
  });
  assert.equal(unverifiedRes.status, 'UNVERIFIED');

  const failRes = evaluateGuardrails({
    changedFiles: ['src/auth/a.js', '.env'],
    allowedPaths: ['src/auth/**'],
    ignoredArtifacts: [],
    mainRepo: { pass: true, unauthorizedRefs: [], workspaceWarnings: [] },
    executorExitCode: 0,
    timedOut: false,
    testSpec: { command: 'npm test', exemptReason: null },
    testResult: { exitCode: 1, timedOut: false, output: Array.from({ length: 60 }, (_, i) => `line-${i + 1}`).join('\n') },
  });
  assert.equal(failRes.status, 'FAIL');
  assert.deepEqual(failRes.outOfScope, ['.env']);
  assert.equal(failRes.testFailureTail.split('\n').length, 40);
  assert.match(failRes.testFailureTail, /line-60/);
});

test('renderReportMarkdown produces concise summary and filterAndTruncateDiff enforces exclusions and 8KB limit', () => {
  const md = renderReportMarkdown({
    taskId: 'login-api',
    executor: 'kimi',
    attempt: 2,
    status: 'FAIL',
    checks: {
      scope: { status: 'FAIL', detail: '1 out-of-scope' },
      mainRepo: { status: 'WARN', detail: '1 workspace warning' },
      test: { status: 'FAIL', detail: 'exit=1' },
      timeout: { status: 'PASS', detail: '12.3s / 1800s' },
      executor: { status: 'PASS', detail: 'exit=0' },
    },
    outOfScope: ['.env'],
    workspaceWarnings: ['modified: README.md'],
    diffStat: ' src/auth/login.js | 10 ++++++++++\n 1 file changed, 10 insertions(+)',
    testFailureTail: 'AssertionError: expected 1 to equal 2',
    finalReply: '已完成登录接口修改。',
    session: { id: 'session_abc', resumed: true, reason: '同执行端续接' },
  });

  assert.match(md, /STATUS: FAIL \(attempt 2\)/);
  assert.match(md, /OUT-OF-SCOPE:/);
  assert.match(md, /\.env/);
  assert.match(md, /TEST FAILURE TAIL/);
  assert.match(md, /SESSION: session_abc \(resumed: yes/);

  const rawDiff = [
    'diff --git a/package-lock.json b/package-lock.json\n--- a/package-lock.json\n+++ b/package-lock.json\n+lockline\n',
    'diff --git a/dist/app.js b/dist/app.js\n--- a/dist/app.js\n+++ b/dist/app.js\n+minified\n',
    `diff --git a/src/auth/login.js b/src/auth/login.js\n--- a/src/auth/login.js\n+++ b/src/auth/login.js\n+${'x'.repeat(10000)}\n`,
  ].join('');

  const filtered = filterAndTruncateDiff(rawDiff, {
    excludePatterns: ['package-lock.json', 'dist/**'],
    maxBytes: 8192,
  });
  assert.doesNotMatch(filtered.text, /package-lock\.json/);
  assert.doesNotMatch(filtered.text, /dist\/app\.js/);
  assert.equal(filtered.truncated, true);
  assert.ok(filtered.remainingBytes > 0);
  assert.match(filtered.output, /已截断/);
  assert.match(filtered.output, new RegExp(String(filtered.remainingBytes)));
});
