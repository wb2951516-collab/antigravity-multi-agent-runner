import { matchGlob, normalizePath } from './glob.js';
import { formatTokensCompact } from './zcode_observer.js';

export const DEFAULT_DIFF_MAX_BYTES = 8192;

export function renderReportMarkdown({
  taskId,
  executor,
  attempt,
  status,
  checks,
  baselineTest = null,
  outOfScope = [],
  unauthorizedRefs = [],
  workspaceWarnings = [],
  diffStat = '',
  testFailureTail = '',
  finalReply = '',
  session = { id: null, resumed: false, reason: '' },
  modelInfo = null,
  quota = null,
  telemetry = null,
}) {
  const lines = [];
  lines.push(`# amr report: ${taskId}`);
  lines.push(`STATUS: ${status} (attempt ${attempt}) | executor: ${executor}`);
  if (status === 'PASS_RECOVERED') {
    lines.push(
      'RECOVERY NOTICE: 进程曾超时或异常退出，但 allowed_paths 内改动已通过校验与测试。代码可能未写完或仅通过弱测试，合并前请重点审核完整 diff。'
    );
  }

  const checkParts = [
    `scope=${checks.scope.status} (${checks.scope.detail})`,
    `main-repo=${checks.mainRepo.status} (${checks.mainRepo.detail})`,
    `test=${checks.test.status} (${checks.test.detail})`,
    `timeout=${checks.timeout.status} (${checks.timeout.detail})`,
    `executor=${checks.executor.status} (${checks.executor.detail})`,
  ];
  if (checks.modelRoute) {
    checkParts.push(`model-route=${checks.modelRoute.status} (${checks.modelRoute.detail})`);
  }
  if (checks.gate) {
    checkParts.push(`gate=${checks.gate.status} (${checks.gate.detail})`);
  }
  lines.push(`CHECKS: ${checkParts.join(' | ')}`);

  if (baselineTest && baselineTest.status) {
    if (baselineTest.status === 'PASS') {
      lines.push(`BASELINE: PASS (exit=${baselineTest.exitCode ?? 0}, ${baselineTest.durationSec ?? 0}s)`);
    } else if (baselineTest.status === 'FAIL') {
      const reasonSuffix = baselineTest.reason ? `, ${baselineTest.reason}` : '';
      lines.push(
        `BASELINE: FAIL (exit=${baselineTest.exitCode ?? '?'}, ${baselineTest.durationSec ?? 0}s${reasonSuffix})`
      );
    } else {
      lines.push(`BASELINE: SKIPPED (${baselineTest.reason || 'skipped'})`);
    }
  }

  if (modelInfo && (modelInfo.actual?.modelId || modelInfo.expected?.modelId)) {
    const act =
      modelInfo.actual?.providerId && modelInfo.actual?.modelId
        ? `${modelInfo.actual.providerId}/${modelInfo.actual.modelId}`
        : '(unknown)';
    const exp =
      modelInfo.expected?.providerId && modelInfo.expected?.modelId
        ? `${modelInfo.expected.providerId}/${modelInfo.expected.modelId}`
        : null;
    lines.push(exp ? `MODEL: ${act} (expected: ${exp})` : `MODEL: ${act}`);
  }

  if (quota?.isQuotaExhausted) {
    lines.push(`QUOTA EXHAUSTED: ${quota.reason || 'rate limit / quota exhausted'}`);
    if (quota.resetHint) {
      lines.push(`  reset_hint: ${quota.resetHint}`);
    }
    lines.push('  note: 本次暂停不计入 max_retries；worktree 中已完成的改动已完整保留。');
    if (quota.fallbackExecutor) {
      lines.push(
        `  fallback: 已配置备用档位 "${quota.fallbackExecutor}"，可执行 amr retry ${taskId} --feedback <file> --executor ${quota.fallbackExecutor}`
      );
    } else {
      lines.push(
        `  next: 请向用户确认：切备用池 (amr retry ${taskId} --feedback <file> --executor <name>)、等待额度重置后续跑，或在桌面端接力。`
      );
    }
  }

  if (outOfScope.length > 0) {
    lines.push('OUT-OF-SCOPE:');
    for (const f of outOfScope) {
      lines.push(`  - ${f}`);
    }
  }

  if (unauthorizedRefs.length > 0) {
    lines.push('MAIN-REPO REF VIOLATIONS:');
    for (const r of unauthorizedRefs) {
      lines.push(`  - ${r}`);
    }
  }

  if (workspaceWarnings.length > 0) {
    lines.push('MAIN-REPO WORKSPACE WARN:');
    for (const w of workspaceWarnings) {
      lines.push(`  - ${w}`);
    }
  }

  if (checks.gate?.status === 'WARN' && Array.isArray(checks.gate.hits) && checks.gate.hits.length > 0) {
    lines.push('GATE LOOSENED WARN (requires --ack-gate "<reason>" after full diff review):');
    for (const h of checks.gate.hits) {
      const loc = h.line ? `${h.file}:${h.line}` : h.file;
      lines.push(`  - [${h.category}] ${loc}: ${h.summary}`);
    }
  }

  lines.push('CHANGED:');
  if (diffStat && diffStat.trim()) {
    for (const l of diffStat.trimEnd().split(/\r?\n/)) {
      lines.push(`  ${l}`);
    }
  } else {
    lines.push('  (no changes)');
  }

  if (checks.test.status === 'FAIL' && testFailureTail) {
    lines.push('TEST FAILURE TAIL (last 40 lines):');
    lines.push('```text');
    lines.push(testFailureTail);
    lines.push('```');
  }

  if (telemetry) {
    const toolsText =
      telemetry.avgToolsPerCall && telemetry.avgToolsPerCall > 0
        ? `tools=${telemetry.toolCallCount ?? 0} (${Number(telemetry.avgToolsPerCall).toFixed(2)}/call)`
        : `tools=${telemetry.toolCallCount ?? 0}`;
    const tParts = [
      `phase=${telemetry.phase || 'unknown'}`,
      `iter=${telemetry.iteration ?? 0}`,
      `calls=${telemetry.modelCallsCompleted ?? 0}`,
      `max_call=${telemetry.maxModelCallSec ?? 0}s`,
      toolsText,
    ];
    if (telemetry.totalTokens > 0) {
      if (
        telemetry.totalInputTokens > 0 &&
        telemetry.cacheHitPct !== null &&
        telemetry.cacheHitPct !== undefined
      ) {
        tParts.push(
          `tokens=${formatTokensCompact(telemetry.totalTokens)} (${telemetry.cacheHitPct}% cache, ${formatTokensCompact(telemetry.totalUncachedInputTokens)} new + ${formatTokensCompact(telemetry.totalOutputTokens)} out)`
        );
      } else {
        tParts.push(`tokens=${formatTokensCompact(telemetry.totalTokens)}`);
      }
    }
    if (telemetry.totalReasoningChars > 0) {
      tParts.push(`reasoning=${telemetry.totalReasoningChars} chars`);
    }
    if (telemetry.mcpServerCount !== null && telemetry.mcpServerCount !== undefined) {
      tParts.push(`mcp=${telemetry.mcpServerCount}/${telemetry.mcpToolCount ?? '?'}`);
    }
    if (telemetry.extensionsCount > 0) {
      tParts.push(`extensions=${telemetry.extensionsCount}`);
    }
    if (telemetry.completedGracefullyAfterTurn) {
      tParts.push('auto_closed=turn.completed');
    } else if (telemetry.turnCompleted) {
      tParts.push('turn.completed=yes');
    }
    if (telemetry.usedBackgroundBash) {
      tParts.push('bg_bash=yes');
    }
    if (telemetry.activeToolName) {
      tParts.push(`stuck_tool=${telemetry.activeToolName}`);
    }
    if (telemetry.observerBlind) {
      tParts.unshift('OBSERVER_BLIND');
    }
    lines.push('EXECUTION TIMELINE:');
    lines.push(`  ${tParts.join(' | ')}`);
    if (telemetry.observerBlind) {
      lines.push(
        `OBSERVER_BLIND: ${telemetry.observerBlindReason || '未匹配到 ZCode 日志事件'}（已退回只等不杀，建议运行 amr doctor 核验 ZCode 版本与日志兼容性）`
      );
    }
  }

  lines.push('EXECUTOR FINAL REPLY (tail <= 600 chars):');
  lines.push(finalReply ? finalReply : '(empty)');

  const sidText = session?.id || '(none)';
  const resumedText = session?.resumed ? 'yes' : 'no';
  const reasonText = session?.reason ? `, reason: ${session.reason}` : '';
  lines.push(`SESSION: ${sidText} (resumed: ${resumedText}${reasonText})`);

  return `${lines.join('\n')}\n`;
}

