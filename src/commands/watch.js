import fs from 'node:fs';
import { AmrError, EXIT_OK, EXIT_VALIDATION } from '../errors.js';
import { getRepoRoot } from '../git.js';
import { getTaskPaths, readRunJson } from '../state.js';
import { formatProgressBrief } from '../zcode_observer.js';

function readProgress(progressPath) {
  if (!fs.existsSync(progressPath)) return null;
  try {
    return JSON.parse(fs.readFileSync(progressPath, 'utf8'));
  } catch {
    return null;
  }
}

function readTimelineLines(timelinePath) {
  if (!fs.existsSync(timelinePath)) return [];
  try {
    return fs
      .readFileSync(timelinePath, 'utf8')
      .split(/\r?\n/)
      .filter((l) => l.trim().length > 0);
  } catch {
    return [];
  }
}

function sleep(ms) {
  return new Promise((r) => setTimeout(r, ms));
}

export async function cmdWatch(taskId, options = {}, cwd = process.cwd()) {
  if (!taskId) {
    throw new AmrError('缺少必填参数 <id>（用法：amr watch <id> [--follow] [--json]）', EXIT_VALIDATION);
  }

  const repoRoot = getRepoRoot(cwd);
  const runState = readRunJson(repoRoot, taskId);
  if (!runState) {
    throw new AmrError(`未找到任务 "${taskId}"`, EXIT_VALIDATION);
  }

  const taskPaths = getTaskPaths(repoRoot, taskId);
  const progress = readProgress(taskPaths.progressPath);
  const timeline = readTimelineLines(taskPaths.timelinePath);

  if (options.json) {
    process.stdout.write(
      `${JSON.stringify(
        {
          id: runState.id,
          lifecycle: runState.lifecycle,
          status: runState.status,
          executor: runState.executor,
          sessionId: progress?.sessionId || runState.sessionId || null,
          progress,
          timeline,
        },
        null,
        2
      )}\n`
    );
    return EXIT_OK;
  }

  const header = [
    `# amr watch: ${runState.id}`,
    `LIFECYCLE: ${runState.lifecycle} | STATUS: ${runState.status} | EXECUTOR: ${runState.executor}`,
  ];
  if (runState.status === 'PASS_RECOVERED') {
    header.push('RECOVERY NOTICE: 进程曾异常结束但结果通过测试，合并前请重点审核完整 diff。');
  }
  if (progress?.observerBlind) {
    header.push(`OBSERVER_BLIND: ${progress.observerBlindReason || '未匹配到 ZCode 日志事件'}（已退回只等不杀）`);
  }
  header.push(
    `SESSION: ${progress?.sessionId || runState.sessionId || '(pending)'} | MODEL: ${
      progress?.providerId && progress?.modelId ? `${progress.providerId}/${progress.modelId}` : '(pending)'
    }`,
    `PROGRESS: ${formatProgressBrief(progress)}`,
    'TIMELINE:'
  );
  process.stdout.write(`${header.join('\n')}\n`);

  let printedCount = 0;
  for (const line of timeline) {
    process.stdout.write(`  ${line}\n`);
    printedCount++;
  }
  if (printedCount === 0) {
    process.stdout.write('  (暂无事件记录)\n');
  }

  if (!options.follow || runState.lifecycle !== 'RUNNING') {
    return EXIT_OK;
  }

  process.stdout.write('--- 持续跟踪中 (按 Ctrl+C 退出，任务结束后自动停止) ---\n');
  while (true) {
    await sleep(2000);
    const latestRun = readRunJson(repoRoot, taskId);
    const latestLines = readTimelineLines(taskPaths.timelinePath);
    while (printedCount < latestLines.length) {
      process.stdout.write(`  ${latestLines[printedCount]}\n`);
      printedCount++;
    }
    if (!latestRun || latestRun.lifecycle !== 'RUNNING') {
      const finalProgress = readProgress(taskPaths.progressPath);
      process.stdout.write(
        `--- 任务已结束: LIFECYCLE=${latestRun?.lifecycle || 'UNKNOWN'} STATUS=${latestRun?.status || 'UNKNOWN'} | ${formatProgressBrief(finalProgress)} ---\n`
      );
      if (latestRun?.status === 'PASS_RECOVERED') {
        process.stdout.write('RECOVERY NOTICE: 进程曾异常结束但结果通过测试，合并前请重点审核完整 diff。\n');
      }
      break;
    }
  }

  return EXIT_OK;
}
