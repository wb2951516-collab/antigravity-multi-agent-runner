import { checkScope } from './glob.js';

const MAX_TEST_TAIL_LINES = 40;

function isExplainedByMergeLog(refName, oldSha, newSha, mergeLog) {
  // 检查 mergeLog 中针对该 ref 是否存在从 oldSha 到 newSha 的合法推进链
  const relevant = (mergeLog || []).filter((e) => e && e.ref === refName);
  if (relevant.length === 0) return false;

  // 允许通过一条或多条连续合并记录到达 newSha
  const visited = new Set();
  const queue = [oldSha || null];
  while (queue.length > 0) {
    const cur = queue.shift();
    if (visited.has(cur)) continue;
    visited.add(cur);
    for (const entry of relevant) {
      if ((entry.oldSha || null) === cur) {
        if (entry.newSha === newSha) return true;
        if (!visited.has(entry.newSha)) queue.push(entry.newSha);
      }
    }
  }
  return false;
}

export function evaluateMainRepo({
  beforeRefs = {},
  afterRefs = {},
  beforeStatus = {},
  afterStatus = {},
  mergeLog = [],
  knownTaskIds = new Set(),
}) {
  const unauthorizedRefs = [];
  const allRefs = new Set([...Object.keys(beforeRefs), ...Object.keys(afterRefs)]);

  for (const ref of [...allRefs].sort()) {
    const oldSha = beforeRefs[ref] ?? null;
    const newSha = afterRefs[ref] ?? null;
    if (oldSha === newSha) continue;

    // 并发 amr run / merge / discard 合法管理的 refs/heads/amr/<taskId>
    if (ref.startsWith('refs/heads/amr/')) {
      const tid = ref.slice('refs/heads/amr/'.length);
      if (knownTaskIds && knownTaskIds.has(tid)) continue;
    }

    if (isExplainedByMergeLog(ref, oldSha, newSha, mergeLog)) {
      continue;
    }

    unauthorizedRefs.push(
      `${ref}: ${oldSha ? oldSha.slice(0, 7) : '(none)'} -> ${newSha ? newSha.slice(0, 7) : '(deleted)'}`
    );
  }

  const workspaceWarnings = [];
  const allPaths = new Set([...Object.keys(beforeStatus), ...Object.keys(afterStatus)]);
  for (const p of [...allPaths].sort()) {
    const b = beforeStatus[p];
    const a = afterStatus[p];
    if (b === a) continue;
    if (b === undefined) workspaceWarnings.push(`added: ${p}`);
    else if (a === undefined) workspaceWarnings.push(`deleted: ${p}`);
    else workspaceWarnings.push(`modified: ${p}`);
  }

  return {
    pass: unauthorizedRefs.length === 0,
    unauthorizedRefs,
    workspaceWarnings,
  };
}

export function extractTailLines(text, maxLines = MAX_TEST_TAIL_LINES) {
  const cleaned = String(text ?? '').replace(/\r\n/g, '\n').trimEnd();
  if (!cleaned) return '';
  const lines = cleaned.split('\n');
  return lines.slice(-maxLines).join('\n');
}