function splitDiffByFile(rawDiff) {
  if (!rawDiff || !rawDiff.trim()) return [];
  const sections = [];
  const lines = rawDiff.split(/(?<=\n)/);
  let current = null;

  for (const line of lines) {
    const headerMatch = line.match(/^diff --git a\/(.+?) b\/(.+?)\r?\n?$/);
    if (headerMatch) {
      if (current) sections.push(current);
      const rawFile = headerMatch[2].replace(/^"|"$/g, '');
      current = { file: normalizePath(rawFile), content: line };
    } else if (current) {
      current.content += line;
    }
  }
  if (current) sections.push(current);
  return sections;
}

function sliceUtf8Safe(buf, maxBytes) {
  if (buf.length <= maxBytes) return buf;
  let end = maxBytes;
  // 若切在 UTF-8 多字节序列中间（continuation byte 10xxxxxx），向前退到字符边界
  while (end > 0 && (buf[end] & 0xc0) === 0x80) {
    end--;
  }
  return buf.subarray(0, end);
}

export function filterAndTruncateDiff(
  rawDiff,
  { excludePatterns = [], requestedPaths = [], maxBytes = DEFAULT_DIFF_MAX_BYTES } = {}
) {
  const sections = splitDiffByFile(rawDiff);
  const excludedFiles = [];
  const kept = [];

  for (const sec of sections) {
    const explicitlyRequested =
      requestedPaths.length > 0 &&
      requestedPaths.some((req) => {
        const normReq = normalizePath(req);
        return sec.file === normReq || matchGlob(normReq, sec.file);
      });

    if (!explicitlyRequested && excludePatterns.some((pat) => matchGlob(pat, sec.file))) {
      excludedFiles.push(sec.file);
      continue;
    }
    kept.push(sec);
  }

  const joined = kept.map((s) => s.content).join('');
  const buf = Buffer.from(joined, 'utf8');
  const totalBytes = buf.length;

  let truncated = false;
  let remainingBytes = 0;
  let text = joined;

  if (totalBytes > maxBytes) {
    const sliced = sliceUtf8Safe(buf, maxBytes);
    text = sliced.toString('utf8');
    truncated = true;
    remainingBytes = totalBytes - sliced.length;
  }

  const footer = [];
  if (excludedFiles.length > 0) {
    footer.push(`[amr] 默认排除 ${excludedFiles.length} 个文件: ${excludedFiles.join(', ')}`);
  }
  if (truncated) {
    footer.push(
      `[amr] diff 已截断（已显示 ${totalBytes - remainingBytes}B / 共 ${totalBytes}B，剩余 ${remainingBytes} 字节未显示；请使用 amr report <id> --diff <path> 按文件查看）`
    );
  }

  const output =
    footer.length > 0
      ? `${text}${text.endsWith('\n') || !text ? '' : '\n'}${footer.join('\n')}\n`
      : text;

  return {
    text,
    output,
    totalBytes,
    truncated,
    remainingBytes,
    excludedFiles,
    includedFiles: kept.map((s) => s.file),
  };
}
