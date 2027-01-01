import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFileSync, spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { loadConfig } from '../src/config.js';
import { EXIT_VALIDATION } from '../src/errors.js';
import {
  createWorktree,
  getHeadSha,
  getWorktreeChangedFiles,
  removeWorktreeAndBranch,
  setupWorktreeLinks,
  snapshotLinkedEnv,
  diffLinkedEnvSnapshots,
  unlinkWorktreeLinks,
} from '../src/git.js';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const AMR_BIN = path.resolve(__dirname, '..', 'bin', 'amr.js');
const FAKE_EXEC = path.resolve(__dirname, 'fake-executor.js');

function makeRepoWithUntrackedDeps() {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'amr-wtlinks-'));
  const repo = path.join(root, 'repo');
  const globalCfg = path.join(root, 'executors.yaml');
  fs.mkdirSync(repo, { recursive: true });

  execFileSync('git', ['init', '-b', 'main'], { cwd: repo });
  execFileSync('git', ['config', 'user.name', 'amr-test'], { cwd: repo });
  execFileSync('git', ['config', 'user.email', 'amr-test@local'], { cwd: repo });
  fs.writeFileSync(path.join(repo, '.gitignore'), 'backend/.venv/\nfrontend/node_modules/\n', 'utf8');
  fs.writeFileSync(path.join(repo, 'README.md'), '# demo\n', 'utf8');
  execFileSync('git', ['add', '.'], { cwd: repo });
  execFileSync('git', ['-c', 'commit.gpgsign=false', 'commit', '-m', 'chore: init'], { cwd: repo });

  // 主仓未跟踪运行依赖（含真实内容以验证字节级完好）
  const venvScripts = path.join(repo, 'backend', '.venv', 'Scripts');
  const venvSite = path.join(repo, 'backend', '.venv', 'Lib', 'site-packages');
  fs.mkdirSync(venvScripts, { recursive: true });
  fs.mkdirSync(venvSite, { recursive: true });
  fs.writeFileSync(path.join(venvScripts, 'python.exe'), 'FAKE-PYTHON-BINARY-SENTINEL-v1', 'utf8');
  fs.writeFileSync(path.join(venvSite, 'pkg.py'), 'SENTINEL = 42\n', 'utf8');

  const nmPkg = path.join(repo, 'frontend', 'node_modules', 'demo-pkg');
  fs.mkdirSync(nmPkg, { recursive: true });
  fs.writeFileSync(path.join(nmPkg, 'index.js'), 'export const sentinel = "nm-ok";\n', 'utf8');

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

function assertMainRepoDepsIntact(repo) {
  assert.equal(
    fs.readFileSync(path.join(repo, 'backend', '.venv', 'Scripts', 'python.exe'), 'utf8'),
    'FAKE-PYTHON-BINARY-SENTINEL-v1',
    'main repo .venv/Scripts/python.exe must remain 100% intact'
  );
  assert.equal(
    fs.readFileSync(path.join(repo, 'backend', '.venv', 'Lib', 'site-packages', 'pkg.py'), 'utf8'),
    'SENTINEL = 42\n',
    'main repo .venv site-packages must remain 100% intact'
  );
  assert.equal(
    fs.readFileSync(path.join(repo, 'frontend', 'node_modules', 'demo-pkg', 'index.js'), 'utf8'),
    'export const sentinel = "nm-ok";\n',
    'main repo node_modules must remain 100% intact'
  );
}

