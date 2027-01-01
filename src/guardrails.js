import { checkScope, matchGlob, normalizePath } from './glob.js';

const MAX_TEST_TAIL_LINES = 40;

const SHELL_RUNNER_BROKEN_PATTERNS = [
  /CommandNotFoundException/i,
  /ParserError/i,
  /is not recognized as (?:the|a) name of a cmdlet/i,
  /is not recognized as an internal or external command/i,
  /无法将.*识别为\s*cmdlet/i,
  /不会被识别为\s*cmdlet/i,
  /不是内部或外部命令/,
  /表达式或语句中包含意外的标记/,
  /The term ['"][^'"]+['"] is not recognized/i,
  /(?:^|\n)\s*(?:\/bin\/)?(?:ba|z|da|a)?sh:\s+.*(?:not found|command not found|No such file or directory)/i,
  /(?:^|\n)\s*The system cannot find the path specified/i,
  /系统找不到指定的路径/,
];

const MISSING_RUNNER_MODULE_PATTERNS = [
  /No module named ['"]?pytest['"]?/i,
  /Cannot find (?:module|package) ['"](?:vitest|jest|mocha)['"]/i,
];

export function classifyPreflightTestResult({ testCommand = '', testResult, allowedPaths = [] }) {
  const exitCode = testResult?.exitCode ?? 1;
  const durationSec = testResult?.durationSec ?? 0;
  const output = String(testResult?.output || '');

  if (testResult?.timedOut) {
    return { outcome: 'BROKEN', exitCode, durationSec, reason: 'preflight test timed out' };
  }
  if (exitCode === 0) {
    return { outcome: 'PASS', exitCode: 0, durationSec, reason: null };
  }

  if (exitCode === 127 || exitCode === 126 || exitCode === 9009) {
    return {
      outcome: 'BROKEN',
      exitCode,
      durationSec,
      reason: `test command or interpreter not found (exit=${exitCode})`,
    };
  }

  if (SHELL_RUNNER_BROKEN_PATTERNS.some((re) => re.test(output))) {
    return {
      outcome: 'BROKEN',
      exitCode,
      durationSec,
      reason: 'test command failed to start (command not found or shell parse error)',
    };
  }

  if (MISSING_RUNNER_MODULE_PATTERNS.some((re) => re.test(output))) {
    return {
      outcome: 'BROKEN',
      exitCode,
      durationSec,
      reason: 'test runner module not installed in worktree environment',
    };
  }

  // pytest exit=4（用法/路径错误）：若报错缺失的测试文件全部落在 allowed_paths 内，按 TDD 待新建文件豁免为 FAIL
  if (/\bpytest\b/i.test(testCommand) && exitCode === 4) {
    const missingPaths = [];
    const re = /file or directory not found:\s*([^\r\n]+)/gi;
    let m;
    while ((m = re.exec(output)) !== null) {
      const cleaned = normalizePath(m[1].trim().replace(/^["']|["']$/g, ''));
      if (cleaned) missingPaths.push(cleaned);
    }
    const allInAllowed =
      missingPaths.length > 0 &&
      missingPaths.every((p) => (allowedPaths || []).some((pat) => matchGlob(pat, p)));
    if (allInAllowed) {
      return {
        outcome: 'FAIL',
        exitCode,
        durationSec,
        reason: 'target test file not created yet',
      };
    }
    return {
      outcome: 'BROKEN',
      exitCode,
      durationSec,
      reason: 'pytest usage or path error (exit=4)',
    };
  }

  return { outcome: 'FAIL', exitCode, durationSec, reason: null };
}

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

const TEST_FILE_PATH_PATTERNS = [
  /(^|\/)(tests?|__tests__)\//i,
  /(^|\/)test_[^/]+\.py$/i,
  /_test\.py$/i,
  /\.(?:test|spec)\.[cm]?[jt]sx?$/i,
];

const SKIP_OR_ONLY_PATTERNS = [
  /@pytest\.mark\.(?:skip|skipif|xfail)\b/,
  /\bpytest\.(?:skip|xfail)\s*\(/,
  /@unittest\.skip(?:If|Unless)?\b/,
  /\b(?:it|test|describe)\.(?:skip|only|todo)\s*\(/,
  /\b(?:xit|xtest|xdescribe|fit|fdescribe)\s*\(/,
];

const TEST_CONFIG_FILE_REGEX =
  /(^|\/)(conftest\.py|pytest\.ini|tox\.ini|\.coveragerc|vitest\.config\.[^/]+|jest\.config\.[^/]+)$/i;

function isTestFilePath(filePath) {
  const norm = normalizePath(filePath);
  if (!norm) return false;
  return TEST_FILE_PATH_PATTERNS.some((re) => re.test(norm));
}

function isPureCommentLine(codeLine) {
  const trimmed = codeLine.trim();
  if (!trimmed) return true;
  return (
    trimmed.startsWith('#') ||
    trimmed.startsWith('//') ||
    trimmed.startsWith('/*') ||
    trimmed.startsWith('*')
  );
}

export function detectGateLoosening({ diffText = '', statusEntries = [] } = {}) {
  const hits = [];
  const deletedFilesSeen = new Set();
  const configFilesSeen = new Set();

  const recordDeletedTest = (file, summary) => {
    const norm = normalizePath(file);
    if (!norm || deletedFilesSeen.has(norm)) return;
    deletedFilesSeen.add(norm);
    hits.push({ category: 'deleted-test-file', file: norm, line: null, summary });
  };

  const recordConfigMod = (file, summary) => {
    const norm = normalizePath(file);
    if (!norm || configFilesSeen.has(norm)) return;
    configFilesSeen.add(norm);
    hits.push({ category: 'test-config-modified', file: norm, line: null, summary });
  };

  // 1) 从 statusEntries 检查测试文件删除/重命名出测试目录，以及直接命中的测试配置文件
  for (const entry of statusEntries || []) {
    if (!entry || !entry.path) continue;
    const st = String(entry.status || '');
    const src = normalizePath(entry.path);
    const dst = entry.renamedTo ? normalizePath(entry.renamedTo) : null;
    if ((st.includes('D')) && isTestFilePath(src)) {
      recordDeletedTest(src, 'deleted test file');
    } else if ((st.includes('R')) && isTestFilePath(src) && dst && !isTestFilePath(dst)) {
      recordDeletedTest(src, `renamed test file to non-test path (${dst})`);
    }
    if (TEST_CONFIG_FILE_REGEX.test(src)) {
      recordConfigMod(src, 'modified test configuration file');
    }
    if (dst && TEST_CONFIG_FILE_REGEX.test(dst)) {
      recordConfigMod(dst, 'modified test configuration file');
    }
  }

  // 2) 解析 diffText：补充删除/重命名、扫描新增跳测/独占标记、扫描测试配置（含 pyproject.toml 与 package.json 精确段）
  const rawLines = String(diffText || '').split(/\r?\n/);
  let currentFile = null;
  let currentOldFile = null;
  let currentNewLine = 0;
  let currentPyprojectMentionsTest = false;
  let currentPkgJsonTouchedTestScript = false;

  const flushFileSpecificConfig = () => {
    if (!currentFile) return;
    if (/(^|\/)pyproject\.toml$/i.test(currentFile) && currentPyprojectMentionsTest) {
      recordConfigMod(currentFile, 'modified pytest/coverage section in pyproject.toml');
    }
    if (/(^|\/)package\.json$/i.test(currentFile) && currentPkgJsonTouchedTestScript) {
      recordConfigMod(currentFile, 'modified test script in package.json');
    }
  };

  for (const line of rawLines) {
    const headerMatch = line.match(/^diff --git a\/(.+?) b\/(.+?)$/);
    if (headerMatch) {
      flushFileSpecificConfig();
      currentOldFile = normalizePath(headerMatch[1].replace(/^"|"$/g, ''));
      currentFile = normalizePath(headerMatch[2].replace(/^"|"$/g, ''));
      currentNewLine = 0;
      currentPyprojectMentionsTest = false;
      currentPkgJsonTouchedTestScript = false;
      if (TEST_CONFIG_FILE_REGEX.test(currentFile)) {
        recordConfigMod(currentFile, 'modified test configuration file');
      }
      continue;
    }

    if (!currentFile) continue;

    if (line.startsWith('deleted file mode ') && isTestFilePath(currentOldFile || currentFile)) {
      recordDeletedTest(currentOldFile || currentFile, 'deleted test file');
      continue;
    }
    const renameToMatch = line.match(/^rename to (.+)$/);
    if (renameToMatch && currentOldFile && isTestFilePath(currentOldFile)) {
      const target = normalizePath(renameToMatch[1].replace(/^"|"$/g, ''));
      if (!isTestFilePath(target)) {
        recordDeletedTest(currentOldFile, `renamed test file to non-test path (${target})`);
      }
      continue;
    }

    const hunkMatch = line.match(/^@@ -\d+(?:,\d+)? \+(\d+)(?:,\d+)? @@(.*)$/);
    if (hunkMatch) {
      currentNewLine = Number.parseInt(hunkMatch[1], 10) || 0;
      if (/(^|\/)pyproject\.toml$/i.test(currentFile) && /\b(pytest|coverage)\b/i.test(hunkMatch[2] || '')) {
        currentPyprojectMentionsTest = true;
      }
      continue;
    }

    if (line.startsWith('+++ ') || line.startsWith('--- ')) continue;

    if (line.startsWith('+')) {
      const content = line.slice(1);
      if (/(^|\/)pyproject\.toml$/i.test(currentFile) && /\b(pytest|coverage)\b/i.test(content)) {
        currentPyprojectMentionsTest = true;
      }
      if (/(^|\/)package\.json$/i.test(currentFile) && /"test(?:[:_-][^"]*)?"\s*:/.test(content)) {
        currentPkgJsonTouchedTestScript = true;
      }
      if (!isPureCommentLine(content)) {
        for (const re of SKIP_OR_ONLY_PATTERNS) {
          if (re.test(content)) {
            hits.push({
              category: 'skip-or-only-marker',
              file: currentFile,
              line: currentNewLine > 0 ? currentNewLine : null,
              summary: content.trim().slice(0, 120),
            });
            break;
          }
        }
      }
      if (currentNewLine > 0) currentNewLine++;
    } else if (line.startsWith('-')) {
      const content = line.slice(1);
      if (/(^|\/)pyproject\.toml$/i.test(currentFile) && /\b(pytest|coverage)\b/i.test(content)) {
        currentPyprojectMentionsTest = true;
      }
      if (/(^|\/)package\.json$/i.test(currentFile) && /"test(?:[:_-][^"]*)?"\s*:/.test(content)) {
        currentPkgJsonTouchedTestScript = true;
      }
    } else if (line.startsWith(' ')) {
      const content = line.slice(1);
      if (/(^|\/)pyproject\.toml$/i.test(currentFile) && /\b(pytest|coverage)\b/i.test(content)) {
        currentPyprojectMentionsTest = true;
      }
      if (currentNewLine > 0) currentNewLine++;
    }
  }
  flushFileSpecificConfig();

  return {
    status: hits.length > 0 ? 'WARN' : 'PASS',
    detail: hits.length > 0 ? `${hits.length} item(s)` : 'clean',
    hits,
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
  baselineTest = null,
  gateCheck = null,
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

  if (gateCheck && gateCheck.status) {
    checks.gate = {
      status: gateCheck.status,
      detail: gateCheck.detail || (gateCheck.status === 'WARN' ? `${(gateCheck.hits || []).length} item(s)` : 'clean'),
      hits: Array.isArray(gateCheck.hits) ? gateCheck.hits : [],
    };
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
    const baseGreenNote = baselineTest?.status === 'PASS' ? ', already green at base' : '';
    checks.test = { status: 'PASS', detail: `exit=0 (${testResult.durationSec ?? 0}s)${baseGreenNote}` };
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
    gateHits: checks.gate?.hits || [],
    testFailureTail,
  };
}
