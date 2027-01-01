import fs from 'node:fs';
import path from 'node:path';
import { AmrError, EXIT_VALIDATION } from '../errors.js';
import { loadConfig } from '../config.js';
import {
  createWorktree,
  getCurrentBranch,
  getHeadSha,
  getRepoRoot,
  removeWorktreeAndBranch,
  setupWorktreeLinks,
} from '../git.js';
import { allowedPathsOverlap } from '../glob.js';
import { classifyPreflightTestResult, extractTailLines } from '../guardrails.js';
import { runShellTest } from '../process.js';
import { parseAndValidateSpec } from '../spec.js';
import { getTaskPaths, listAllTasks, taskExists } from '../state.js';
import { executeAttempt } from '../runner.js';

export async function cmdRun(options, cwd = process.cwd()) {
  const specFile = options.spec;
  if (!specFile) {
    throw new AmrError('缺少必填参数 --spec <path>', EXIT_VALIDATION);
  }
  const absSpecPath = path.resolve(cwd, specFile);
  if (!fs.existsSync(absSpecPath)) {
    throw new AmrError(`任务书文件不存在: ${absSpecPath}`, EXIT_VALIDATION);
  }

  const repoRoot = getRepoRoot(cwd);
  const config = loadConfig({ repoRoot });
  const availableExecutors = new Set(Object.keys(config.executors || {}));
  const specRaw = fs.readFileSync(absSpecPath, 'utf8');
  const spec = parseAndValidateSpec(specRaw, availableExecutors);

  // 检查 id 唯一性
  if (taskExists(repoRoot, spec.id)) {
    throw new AmrError(
      `任务 id "${spec.id}" 已存在（位于 .git/amr/tasks/${spec.id}）。请更换新 id 或对已有任务使用 amr retry`,
      EXIT_VALIDATION
    );
  }

  // 检查主仓库处于命名分支
  const baseBranch = getCurrentBranch(repoRoot);
  if (!baseBranch) {
    throw new AmrError('主仓库当前处于 detached HEAD 状态，请先切换到具体分支再运行 amr run', EXIT_VALIDATION);
  }
  const baseSha = getHeadSha(repoRoot);

  // 冲突预检：检查所有运行中或未合并任务的 allowed_paths 重叠
  const activeTasks = listAllTasks(repoRoot).filter(
    (t) => t.lifecycle !== 'MERGED' && t.lifecycle !== 'DISCARDED'
  );
  for (const other of activeTasks) {
    const ov = allowedPathsOverlap(spec.allowed_paths, other.allowed_paths || []);
    if (ov.overlap) {
      const pairStr = ov.pairs.map(([a, b]) => `${a} <-> ${b}`).join(', ');
      throw new AmrError(
        `路径冲突预检失败：任务 "${spec.id}" 与未合并任务 "${other.id}"（${other.lifecycle}）的 allowed_paths 存在重叠 [${pairStr}]`,
        EXIT_VALIDATION
      );
    }
  }

  // 校验 allowed_paths 不得与只读共享目录 worktree_links 重叠
  if (Array.isArray(config.worktree_links) && config.worktree_links.length > 0) {
    const linkPatterns = config.worktree_links.flatMap((p) => [p, `${p}/**`]);
    const linkOv = allowedPathsOverlap(spec.allowed_paths, linkPatterns);
    if (linkOv.overlap) {
      const pairStr = linkOv.pairs.map(([a, b]) => `${a} <-> ${b}`).join(', ');
      throw new AmrError(
        `路径冲突预检失败：任务 "${spec.id}" 的 allowed_paths 与只读共享联接目录 worktree_links 存在重叠 [${pairStr}]。请将 worktree_links 排除出 allowed_paths`,
        EXIT_VALIDATION
      );
    }
  }

  // 建 worktree 并复制任务书副本（之后一律以副本为准）
  const { worktreePath, branch } = createWorktree(repoRoot, spec.id, baseBranch);
  const linkSetup = setupWorktreeLinks(repoRoot, worktreePath, config.worktree_links || []);
  const taskPaths = getTaskPaths(repoRoot, spec.id);
  fs.mkdirSync(taskPaths.dir, { recursive: true });
  fs.writeFileSync(taskPaths.specPath, specRaw, 'utf8');

  const wtAmrDir = path.join(worktreePath, '.amr');
  fs.mkdirSync(wtAmrDir, { recursive: true });
  fs.writeFileSync(path.join(wtAmrDir, 'TASK_SPEC.md'), specRaw, 'utf8');

  // 派发前 test 预检（默认开启；跑不起来时安全清理空 worktree 并以 exit 2 拒绝派发，零额度消耗）
  let baselineTest;
  if (!spec.test.command) {
    baselineTest = {
      status: 'SKIPPED',
      exitCode: null,
      durationSec: 0,
      reason: spec.test.exemptReason ? 'test exempt' : 'no test configured',
    };
  } else if (spec.preflight === false) {
    baselineTest = {
      status: 'SKIPPED',
      exitCode: null,
      durationSec: 0,
      reason: 'preflight=false',
    };
  } else {
    const pfRes = await runShellTest(spec.test.command, worktreePath, spec.timeout_sec);
    const pfOutput = [pfRes.stdout, pfRes.stderr].filter(Boolean).join('\n');
    const pfClassified = classifyPreflightTestResult({
      testCommand: spec.test.command,
      testResult: {
        exitCode: pfRes.exitCode,
        timedOut: pfRes.timedOut,
        durationSec: pfRes.durationSec,
        output: pfOutput,
      },
      allowedPaths: spec.allowed_paths,
    });
    if (pfClassified.outcome === 'BROKEN') {
      removeWorktreeAndBranch(repoRoot, worktreePath, branch, linkSetup.linked);
      fs.rmSync(taskPaths.dir, { recursive: true, force: true });
      const tail = extractTailLines(pfOutput, 15);
      const linkHint =
        linkSetup.warnings.length > 0 ? `\n联接提示：${linkSetup.warnings.join('; ')}` : '';
      const tailBlock = tail ? `\n输出摘要：\n${tail}` : '';
      throw new AmrError(
        `派发前 test 预检失败（未启动执行端，已安全清理空 worktree）：${pfClassified.reason} (exit=${pfClassified.exitCode})。请检查 test 命令或 .amr.yaml 中的 worktree_links（若确需跳过预检可在任务书设置 preflight: false）${linkHint}${tailBlock}`,
        EXIT_VALIDATION
      );
    }
    baselineTest = {
      status: pfClassified.outcome,
      exitCode: pfClassified.exitCode,
      durationSec: pfClassified.durationSec,
      reason: pfClassified.reason,
    };
  }

  const runState = {
    id: spec.id,
    baseBranch,
    baseSha,
    branch,
    worktreePath,
    worktreeLinks: linkSetup.linked,
    worktreeLinkExcludes: linkSetup.excludePatterns,
    worktreeLinkWarnings: linkSetup.warnings,
    baselineTest,
    executor: spec.executor,
    allowed_paths: spec.allowed_paths,
    test: spec.test,
    timeout_sec: spec.timeout_sec,
    lifecycle: 'RUNNING',
    status: 'RUNNING',
    sessionId: null,
    sessionResumed: false,
    sessionReason: '',
    attempts: [],
    createdAt: new Date().toISOString(),
    updatedAt: new Date().toISOString(),
  };

  const result = await executeAttempt({
    repoRoot,
    config,
    spec,
    runState,
    executorName: spec.executor,
    attemptNumber: 1,
    feedbackIndex: 0,
    sessionIdForResume: null,
    forceNewSessionReason: '首次执行，新开会话',
  });

  process.stdout.write(result.reportMd);
  return result.exitCode;
}