export function evaluateGuardrails({
  changedFiles = [],
  allowedPaths = [],
  ignoredArtifacts = [],
  mainRepo = { pass: true, unauthorizedRefs: [], workspaceWarnings: [] },
  executorExitCode = 0,
  timedOut = false,
  durationSec = 0,
  timeoutSec = 1800,
  maxTimeoutSec = null,
  extensionsCount = 0,
  completedGracefullyAfterTurn = false,
  testSpec = { command: null, exemptReason: null },
  testResult = null,
  expectedModel = null,
  actualModel = null,
  quota = null,
}) {
  const scope = checkScope(changedFiles, allowedPaths, ignoredArtifacts);
  const quotaExhausted = Boolean(quota?.isQuotaExhausted);

  const timeoutTags = [];
  if (extensionsCount > 0) timeoutTags.push(`extended x${extensionsCount}`);
  if (maxTimeoutSec === 0) timeoutTags.push('no hard cap');
  if (completedGracefullyAfterTurn) timeoutTags.push('auto-closed after turn.completed');
  const timeoutTagStr = timeoutTags.length > 0 ? ` (${timeoutTags.join(', ')})` : '';
  const hardCapDisplay =
    maxTimeoutSec && maxTimeoutSec > timeoutSec ? `${maxTimeoutSec}s` : `${timeoutSec}s`;

  const checks = {
    scope: scope.pass
      ? { status: 'PASS', detail: `${scope.inScope.length} in-scope` }
      : { status: 'FAIL', detail: `${scope.outOfScope.length} out-of-scope` },
    mainRepo: !mainRepo.pass
      ? { status: 'FAIL', detail: `${mainRepo.unauthorizedRefs.length} unauthorized ref change(s)` }
      : mainRepo.workspaceWarnings.length > 0
        ? { status: 'WARN', detail: `${mainRepo.workspaceWarnings.length} workspace file change(s)` }
        : { status: 'PASS', detail: 'clean' },
    timeout: timedOut
      ? { status: 'FAIL', detail: `timed out at ${hardCapDisplay}${timeoutTagStr}` }
      : { status: 'PASS', detail: `${durationSec}s / ${timeoutSec}s${timeoutTagStr}` },
    executor: quotaExhausted
      ? { status: 'QUOTA', detail: `quota exhausted (exit=${executorExitCode})` }
      : executorExitCode === 0
        ? {
            status: 'PASS',
            detail: completedGracefullyAfterTurn ? 'exit=0 (recovered after turn.completed)' : 'exit=0',
          }
        : { status: 'FAIL', detail: `exit=${executorExitCode}` },
    test: null,
  };

  let modelRouteFailed = false;
  if (expectedModel || (actualModel && actualModel.providerId && actualModel.modelId)) {
    const expStr = expectedModel ? `${expectedModel.providerId}/${expectedModel.modelId}` : null;
    const actStr =
      actualModel && actualModel.providerId && actualModel.modelId
        ? `${actualModel.providerId}/${actualModel.modelId}`
        : null;

    if (expStr && actStr) {
      if (expStr === actStr) {
        checks.modelRoute = { status: 'PASS', detail: actStr };
      } else {
        checks.modelRoute = { status: 'FAIL', detail: `expected ${expStr}, actual ${actStr}` };
        modelRouteFailed = true;
      }
    } else if (expStr && !actStr) {
      checks.modelRoute = quotaExhausted
        ? { status: 'SKIPPED', detail: `expected ${expStr}` }
        : { status: 'WARN', detail: `expected ${expStr}, actual unknown` };
    } else if (actStr) {
      checks.modelRoute = { status: 'PASS', detail: actStr };
    }
  }

  const processAbnormal = timedOut || executorExitCode !== 0;
  const hasInScopeChanges = scope.inScope.length > 0;

  let testFailureTail = '';
  let testVerified = false;
  let testFailed = false;

  if (!testSpec?.command) {
    checks.test = testSpec?.exemptReason
      ? { status: 'EXEMPT', detail: testSpec.exemptReason }
      : { status: 'SKIPPED', detail: 'no test configured' };
  } else if (quotaExhausted) {
    checks.test = { status: 'SKIPPED', detail: 'paused due to quota exhaustion' };
  } else if (!testResult) {
    checks.test = {
      status: 'SKIPPED',
      detail:
        processAbnormal && !hasInScopeChanges
          ? 'not executed (no in-scope changes after abnormal exit)'
          : 'not executed (executor failed or timed out)',
    };
    testFailed = true;
  } else if (testResult.timedOut) {
    checks.test = { status: 'FAIL', detail: `test timed out (${timeoutSec}s)` };
    testFailureTail = extractTailLines(testResult.output, MAX_TEST_TAIL_LINES);
    testFailed = true;
  } else if (testResult.exitCode !== 0) {
    checks.test = { status: 'FAIL', detail: `exit=${testResult.exitCode}` };
    testFailureTail = extractTailLines(testResult.output, MAX_TEST_TAIL_LINES);
    testFailed = true;
  } else {
    checks.test = { status: 'PASS', detail: `exit=0 (${testResult.durationSec ?? 0}s)` };
    testVerified = true;
  }

  let status;
  if (quotaExhausted && scope.pass && mainRepo.pass && !modelRouteFailed) {
    status = 'PAUSED_QUOTA';
  } else {
    const hardFail = !scope.pass || !mainRepo.pass || testFailed || modelRouteFailed;
    if (hardFail) {
      status = 'FAIL';
    } else if (processAbnormal) {
      status = hasInScopeChanges && testVerified ? 'PASS_RECOVERED' : 'FAIL';
    } else if (!testVerified) {
      status = 'UNVERIFIED';
    } else {
      status = 'PASS';
    }
  }

  return {
    status,
    checks,
    inScope: scope.inScope,
    outOfScope: scope.outOfScope,
    ignoredFiles: scope.ignored,
    unauthorizedRefs: mainRepo.unauthorizedRefs || [],
    workspaceWarnings: mainRepo.workspaceWarnings || [],
    testFailureTail,
  };
}
