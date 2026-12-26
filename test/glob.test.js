import test from 'node:test';
import assert from 'node:assert/strict';
import {
  normalizePath,
  isOverbroadPattern,
  isUnsafePattern,
  matchGlob,
  checkScope,
  patternsOverlap,
  allowedPathsOverlap,
} from '../src/glob.js';

test('normalizePath converts backslashes and trims leading ./', () => {
  assert.equal(normalizePath('src\\auth\\login.js'), 'src/auth/login.js');
  assert.equal(normalizePath('./src/auth/login.js'), 'src/auth/login.js');
  assert.equal(normalizePath('src/auth//login.js'), 'src/auth/login.js');
});

test('isOverbroadPattern rejects *, **, /, ./**, /**', () => {
  for (const pat of ['*', '**', '/', './', './*', './**', '/*', '/**', '**/*', '**/**']) {
    assert.equal(isOverbroadPattern(pat), true, `expected overbroad: ${pat}`);
  }
  for (const pat of ['src/**', 'src/auth/*', '*.md', 'tests/auth/login.test.js']) {
    assert.equal(isOverbroadPattern(pat), false, `expected valid: ${pat}`);
  }
});

test('isUnsafePattern rejects parent traversal and absolute paths', () => {
  assert.equal(isUnsafePattern('../secret.txt'), true);
  assert.equal(isUnsafePattern('src/../../etc/passwd'), true);
  assert.equal(isUnsafePattern('/etc/passwd'), true);
  assert.equal(isUnsafePattern('C:\\Windows\\System32'), true);
  assert.equal(isUnsafePattern('src/auth/**'), false);
});

test('matchGlob handles *, **, ?, exact file, and directory prefix', () => {
  assert.equal(matchGlob('src/auth/**', 'src/auth/login.js'), true);
  assert.equal(matchGlob('src/auth/**', 'src/auth/nested/deep/jwt.js'), true);
  assert.equal(matchGlob('src/auth/**', 'src/billing/invoice.js'), false);
  assert.equal(matchGlob('src/auth/*', 'src/auth/login.js'), true);
  assert.equal(matchGlob('src/auth/*', 'src/auth/nested/jwt.js'), false);
  assert.equal(matchGlob('src/auth/?.js', 'src/auth/a.js'), true);
  assert.equal(matchGlob('src/auth/?.js', 'src/auth/ab.js'), false);
  assert.equal(matchGlob('src/auth/login.js', 'src/auth/login.js'), true);
  assert.equal(matchGlob('src/auth/login.js', 'src/auth/logout.js'), false);
  assert.equal(matchGlob('src/**/*.test.js', 'src/a.test.js'), true);
  assert.equal(matchGlob('src/**/*.test.js', 'src/a/b/c.test.js'), true);
  assert.equal(matchGlob('src/**/*.test.js', 'src/a/b/c.js'), false);
  assert.equal(matchGlob('src/auth/', 'src/auth/login.js'), true);
});

test('checkScope ignores .amr/ files and catches out-of-scope edits including .env', () => {
  const allowed = ['src/auth/**', 'tests/auth/**'];
  const changed = [
    '.amr/TASK_SPEC.md',
    '.amr/FEEDBACK-1.md',
    'src/auth/login.js',
    'tests/auth/login.test.js',
    '.env',
    'src/billing/pay.js',
  ];
  const res = checkScope(changed, allowed);
  assert.equal(res.pass, false);
  assert.deepEqual(res.inScope, ['src/auth/login.js', 'tests/auth/login.test.js']);
  assert.deepEqual(res.outOfScope, ['.env', 'src/billing/pay.js']);
  assert.deepEqual(res.ignored, ['.amr/TASK_SPEC.md', '.amr/FEEDBACK-1.md']);
});

test('checkScope passes when all non-.amr files are in allowed_paths', () => {
  const res = checkScope(['.amr/TASK_SPEC.md', 'src/auth/a.js'], ['src/auth/**']);
  assert.equal(res.pass, true);
  assert.deepEqual(res.outOfScope, []);
});

test('patternsOverlap detects exact, parent/child, glob, and disjoint patterns accurately', () => {
  assert.equal(patternsOverlap('src/auth/**', 'src/auth/login.js'), true);
  assert.equal(patternsOverlap('src/auth/login.js', 'src/auth/**'), true);
  assert.equal(patternsOverlap('src/auth/**', 'src/auth/sub/**'), true);
  assert.equal(patternsOverlap('src/**', 'src/auth/*'), true);
  assert.equal(patternsOverlap('src/auth/*.js', 'src/auth/login.js'), true);
  assert.equal(patternsOverlap('src/auth/*.js', 'src/auth/*.ts'), false);
  assert.equal(patternsOverlap('src/auth/**', 'src/billing/**'), false);
  assert.equal(patternsOverlap('src/auth/*', 'src/auth/sub/file.js'), false);
  assert.equal(patternsOverlap('src/**/*.test.js', 'src/auth/**'), true);
  assert.equal(patternsOverlap('src/auth/a.js', 'src/auth/b.js'), false);
});

test('allowedPathsOverlap checks pairs across two allowed_paths arrays', () => {
  const res1 = allowedPathsOverlap(['src/auth/**', 'tests/auth/**'], ['src/billing/**', 'src/auth/token.js']);
  assert.equal(res1.overlap, true);
  assert.deepEqual(res1.pairs, [['src/auth/**', 'src/auth/token.js']]);

  const res2 = allowedPathsOverlap(['src/auth/**'], ['src/billing/**', 'tests/billing/**']);
  assert.equal(res2.overlap, false);
  assert.deepEqual(res2.pairs, []);
});