test('loadConfig parses and validates worktree_links from .amr.yaml and global config', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'amr-cfg-links-'));
  try {
    const globalCfg = path.join(dir, 'global.yaml');
    const repoDir = path.join(dir, 'repo');
    fs.mkdirSync(repoDir, { recursive: true });
    const repoCfg = path.join(repoDir, '.amr.yaml');

    fs.writeFileSync(globalCfg, 'worktree_links:\n  - backend/.venv\n', 'utf8');
    assert.deepEqual(loadConfig({ repoRoot: repoDir, globalConfigPath: globalCfg }).worktree_links, ['backend/.venv']);

    fs.writeFileSync(
      repoCfg,
      'worktree_links:\n  - ./backend/.venv/\n  - frontend\\node_modules\n  - backend/.venv\n',
      'utf8'
    );
    assert.deepEqual(loadConfig({ repoRoot: repoDir, globalConfigPath: globalCfg }).worktree_links, [
      'backend/.venv',
      'frontend/node_modules',
    ]);

    for (const badYaml of [
      'worktree_links: backend/.venv\n',
      'worktree_links:\n  - ../outside\n',
      'worktree_links:\n  - C:\\venv\n',
      'worktree_links:\n  - .git/objects\n',
      'worktree_links:\n  - backend/*\n',
      'worktree_links:\n  - .\n',
    ]) {
      fs.writeFileSync(repoCfg, badYaml, 'utf8');
      assert.throws(
        () => loadConfig({ repoRoot: repoDir, globalConfigPath: globalCfg }),
        (err) => err.exitCode === EXIT_VALIDATION && /worktree_links/.test(err.message),
        `expected validation error for:\n${badYaml}`
      );
    }
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('setupWorktreeLinks links untracked dirs, hides from git status, and removeWorktreeAndBranch never deletes main repo targets', () => {
  const { root, repo } = makeRepoWithUntrackedDeps();
  try {
    const head = getHeadSha(repo);
    const wt = createWorktree(repo, 'link-unit', 'main');
    const linkPaths = ['backend/.venv', 'frontend/node_modules', 'nonexistent/.venv'];

    const res = setupWorktreeLinks(repo, wt.worktreePath, linkPaths);
    assert.deepEqual(res.linked, ['backend/.venv', 'frontend/node_modules']);
    assert.equal(res.warnings.length, 1);
    assert.match(res.warnings[0], /nonexistent\/\.venv/);

    // worktree 内可直接读取联接目标内容
    const wtPy = path.join(wt.worktreePath, 'backend', '.venv', 'Scripts', 'python.exe');
    assert.equal(fs.readFileSync(wtPy, 'utf8'), 'FAKE-PYTHON-BINARY-SENTINEL-v1');
    assert.equal(fs.lstatSync(path.join(wt.worktreePath, 'backend', '.venv')).isSymbolicLink(), true);

    // git status / getWorktreeChangedFiles 不得将联接目录报为未跟踪改动
    assert.deepEqual(getWorktreeChangedFiles(wt.worktreePath, head), []);

    // 安全卸载后删除 worktree，主仓目标文件必须 100% 完好
    removeWorktreeAndBranch(repo, wt.worktreePath, wt.branch, res.linked);
    assert.equal(fs.existsSync(wt.worktreePath), false);
    assertMainRepoDepsIntact(repo);

    // 即使直接对带联接的目录走 unlinkWorktreeLinks + fs.rmSync 回退路径，主仓目标依然 100% 完好
    const wt2 = createWorktree(repo, 'link-fallback', 'main');
    setupWorktreeLinks(repo, wt2.worktreePath, ['backend/.venv']);
    unlinkWorktreeLinks(wt2.worktreePath, ['backend/.venv']);
    assert.equal(fs.existsSync(path.join(wt2.worktreePath, 'backend', '.venv')), false);
    assertMainRepoDepsIntact(repo);
    removeWorktreeAndBranch(repo, wt2.worktreePath, wt2.branch);
    assertMainRepoDepsIntact(repo);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('E2E P2: merge and discard clean worktree_links safely with main repo .venv intact, and overlap with allowed_paths is rejected', () => {
  const { root, repo, globalCfg } = makeRepoWithUntrackedDeps();
  try {
    fs.writeFileSync(
      path.join(repo, '.amr.yaml'),
      'worktree_links:\n  - backend/.venv\n  - frontend/node_modules\n',
      'utf8'
    );
    execFileSync('git', ['add', '.amr.yaml'], { cwd: repo });
    execFileSync('git', ['-c', 'commit.gpgsign=false', 'commit', '-m', 'chore: add .amr.yaml'], { cwd: repo });

    // 1) allowed_paths 与 worktree_links 重叠 -> exit 2 拒绝派发
    const badSpec = path.join(root, 'bad-overlap.md');
    fs.writeFileSync(
      badSpec,
      `---
id: bad-link-overlap
executor: fake-main
allowed_paths:
  - backend/.venv/**
test:
  none: test overlap
---
试图修改联接目录
`,
      'utf8'
    );
    const badRes = runAmr(repo, globalCfg, ['run', '--spec', badSpec], { FAKE_SCENARIO: 'ok' });
    assert.equal(badRes.exitCode, EXIT_VALIDATION);
    assert.match(badRes.stderr, /worktree_links/);
    assert.equal(fs.existsSync(path.join(`${repo}.amr-wt`, 'bad-link-overlap')), false);

    // 2) 正常任务 run -> merge，断言 worktree 被清且主仓 .venv / node_modules 完好
    const mergeSpec = path.join(root, 't-merge.md');
    fs.writeFileSync(
      mergeSpec,
      `---
id: link-merge-ok
executor: fake-main
allowed_paths:
  - src/auth/**
  - tests/auth/**
test: node tests/auth/login.test.js
---
正常实现并合并
`,
      'utf8'
    );
    const run1 = runAmr(repo, globalCfg, ['run', '--spec', mergeSpec], { FAKE_SCENARIO: 'ok' });
    assert.equal(run1.exitCode, 0, run1.stdout + run1.stderr);
    assert.match(run1.stdout, /STATUS: PASS/);
    const mRes = runAmr(repo, globalCfg, ['merge', 'link-merge-ok']);
    assert.equal(mRes.exitCode, 0, mRes.stdout + mRes.stderr);
    assert.equal(fs.existsSync(path.join(`${repo}.amr-wt`, 'link-merge-ok')), false);
    assertMainRepoDepsIntact(repo);

    // 3) 正常任务 run -> discard --yes，断言主仓 .venv / node_modules 完好
    const discardSpec = path.join(root, 't-discard.md');
    fs.writeFileSync(
      discardSpec,
      `---
id: link-discard-ok
executor: fake-main
allowed_paths:
  - src/billing/**
  - tests/billing/**
test: node tests/billing/bill.test.js
---
实现后丢弃
`,
      'utf8'
    );
    const run2 = runAmr(repo, globalCfg, ['run', '--spec', discardSpec], { FAKE_SCENARIO: 'parallel-b' });
    assert.equal(run2.exitCode, 0, run2.stdout + run2.stderr);
    const dRes = runAmr(repo, globalCfg, ['discard', 'link-discard-ok', '--yes']);
    assert.equal(dRes.exitCode, 0, dRes.stdout + dRes.stderr);
    assert.equal(fs.existsSync(path.join(`${repo}.amr-wt`, 'link-discard-ok')), false);
    assertMainRepoDepsIntact(repo);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('snapshotLinkedEnv and diffLinkedEnvSnapshots detect mutations inside linked shared dir while ignoring build caches', () => {
  const { root, repo } = makeRepoWithUntrackedDeps();
  try {
    const before = snapshotLinkedEnv(repo, ['backend/.venv', 'frontend/node_modules']);
    assert.deepEqual(diffLinkedEnvSnapshots(before, snapshotLinkedEnv(repo, ['backend/.venv', 'frontend/node_modules'])), []);

    // 构建/测试工具正常写入的临时缓存目录（.vite / .vite-temp / .cache / __pycache__）不应触发假告警
    fs.mkdirSync(path.join(repo, 'frontend', 'node_modules', '.vite'), { recursive: true });
    fs.writeFileSync(path.join(repo, 'frontend', 'node_modules', '.vite', 'deps.json'), '{}', 'utf8');
    fs.mkdirSync(path.join(repo, 'frontend', 'node_modules', '.vite-temp'), { recursive: true });
    fs.mkdirSync(path.join(repo, 'frontend', 'node_modules', '.cache'), { recursive: true });
    const afterCacheOnly = snapshotLinkedEnv(repo, ['backend/.venv', 'frontend/node_modules']);
    assert.deepEqual(
      diffLinkedEnvSnapshots(before, afterCacheOnly),
      [],
      'expected .vite / .vite-temp / .cache build caches not to trigger LINKED-ENV WARN'
    );

    // 模拟执行端在 .venv/Lib/site-packages 中装包 -> 仍须精准告警
    fs.writeFileSync(path.join(repo, 'backend', '.venv', 'Lib', 'site-packages', 'new_dep.py'), 'x=1\n', 'utf8');
    const after = snapshotLinkedEnv(repo, ['backend/.venv', 'frontend/node_modules']);
    const warns = diffLinkedEnvSnapshots(before, after);
    assert.equal(warns.length, 1);
    assert.match(warns[0], /LINKED-ENV WARN.*backend\/\.venv/);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});
