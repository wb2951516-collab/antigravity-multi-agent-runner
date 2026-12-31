import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFileSync, spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const AMR_BIN = path.resolve(__dirname, '..', 'bin', 'amr.js');
const FAKE_EXEC = path.resolve(__dirname, 'fake-executor.js');

function setupFixtureRepo(extraConfigYaml = '') {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'amr-e2e-'));
  const repo = path.join(root, 'repo');
  const globalCfg = path.join(root, 'executors.yaml');
  fs.mkdirSync(repo, { recursive: true });

  execFileSync('git', ['init', '-b', 'main'], { cwd: repo });
  execFileSync('git', ['config', 'user.name', 'amr-e2e'], { cwd: repo });
  execFileSync('git', ['config', 'user.email', 'amr-e2e@local'], { cwd: repo });
  fs.writeFileSync(path.join(repo, 'package.json'), '{"name":"demo","type":"module"}\n', 'utf8');
  fs.writeFileSync(path.join(repo, 'README.md'), '# demo\n', 'utf8');
  execFileSync('git', ['add', '.'], { cwd: repo });
  execFileSync('git', ['-c', 'commit.gpgsign=false', 'commit', '-m', 'chore: init'], { cwd: repo });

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
    help_args: [--help]
  fake-no-resume:
    cmd: [${JSON.stringify(process.execPath)}, ${JSON.stringify(FAKE_EXEC)}]
    prompt_args: [-p, '{prompt}', --cwd, '{cwd}', --json]
    supports_resume: false
    output_format: zcode-json
    help_args: [--help]
executors:
  fake-main: { cli: fake }
  fake-alt:  { cli: fake, args: [-m, alt] }
  fake-oneshot: { cli: fake-no-resume }
${extraConfigYaml}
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

function writeSpec(dir, name, content) {
  const p = path.join(dir, name);
  fs.writeFileSync(p, content, 'utf8');
  return p;
}

test('E2E 1: happy path run -> report (--json/--diff) -> merge -> status', () => {
  const { root, repo, globalCfg } = setupFixtureRepo();
  try {
    const specPath = writeSpec(
      root,
      't-ok.md',
      `---
id: login-api
executor: fake-main
allowed_paths:
  - src/auth/**
  - tests/auth/**
test: node tests/auth/login.test.js
---
## 目标
实现 login 函数
`
    );

    const runRes = runAmr(repo, globalCfg, ['run', '--spec', specPath], { FAKE_SCENARIO: 'ok' });
    assert.equal(runRes.exitCode, 0, runRes.stdout + runRes.stderr);
    assert.match(runRes.stdout, /STATUS: PASS/);
    assert.match(runRes.stdout, /SESSION: sess_fake_ok_001/);

    // report --json
    const rptJson = runAmr(repo, globalCfg, ['report', 'login-api', '--json']);
    assert.equal(rptJson.exitCode, 0);
    const parsed = JSON.parse(rptJson.stdout);
    assert.equal(parsed.status, 'PASS');
    assert.equal(parsed.checks.scope.status, 'PASS');
    assert.equal(parsed.session.id, 'sess_fake_ok_001');

    // report --diff
    const rptDiff = runAmr(repo, globalCfg, ['report', 'login-api', '--diff', 'src/auth/login.js']);
    assert.equal(rptDiff.exitCode, 0);
    assert.match(rptDiff.stdout, /export function login/);

    // merge
    const mergeRes = runAmr(repo, globalCfg, ['merge', 'login-api']);
    assert.equal(mergeRes.exitCode, 0, mergeRes.stdout + mergeRes.stderr);

    // 验证主仓库已包含改动且不含 .mimosa/
    assert.equal(fs.existsSync(path.join(repo, 'src', 'auth', 'login.js')), true);
    assert.equal(fs.existsSync(path.join(repo, '.mimosa')), false);
    const commitMsg = execFileSync('git', ['log', '-1', '--pretty=%B'], { cwd: repo, encoding: 'utf8' });
    assert.match(commitMsg, /login-api/);
    assert.match(commitMsg, /fake-main/);
    assert.match(commitMsg, /Checks:/);

    // worktree 已删除，状态目录保留
    assert.equal(fs.existsSync(path.join(`${repo}.amr-wt`, 'login-api')), false);
    assert.equal(fs.existsSync(path.join(repo, '.git', 'amr', 'tasks', 'login-api', 'run.json')), true);

    // status --json
    const st = runAmr(repo, globalCfg, ['status', '--json']);
    assert.equal(st.exitCode, 0);
    const list = JSON.parse(st.stdout);
    assert.equal(list.length, 1);
    assert.equal(list[0].lifecycle, 'MERGED');
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('E2E 2: out-of-scope + .env fails guardrail (exit 3) and merge --force only commits in-scope files', () => {
  const { root, repo, globalCfg } = setupFixtureRepo();
  try {
    const specPath = writeSpec(
      root,
      't-oos.md',
      `---
id: oos-task
executor: fake-main
allowed_paths:
  - src/auth/**
test:
  none: 仅测越界护栏
---
写文件
`
    );

    const runRes = runAmr(repo, globalCfg, ['run', '--spec', specPath], { FAKE_SCENARIO: 'out-of-scope' });
    assert.equal(runRes.exitCode, 3);
    assert.match(runRes.stdout, /STATUS: FAIL/);
    assert.match(runRes.stdout, /\.env/);
    assert.match(runRes.stdout, /src\/billing\/pay\.js/);

    // 不带 --force 拒绝合并
    const mergeDenied = runAmr(repo, globalCfg, ['merge', 'oos-task']);
    assert.equal(mergeDenied.exitCode, 2);

    // 带 --force 只合并 allowed_paths 内文件，并在输出中列出跳过的越界文件
    const mergeForced = runAmr(repo, globalCfg, ['merge', 'oos-task', '--force']);
    assert.equal(mergeForced.exitCode, 0, mergeForced.stdout + mergeForced.stderr);
    assert.match(mergeForced.stdout, /\.env/);
    assert.match(mergeForced.stdout, /src\/billing\/pay\.js/);
    assert.equal(fs.existsSync(path.join(repo, 'src', 'auth', 'login.js')), true);
    assert.equal(fs.existsSync(path.join(repo, '.env')), false);
    assert.equal(fs.existsSync(path.join(repo, 'src', 'billing', 'pay.js')), false);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('E2E 3: main-repo guardrail fails on unauthorized ref change, warns only on workspace change', () => {
  const { root, repo, globalCfg } = setupFixtureRepo();
  try {
    const specRef = writeSpec(
      root,
      't-ref.md',
      `---
id: rogue-ref
executor: fake-main
allowed_paths:
  - src/auth/**
test:
  none: 测试主仓 ref 校验
---
测试 ref 篡改
`
    );
    const resRef = runAmr(repo, globalCfg, ['run', '--spec', specRef], {
      FAKE_SCENARIO: 'mutate-main-ref',
      FAKE_MAIN_REPO: repo,
    });
    assert.equal(resRef.exitCode, 3);
    assert.match(resRef.stdout, /main-repo=FAIL/);
    assert.match(resRef.stdout, /refs\/heads\/main/);

    // 清理任务后测试仅工作区变化 → WARN 但不阻断 PASS
    runAmr(repo, globalCfg, ['discard', 'rogue-ref', '--yes']);

    const specWs = writeSpec(
      root,
      't-ws.md',
      `---
id: ws-warn
executor: fake-main
allowed_paths:
  - src/auth/**
test: node -e "process.exit(0)"
---
测试主工作区 WARN
`
    );
    const resWs = runAmr(repo, globalCfg, ['run', '--spec', specWs], {
      FAKE_SCENARIO: 'mutate-main-workspace',
      FAKE_MAIN_REPO: repo,
    });
    assert.equal(resWs.exitCode, 0, resWs.stdout + resWs.stderr);
    assert.match(resWs.stdout, /STATUS: PASS/);
    assert.match(resWs.stdout, /main-repo=WARN/);
    assert.match(resWs.stdout, /scratch-note\.txt/);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('E2E 4: timeout (124), nonzero exit (3), and UNVERIFIED (0)', () => {
  const { root, repo, globalCfg } = setupFixtureRepo();
  try {
    const specTimeout = writeSpec(
      root,
      't-to.md',
      `---
id: hang-task
executor: fake-main
allowed_paths: [src/auth/**]
timeout_sec: 1
---
超时测试
`
    );
    const resTo = runAmr(repo, globalCfg, ['run', '--spec', specTimeout], { FAKE_SCENARIO: 'timeout' });
    assert.equal(resTo.exitCode, 124);
    assert.match(resTo.stdout, /timeout=FAIL/);

    const specNz = writeSpec(
      root,
      't-nz.md',
      `---
id: crash-task
executor: fake-main
allowed_paths: [src/billing/**]
---
崩溃测试
`
    );
    const resNz = runAmr(repo, globalCfg, ['run', '--spec', specNz], { FAKE_SCENARIO: 'nonzero' });
    assert.equal(resNz.exitCode, 3);
    assert.match(resNz.stdout, /executor=FAIL \(exit=7\)/);

    const specDoc = writeSpec(
      root,
      't-doc.md',
      `---
id: doc-task
executor: fake-main
allowed_paths: [docs/**]
test:
  none: 纯文档
---
写文档
`
    );
    const resDoc = runAmr(repo, globalCfg, ['run', '--spec', specDoc], { FAKE_SCENARIO: 'doc-only' });
    assert.equal(resDoc.exitCode, 0);
    assert.match(resDoc.stdout, /STATUS: UNVERIFIED/);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('E2E 5: retry resumes session, switching --executor forces new session, max_retries enforced, discard saves patch', () => {
  const { root, repo, globalCfg } = setupFixtureRepo();
  try {
    const specPath = writeSpec(
      root,
      't-retry.md',
      `---
id: retry-task
executor: fake-main
allowed_paths:
  - src/auth/**
  - tests/auth/**
test: node tests/auth/login.test.js
---
实现 login
`
    );

    // 1) 首跑测试失败（拿到了 sess_retry_abc）
    const r1 = runAmr(repo, globalCfg, ['run', '--spec', specPath], { FAKE_SCENARIO: 'retry-flow' });
    assert.equal(r1.exitCode, 3);
    assert.match(r1.stdout, /test=FAIL/);
    assert.match(r1.stdout, /SESSION: sess_retry_abc/);

    // 2) 同执行端 retry → 续接 sess_retry_abc 且测试变 PASS
    const fb1 = writeSpec(root, 'fb1.md', '请把返回值改为 right');
    const r2 = runAmr(repo, globalCfg, ['retry', 'retry-task', '--feedback', fb1], { FAKE_SCENARIO: 'retry-flow' });
    assert.equal(r2.exitCode, 0, r2.stdout + r2.stderr);
    assert.match(r2.stdout, /STATUS: PASS \(attempt 2\)/);
    assert.match(r2.stdout, /resumed: yes/);
    assert.match(r2.stdout, /resumeArg=sess_retry_abc/);

    // 3) 切换 --executor fake-alt → 强制开新会话
    const fb2 = writeSpec(root, 'fb2.md', '换执行端再检查一次');
    const r3 = runAmr(repo, globalCfg, ['retry', 'retry-task', '--feedback', fb2, '--executor', 'fake-alt'], {
      FAKE_SCENARIO: 'retry-flow',
    });
    assert.equal(r3.exitCode, 0);
    assert.match(r3.stdout, /resumed: no/);
    assert.match(r3.stdout, /切换了执行端/);
    assert.match(r3.stdout, /resumeArg=NONE/);

    // 4) 第 3 次 retry（attempt 4，达到上限 3 次重试）成功，第 4 次 retry 应以退出码 2 拒绝
    const r4 = runAmr(repo, globalCfg, ['retry', 'retry-task', '--feedback', fb2], { FAKE_SCENARIO: 'retry-flow' });
    assert.equal(r4.exitCode, 0);
    const r5 = runAmr(repo, globalCfg, ['retry', 'retry-task', '--feedback', fb2], { FAKE_SCENARIO: 'retry-flow' });
    assert.equal(r5.exitCode, 2);
    assert.match(r5.stderr, /重试次数已达上限/);

    // 5) discard 不带 --yes 拒绝，带 --yes 导出 patch 后清理
    const discDeny = runAmr(repo, globalCfg, ['discard', 'retry-task']);
    assert.equal(discDeny.exitCode, 2);

    const discOk = runAmr(repo, globalCfg, ['discard', 'retry-task', '--yes']);
    assert.equal(discOk.exitCode, 0);
    const patchPath = path.join(repo, '.git', 'amr', 'tasks', 'retry-task', 'discarded.patch');
    assert.equal(fs.existsSync(patchPath), true);
    const patchText = fs.readFileSync(patchPath, 'utf8');
    assert.match(patchText, /src\/auth\/login\.js/);
    assert.equal(fs.existsSync(path.join(`${repo}.amr-wt`, 'retry-task')), false);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('E2E 6: parallel overlap rejection, sequential merges with merge.log ref tolerance, and doctor contract check', () => {
  const { root, repo, globalCfg } = setupFixtureRepo();
  try {
    const specA = writeSpec(
      root,
      'a.md',
      `---
id: task-a
executor: fake-main
allowed_paths:
  - src/auth/**
  - tests/auth/**
test: node tests/auth/login.test.js
---
任务 A
`
    );
    const specOverlap = writeSpec(
      root,
      'overlap.md',
      `---
id: task-overlap
executor: fake-main
allowed_paths:
  - src/auth/login.js
---
重叠任务
`
    );
    const specB = writeSpec(
      root,
      'b.md',
      `---
id: task-b
executor: fake-main
allowed_paths:
  - src/billing/**
  - tests/billing/**
test: node tests/billing/bill.test.js
---
任务 B
`
    );

    // 1) 运行任务 A
    const resA = runAmr(repo, globalCfg, ['run', '--spec', specA], { FAKE_SCENARIO: 'ok' });
    assert.equal(resA.exitCode, 0);

    // 2) 重叠路径的任务在 A 未合并前被退出码 2 拒绝
    const resOv = runAmr(repo, globalCfg, ['run', '--spec', specOverlap], { FAKE_SCENARIO: 'ok' });
    assert.equal(resOv.exitCode, 2);
    assert.match(resOv.stderr, /重叠|冲突/);
    assert.match(resOv.stderr, /task-a/);

    // 3) 不重叠的任务 B 正常运行（此时 A 尚未合并）
    const resB = runAmr(repo, globalCfg, ['run', '--spec', specB], { FAKE_SCENARIO: 'parallel-b' });
    assert.equal(resB.exitCode, 0);

    // 4) 先合并 A（推进 main 并记录 merge.log），再合并 B（在 B 的 worktree 中合入最新 main 并重跑 B 的测试）
    const mA = runAmr(repo, globalCfg, ['merge', 'task-a']);
    assert.equal(mA.exitCode, 0, mA.stdout + mA.stderr);

    // 在 A 合并后，若对 B 做一次 retry，main 虽已推进但有 merge.log 对应，不应误报 main-repo FAIL
    const fbB = writeSpec(root, 'fb-b.md', '微调');
    const retryB = runAmr(repo, globalCfg, ['retry', 'task-b', '--feedback', fbB], { FAKE_SCENARIO: 'parallel-b' });
    assert.equal(retryB.exitCode, 0, retryB.stdout + retryB.stderr);

    const mB = runAmr(repo, globalCfg, ['merge', 'task-b']);
    assert.equal(mB.exitCode, 0, mB.stdout + mB.stderr);
    assert.equal(fs.existsSync(path.join(repo, 'src', 'auth', 'login.js')), true);
    assert.equal(fs.existsSync(path.join(repo, 'src', 'billing', 'bill.js')), true);

    // 5) doctor 契约检查：正常应通过，缺少 flag 应报错退出码 1
    const docOk = runAmr(repo, globalCfg, ['doctor']);
    assert.equal(docOk.exitCode, 0, docOk.stdout + docOk.stderr);
    assert.match(docOk.stdout, /fake-main/);

    const docFail = runAmr(repo, globalCfg, ['doctor'], { FAKE_HELP_MODE: 'missing-flag' });
    assert.equal(docFail.exitCode, 1);
    assert.match(docFail.stdout + docFail.stderr, /--json|--resume/);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('E2E 7: merge aborts cleanly on conflict/retest failure/dirty main/wrong branch, and oneshot CLI explains no-resume', () => {
  const { root, repo, globalCfg } = setupFixtureRepo();
  try {
    // 1) supports_resume=false 档位 retry 必须开新会话并写明原因
    const specOne = writeSpec(
      root,
      'one.md',
      `---
id: oneshot-task
executor: fake-oneshot
allowed_paths:
  - src/auth/**
  - tests/auth/**
test: node tests/auth/login.test.js
---
一次性档位测试
`
    );
    const r1 = runAmr(repo, globalCfg, ['run', '--spec', specOne], { FAKE_SCENARIO: 'retry-flow' });
    assert.equal(r1.exitCode, 3);
    const fb = writeSpec(root, 'fb-one.md', '修正返回值为 right');
    const r2 = runAmr(repo, globalCfg, ['retry', 'oneshot-task', '--feedback', fb], { FAKE_SCENARIO: 'retry-flow' });
    assert.equal(r2.exitCode, 0, r2.stdout + r2.stderr);
    assert.match(r2.stdout, /resumed: no/);
    assert.match(r2.stdout, /不支持续会话/);

    // 2) 主仓库脏工作区时 merge 退出码 2 拒绝
    fs.writeFileSync(path.join(repo, 'dirty.txt'), 'dirty\n', 'utf8');
    const mDirty = runAmr(repo, globalCfg, ['merge', 'oneshot-task']);
    assert.equal(mDirty.exitCode, 2);
    assert.match(mDirty.stderr, /工作区不干净/);
    fs.unlinkSync(path.join(repo, 'dirty.txt'));

    // 3) 主仓库切到非基线分支时 merge 退出码 2 拒绝
    execFileSync('git', ['checkout', '-b', 'other-branch'], { cwd: repo });
    const mWrongBranch = runAmr(repo, globalCfg, ['merge', 'oneshot-task']);
    assert.equal(mWrongBranch.exitCode, 2);
    assert.match(mWrongBranch.stderr, /不一致/);
    execFileSync('git', ['checkout', 'main'], { cwd: repo });

    // 4) 主分支制造冲突修改 → merge 中止（exit 3），主分支 HEAD 纹丝不动且工作区干净
    fs.mkdirSync(path.join(repo, 'src', 'auth'), { recursive: true });
    fs.writeFileSync(path.join(repo, 'src', 'auth', 'login.js'), 'export function login() { return "conflict"; }\n', 'utf8');
    execFileSync('git', ['add', 'src/auth/login.js'], { cwd: repo });
    execFileSync('git', ['-c', 'commit.gpgsign=false', 'commit', '-m', 'main conflicting edit'], { cwd: repo });
    const headBeforeConflict = execFileSync('git', ['rev-parse', 'HEAD'], { cwd: repo, encoding: 'utf8' }).trim();

    const mConflict = runAmr(repo, globalCfg, ['merge', 'oneshot-task']);
    assert.equal(mConflict.exitCode, 3);
    assert.match(mConflict.stderr, /冲突/);
    const headAfterConflict = execFileSync('git', ['rev-parse', 'HEAD'], { cwd: repo, encoding: 'utf8' }).trim();
    assert.equal(headAfterConflict, headBeforeConflict);
    assert.equal(execFileSync('git', ['status', '--porcelain'], { cwd: repo, encoding: 'utf8' }).trim(), '');

    // 5) 清理 conflict 任务，再测试合入主分支后重跑测试失败 → 中止且主分支不动
    runAmr(repo, globalCfg, ['discard', 'oneshot-task', '--yes']);
    const specRetest = writeSpec(
      root,
      'retest.md',
      `---
id: retest-task
executor: fake-main
allowed_paths:
  - src/billing/**
  - tests/billing/**
test: node -e "const fs=require('fs'); if (fs.existsSync('BREAK_TEST')) process.exit(1);"
---
测试合入后重跑失败中止
`
    );
    const rtRun = runAmr(repo, globalCfg, ['run', '--spec', specRetest], { FAKE_SCENARIO: 'parallel-b' });
    assert.equal(rtRun.exitCode, 0);

    fs.writeFileSync(path.join(repo, 'BREAK_TEST'), '1\n', 'utf8');
    execFileSync('git', ['add', 'BREAK_TEST'], { cwd: repo });
    execFileSync('git', ['-c', 'commit.gpgsign=false', 'commit', '-m', 'break downstream test'], { cwd: repo });
    const headBeforeRetest = execFileSync('git', ['rev-parse', 'HEAD'], { cwd: repo, encoding: 'utf8' }).trim();

    const mRetestFail = runAmr(repo, globalCfg, ['merge', 'retest-task']);
    assert.equal(mRetestFail.exitCode, 3);
    assert.match(mRetestFail.stderr, /重跑测试失败/);
    const headAfterRetest = execFileSync('git', ['rev-parse', 'HEAD'], { cwd: repo, encoding: 'utf8' }).trim();
    assert.equal(headAfterRetest, headBeforeRetest);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('E2E 8: quota exhaustion exits 4 (PAUSED_QUOTA), preserves worktree, does not consume max_retries, and allows fallback handoff', () => {
  const { root, repo, globalCfg } = setupFixtureRepo();
  try {
    const specPath = writeSpec(
      root,
      'quota.md',
      `---
id: quota-task
executor: fake-main
allowed_paths:
  - src/auth/**
  - tests/auth/**
test: node tests/auth/login.test.js
---
额度中断与接力测试
`
    );

    // 1) 首次运行写完 partial.js 后触发 429 限流 -> 退出码 4, PAUSED_QUOTA, 半成品保留
    const r1 = runAmr(repo, globalCfg, ['run', '--spec', specPath], { FAKE_SCENARIO: 'quota-halfway' });
    assert.equal(r1.exitCode, 4, r1.stdout + r1.stderr);
    assert.match(r1.stdout, /STATUS: PAUSED_QUOTA/);
    assert.match(r1.stdout, /QUOTA EXHAUSTED:/);
    assert.match(r1.stdout, /15:30/);
    assert.match(r1.stdout, /partial\.js/);

    // 2) 连续 4 次额度暂停均不消耗 max_retries=3 上限
    const fb = writeSpec(root, 'fb-q.md', '继续完成剩余功能');
    for (let i = 0; i < 4; i++) {
      const rq = runAmr(repo, globalCfg, ['retry', 'quota-task', '--feedback', fb], { FAKE_SCENARIO: 'quota-halfway' });
      assert.equal(rq.exitCode, 4, `quota retry ${i} should pause with 4, not hit max_retries`);
    }

    // 3) 切换备用执行端 fake-alt 在同一 worktree 原地接力完成 -> PASS -> merge
    const rFinish = runAmr(repo, globalCfg, ['retry', 'quota-task', '--feedback', fb, '--executor', 'fake-alt'], {
      FAKE_SCENARIO: 'quota-resume-finish',
    });
    assert.equal(rFinish.exitCode, 0, rFinish.stdout + rFinish.stderr);
    assert.match(rFinish.stdout, /STATUS: PASS/);
    assert.match(rFinish.stdout, /hasPartial=true/);

    const mRes = runAmr(repo, globalCfg, ['merge', 'quota-task']);
    assert.equal(mRes.exitCode, 0, mRes.stdout + mRes.stderr);
    assert.equal(fs.existsSync(path.join(repo, 'src', 'auth', 'partial.js')), true);
    assert.equal(fs.existsSync(path.join(repo, 'src', 'auth', 'login.js')), true);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('E2E 9: outcome-based PASS_RECOVERED runs tests on abnormal exit with edits and allows merge without --force', () => {
  const { root, repo, globalCfg } = setupFixtureRepo();
  try {
    // 1) 超时但有范围内改动且测试通过 -> PASS_RECOVERED (exit 0), 顶部带提醒, 直接 merge 无需 --force
    const specPass = writeSpec(
      root,
      'pr-pass.md',
      `---
id: pr-timeout-pass
executor: fake-main
allowed_paths:
  - src/auth/**
  - tests/auth/**
test: node tests/auth/login.test.js
timeout_sec: 1
---
超时但代码和测试已就绪
`
    );
    const rPass = runAmr(repo, globalCfg, ['run', '--spec', specPass], {
      FAKE_SCENARIO: 'timeout-with-edits-pass',
    });
    assert.equal(rPass.exitCode, 0, rPass.stdout + rPass.stderr);
    assert.match(rPass.stdout, /STATUS: PASS_RECOVERED/);
    assert.match(rPass.stdout, /RECOVERY NOTICE/);
    assert.match(rPass.stdout, /test=PASS/);
    assert.match(rPass.stdout, /timeout=FAIL/);

    const mPass = runAmr(repo, globalCfg, ['merge', 'pr-timeout-pass']);
    assert.equal(mPass.exitCode, 0, mPass.stdout + mPass.stderr);
    const commitMsg = execFileSync('git', ['log', '-1', '--pretty=%B'], { cwd: repo, encoding: 'utf8' });
    assert.match(commitMsg, /Status: PASS_RECOVERED/);
    assert.doesNotMatch(commitMsg, /Forced: true/);

    // 2) 超时但有改动且测试失败 -> FAIL (exit 124), 测试确实被执行并输出失败尾部
    const specFail = writeSpec(
      root,
      'pr-fail.md',
      `---
id: pr-timeout-fail
executor: fake-main
allowed_paths:
  - src/auth/**
  - tests/auth/**
test: node tests/auth/login.test.js
timeout_sec: 1
---
超时且测试失败
`
    );
    const rFail = runAmr(repo, globalCfg, ['run', '--spec', specFail], {
      FAKE_SCENARIO: 'timeout-with-edits-fail',
    });
    assert.equal(rFail.exitCode, 124, rFail.stdout + rFail.stderr);
    assert.match(rFail.stdout, /STATUS: FAIL/);
    assert.match(rFail.stdout, /test=FAIL/);
    assert.match(rFail.stdout, /TEST FAILURE TAIL/);
    runAmr(repo, globalCfg, ['discard', 'pr-timeout-fail', '--yes']);

    // 3) 非零退出但改动通过测试 -> PASS_RECOVERED (exit 0)
    const specNzPass = writeSpec(
      root,
      'pr-nz-pass.md',
      `---
id: pr-nonzero-pass
executor: fake-main
allowed_paths:
  - src/auth/**
  - tests/auth/**
test: node tests/auth/login.test.js
---
非零退出但通过测试
`
    );
    const rNz = runAmr(repo, globalCfg, ['run', '--spec', specNzPass], {
      FAKE_SCENARIO: 'nonzero-with-edits-pass',
    });
    assert.equal(rNz.exitCode, 0, rNz.stdout + rNz.stderr);
    assert.match(rNz.stdout, /STATUS: PASS_RECOVERED/);
    assert.match(rNz.stdout, /executor=FAIL \(exit=5\)/);
    runAmr(repo, globalCfg, ['discard', 'pr-nonzero-pass', '--yes']);

    // 4) 写了一半但过弱测试 -> PASS_RECOVERED 且报告明确提醒必须审完整 diff
    const specHalf = writeSpec(
      root,
      'pr-half.md',
      `---
id: pr-halfway
executor: fake-main
allowed_paths:
  - src/auth/**
  - tests/auth/**
test: node tests/auth/login.test.js
timeout_sec: 1
---
写了一半通过弱测试
`
    );
    const rHalf = runAmr(repo, globalCfg, ['run', '--spec', specHalf], {
      FAKE_SCENARIO: 'timeout-halfway-weak-test',
    });
    assert.equal(rHalf.exitCode, 0, rHalf.stdout + rHalf.stderr);
    assert.match(rHalf.stdout, /STATUS: PASS_RECOVERED/);
    assert.match(rHalf.stdout, /完整 diff/);
    runAmr(repo, globalCfg, ['discard', 'pr-halfway', '--yes']);

    // 5) 超时 + 有改动 + 无可执行测试 (test: none) -> 仍判 FAIL (exit 124)
    const specNoTest = writeSpec(
      root,
      'pr-notest.md',
      `---
id: pr-timeout-notest
executor: fake-main
allowed_paths:
  - docs/**
test:
  none: 纯文档
timeout_sec: 1
---
无测试兜底的超时改动
`
    );
    const rNoTest = runAmr(repo, globalCfg, ['run', '--spec', specNoTest], {
      FAKE_SCENARIO: 'timeout-doc-only',
    });
    assert.equal(rNoTest.exitCode, 124, rNoTest.stdout + rNoTest.stderr);
    assert.match(rNoTest.stdout, /STATUS: FAIL/);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});
