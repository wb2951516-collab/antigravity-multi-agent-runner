import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

export function normalizeComparePath(p) {
  if (!p) return '';
  let normalized = String(p).trim().replace(/\\/g, '/').replace(/\/+$/, '');
  if (process.platform === 'win32' || /^[A-Za-z]:\//.test(normalized)) {
    normalized = normalized.toLowerCase();
  }
  return normalized;
}

export function formatDurationCompact(sec) {
  const s = Math.max(0, Math.round(Number(sec) || 0));
  if (s < 60) return `${s}s`;
  const m = Math.floor(s / 60);
  const rem = s % 60;
  if (m < 60) return rem > 0 ? `${m}m${String(rem).padStart(2, '0')}s` : `${m}m`;
  const h = Math.floor(m / 60);
  const remM = m % 60;
  return `${h}h${String(remM).padStart(2, '0')}m`;
}

export function formatTokensCompact(tokens) {
  const n = Number(tokens) || 0;
  if (n <= 0) return '0';
  if (n >= 1_000_000) return `${(n / 1_000_000).toFixed(2)}M`;
  if (n >= 1_000) return `${Math.round(n / 1_000)}k`;
  return String(n);
}

export function formatProgressBrief(progress) {
  if (!progress) return '-';
  const parts = [];
  if (progress.observerBlind) {
    parts.push('OBSERVER_BLIND');
  } else if (progress.phase) {
    let phaseLabel = progress.phase;
    if (progress.phase === 'thinking' && progress.currentCallElapsedSec > 0) {
      phaseLabel = `thinking ${formatDurationCompact(progress.currentCallElapsedSec)}`;
    } else if (progress.phase === 'tool_running' && progress.activeToolName) {
      const toolSec = progress.activeToolElapsedSec > 0 ? ` ${formatDurationCompact(progress.activeToolElapsedSec)}` : '';
      phaseLabel = `tool:${progress.activeToolName}${toolSec}`;
    } else if (progress.phase === 'generating') {
      phaseLabel = 'generating';
    }
    if (Number.isInteger(progress.iteration) && progress.iteration >= 0) {
      parts.push(`iter ${progress.iteration}`);
    }
    parts.push(phaseLabel);
  }
  if (typeof progress.changedFilesCount === 'number') {
    parts.push(`${progress.changedFilesCount} files`);
  }
  if (progress.totalTokens > 0) {
    parts.push(`${formatTokensCompact(progress.totalTokens)} tok`);
  }
  if (progress.elapsedSec > 0) {
    parts.push(`elapsed ${formatDurationCompact(progress.elapsedSec)}`);
  }
  return parts.join(' · ') || '-';
}

function getCandidateLogFilesForTime(logDir, nowMs) {
  if (!logDir || !fs.existsSync(logDir)) return [];
  const dNow = new Date(nowMs);
  const dPrev = new Date(nowMs - 24 * 60 * 60 * 1000);
  const dNext = new Date(nowMs + 24 * 60 * 60 * 1000);
  const dates = new Set();
  for (const d of [dPrev, dNow, dNext]) {
    dates.add(d.toISOString().slice(0, 10));
    dates.add(
      `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`
    );
  }
  const files = [];
  for (const dateStr of dates) {
    const f = path.join(logDir, `zcode-${dateStr}.jsonl`);
    if (fs.existsSync(f)) files.push(f);
  }
  return files;
}

export class ZCodeObserver {
  constructor({
    worktreePath,
    logDir = path.join(os.homedir(), '.zcode', 'cli', 'log'),
    progressPath = null,
    timelinePath = null,
    sessionIdHint = null,
    startMs = Date.now(),
    bindTimeoutMs = 60_000,
    getChangedFilesCount = null,
    onEventLine = null,
  }) {
    this.worktreePath = worktreePath;
    this.normWorktreePath = normalizeComparePath(worktreePath);
    this.logDir = logDir;
    this.progressPath = progressPath;
    this.timelinePath = timelinePath;
    this.startMs = startMs;
    this.bindTimeoutMs = Number.isFinite(bindTimeoutMs) && bindTimeoutMs > 0 ? bindTimeoutMs : 60_000;
    this.getChangedFilesCount = getChangedFilesCount;
    this.onEventLine = onEventLine;

    this.fileOffsets = new Map();
    this.fileRemainders = new Map();
    this._observedUnmatchedLines = 0;

    // 初始化当前已存在日志文件的读取位置到文件末尾（避免全量扫历史日志）
    for (const f of getCandidateLogFilesForTime(this.logDir, this.startMs)) {
      try {
        const size = fs.statSync(f).size;
        this.fileOffsets.set(f, size);
      } catch {}
    }

    this.state = {
      sessionId: sessionIdHint || null,
      traceId: null,
      providerId: null,
      modelId: null,
      phase: 'starting',
      matchedEventCount: 0,
      observerBlind: false,
      observerBlindReason: null,
      iteration: 0,
      modelCallsStarted: 0,
      modelCallsCompleted: 0,
      maxModelCallSec: 0,
      toolCallCount: 0,
      activeToolName: null,
      activeToolStartedAtMs: null,
      currentRequestStartMs: null,
      firstContentAtMs: null,
      totalTokens: 0,
      lastInputTokens: 0,
      totalInputTokens: 0,
      totalCacheReadTokens: 0,
      totalCacheWriteTokens: 0,
      totalUncachedInputTokens: 0,
      peakInputTokens: 0,
      totalOutputTokens: 0,
      diagnosticsOutputTokens: 0,
      toolCallSteps: 0,
      totalModelEmittedTools: 0,
      totalReasoningChars: 0,
      mcpServerCount: null,
      mcpToolCount: null,
      usedBackgroundBash: false,
      turnCompleted: false,
      turnCompletedAtMs: null,
      lastEventAtMs: this.startMs,
      lastEventName: 'started',
      changedFilesCount: 0,
      lastFilesCheckMs: 0,
      extensionsCount: 0,
      errorMessages: [],
      timelineTail: [],
    };

    if (this.timelinePath) {
      fs.mkdirSync(path.dirname(this.timelinePath), { recursive: true });
      fs.writeFileSync(this.timelinePath, '', 'utf8');
    }
    this._writeProgress(this.startMs);
  }

  _emitLine(text, nowMs = Date.now()) {
    const elapsed = formatDurationCompact((nowMs - this.startMs) / 1000);
    const line = `[amr][+${elapsed}] ${text}`;
    this.state.timelineTail.push(line);
    if (this.state.timelineTail.length > 30) {
      this.state.timelineTail.shift();
    }
    if (this.timelinePath) {
      try {
        fs.appendFileSync(this.timelinePath, `${line}\n`, 'utf8');
      } catch {}
    }
    if (this.onEventLine) {
      try {
        this.onEventLine(line, this.getSummary(nowMs));
      } catch {}
    }
  }

  recordNote(text, nowMs = Date.now()) {
    this._emitLine(text, nowMs);
    this._writeProgress(nowMs);
  }

  recordExtension(reason, nowMs = Date.now()) {
    this.state.extensionsCount += 1;
    this._emitLine(`软超时宽限 #${this.state.extensionsCount}：${reason}`, nowMs);
    this._writeProgress(nowMs);
  }

  poll(nowMs = Date.now()) {
    const files = getCandidateLogFilesForTime(this.logDir, nowMs);
    for (const file of files) {
      this._readFileIncrement(file, nowMs);
    }

    // 观测自检：启动超过 bindTimeoutMs 仍未匹配到本次任务的任何 ZCode 事件 -> OBSERVER_BLIND（退回只等不杀）
    if (
      !this.state.observerBlind &&
      this.state.matchedEventCount === 0 &&
      nowMs - this.startMs >= this.bindTimeoutMs
    ) {
      const waitSec = Math.max(1, Math.round(this.bindTimeoutMs / 1000));
      let reason;
      if (!this.logDir || !fs.existsSync(this.logDir)) {
        reason = `日志目录不存在 (${this.logDir || '(empty)'})，启动 ${waitSec}s 内未匹配到会话`;
      } else if (this._observedUnmatchedLines > 0) {
        reason = `启动 ${waitSec}s 内读到 ${this._observedUnmatchedLines} 条日志但均无法匹配当前任务会话（ZCode 内部日志格式可能已变更）`;
      } else {
        reason = `启动 ${waitSec}s 内未发现当前任务的 ZCode 日志事件`;
      }
      this.state.observerBlind = true;
      this.state.observerBlindReason = reason;
      this.state.phase = 'observer_blind';
      this.state.lastEventName = 'observer_blind';
      this._emitLine(`警告: OBSERVER_BLIND — ${reason}；已退回只等不杀模式`, nowMs);
    }

    if (this.getChangedFilesCount && nowMs - this.state.lastFilesCheckMs >= 10000) {
      this.state.lastFilesCheckMs = nowMs;
      try {
        const cnt = this.getChangedFilesCount();
        if (typeof cnt === 'number' && cnt !== this.state.changedFilesCount) {
          this.state.changedFilesCount = cnt;
          this._emitLine(`工作区变更文件数更新: ${cnt} 个`, nowMs);
        }
      } catch {}
    }

    this._writeProgress(nowMs);
    return this.getSummary(nowMs);
  }

  _readFileIncrement(file, nowMs) {
    let stat;
    try {
      stat = fs.statSync(file);
    } catch {
      return;
    }

    let offset = this.fileOffsets.has(file) ? this.fileOffsets.get(file) : 0;
    if (stat.size < offset) {
      // 文件被轮转或截断
      offset = 0;
      this.fileRemainders.set(file, '');
    }
    if (stat.size === offset) return;

    const toRead = stat.size - offset;
    const buf = Buffer.alloc(toRead);
    let fd;
    try {
      fd = fs.openSync(file, 'r');
      const bytesRead = fs.readSync(fd, buf, 0, toRead, offset);
      this.fileOffsets.set(file, offset + bytesRead);
      const chunkText = (this.fileRemainders.get(file) || '') + buf.subarray(0, bytesRead).toString('utf8');
      const lines = chunkText.split(/\r?\n/);
      const remainder = lines.pop() ?? '';
      this.fileRemainders.set(file, remainder);

      for (const line of lines) {
        if (!line.trim()) continue;
        this._handleLogLine(line, nowMs);
      }
    } catch {
      // 忽略单次读冲突，下次轮询重试
    } finally {
      if (fd !== undefined) {
        try {
          fs.closeSync(fd);
        } catch {}
      }
    }
  }

  _handleLogLine(line, nowMs) {
    let obj;
    try {
      obj = JSON.parse(line);
    } catch {
      return;
    }

    const ev = String(obj.event || '');
    const ctx = obj.context || {};
    const tsMs = obj.timestamp ? Date.parse(obj.timestamp) : nowMs;
    const validTsMs = Number.isFinite(tsMs) ? tsMs : nowMs;

    // 跳过早于本次进程启动的旧日志（预留 5 秒时钟裕量）
    if (validTsMs < this.startMs - 5000) return;

    // 1. 尝试按 workingDirectory 绑定当前 worktree 对应的 sessionId
    if (!this.state.sessionId) {
      if (
        (ev === 'bootstrap.app.startup.runtime_config.completed' ||
          ev === 'bootstrap.app.startup.completed' ||
          ev === 'session.resumed') &&
        ctx.workingDirectory &&
        normalizeComparePath(ctx.workingDirectory) === this.normWorktreePath &&
        obj.sessionId
      ) {
        this.state.sessionId = String(obj.sessionId);
        if (obj.traceId) this.state.traceId = String(obj.traceId);
        this.state.phase = 'starting';
        this.state.lastEventAtMs = validTsMs;
        this.state.lastEventName = ev;
        this._markMatchedEvent(validTsMs);
        this._emitLine(`已绑定 ZCode 会话: ${this.state.sessionId}`, validTsMs);
      } else {
        this._observedUnmatchedLines += 1;
      }
      if (!this.state.sessionId) return;
    }

    // 2. 严格按 sessionId 过滤，彻底隔离并发任务与桌面端
    if (obj.sessionId && String(obj.sessionId) !== this.state.sessionId) {
      this._observedUnmatchedLines += 1;
      return;
    }
    if (!obj.sessionId) {
      if (!this.state.traceId || String(obj.traceId || '') !== this.state.traceId) {
        this._observedUnmatchedLines += 1;
        return;
      }
    }
    if (!ev) {
      this._observedUnmatchedLines += 1;
      return;
    }
    if (!this.state.traceId && obj.traceId) {
      this.state.traceId = String(obj.traceId);
    }

    this._markMatchedEvent(validTsMs);
    this.state.lastEventAtMs = validTsMs;
    this.state.lastEventName = ev;

    if (ctx.providerId && ctx.modelId) {
      this.state.providerId = String(ctx.providerId);
      this.state.modelId = String(ctx.modelId);
    }

    if (ev === 'mcp.startup.completed') {
      this.state.mcpServerCount = ctx.serverCount ?? null;
      this.state.mcpToolCount = ctx.toolCount ?? null;
      const sec = obj.durationMs ? (obj.durationMs / 1000).toFixed(1) : '?';
      this._emitLine(`MCP 加载完成 (${ctx.serverCount ?? '?'} servers / ${ctx.toolCount ?? '?'} tools, ${sec}s)`, validTsMs);
      return;
    }

    if (ev === 'model.request.started') {
      this.state.phase = 'thinking';
      this.state.modelCallsStarted += 1;
      if (Number.isInteger(ctx.iteration)) this.state.iteration = ctx.iteration;
      this.state.currentRequestStartMs = validTsMs;
      this.state.firstContentAtMs = null;
      this.state.activeToolName = null;
      this.state.activeToolStartedAtMs = null;
      this._emitLine(`第 ${this.state.modelCallsStarted} 次模型调用开始 (iter=${this.state.iteration})`, validTsMs);
      return;
    }

    if (ev === 'ttft.model.first_content') {
      this.state.firstContentAtMs = validTsMs;
      if (ctx.outputKind === 'reasoning') {
        this.state.phase = 'thinking';
      } else if (ctx.outputKind === 'text' || ctx.outputKind === 'tool') {
        this.state.phase = 'generating';
      }
      return;
    }

    if (ev === 'ttft.model.first_text') {
      this.state.phase = 'generating';
      const thinkSec = obj.durationMs ? Math.round(obj.durationMs / 1000) : null;
      if (thinkSec !== null && thinkSec >= 30) {
        this._emitLine(`长思考完成，开始生成正文/工具调用 (思考耗时 ${formatDurationCompact(thinkSec)})`, validTsMs);
      }
      return;
    }

    if (ev === 'model.sdk.stream.completed') {
      this.state.modelCallsCompleted += 1;
      const callSec = obj.durationMs ? Number((obj.durationMs / 1000).toFixed(1)) : 0;
      if (callSec > this.state.maxModelCallSec) {
        this.state.maxModelCallSec = callSec;
      }
      const reasoningChars = Number(ctx.reasoningDeltaChars) || 0;
      this.state.totalReasoningChars += reasoningChars;
      const usage = ctx.usage || {};
      if (typeof usage.inputTokens === 'number') this.state.lastInputTokens = usage.inputTokens;
      if (typeof usage.outputTokens === 'number') this.state.totalOutputTokens += usage.outputTokens;
      if (typeof usage.totalTokens === 'number' && usage.totalTokens > this.state.totalTokens) {
        this.state.totalTokens = usage.totalTokens;
      }
      this.state.currentRequestStartMs = null;
      this.state.phase = 'running';

      const detailParts = [`耗时 ${formatDurationCompact(callSec)}`];
      if (reasoningChars > 0) detailParts.push(`reasoning ${reasoningChars} chars`);
      if (usage.outputTokens) detailParts.push(`out ${formatTokensCompact(usage.outputTokens)}`);
      if (ctx.toolCallCount > 0) detailParts.push(`tools=${ctx.toolCallCount}`);
      this._emitLine(`第 ${this.state.modelCallsCompleted} 次模型调用完成 (${detailParts.join(', ')})`, validTsMs);
      return;
    }

    if (ev === 'model.response.diagnostics') {
      const inTok = Number(ctx.usageInputTokens) || 0;
      const cacheR = Number(ctx.usageCacheReadTokens) || 0;
      const cacheW = Number(ctx.usageCacheWriteTokens) || 0;
      const outTok = Number(ctx.usageOutputTokens) || 0;
      if (inTok > 0) {
        this.state.totalInputTokens += inTok;
        this.state.totalCacheReadTokens += cacheR;
        this.state.totalCacheWriteTokens += cacheW;
        this.state.totalUncachedInputTokens += Math.max(0, inTok - cacheR);
        if (inTok > this.state.peakInputTokens) {
          this.state.peakInputTokens = inTok;
        }
      }
      if (outTok > 0) {
        this.state.diagnosticsOutputTokens += outTok;
      }
      const emittedTools = Number(ctx.toolCallCount) || 0;
      if (emittedTools > 0) {
        this.state.toolCallSteps += 1;
        this.state.totalModelEmittedTools += emittedTools;
      }
      return;
    }

    if (ev === 'model.request.completed' && obj.module === 'core.runtime') {
      if (typeof ctx.totalTokens === 'number' && ctx.totalTokens > this.state.totalTokens) {
        this.state.totalTokens = ctx.totalTokens;
      }
      return;
    }

    if (ev === 'tool.call.started') {
      this.state.phase = 'tool_running';
      this.state.toolCallCount += 1;
      this.state.activeToolName = ctx.toolName ? String(ctx.toolName) : 'unknown';
      this.state.activeToolStartedAtMs = validTsMs;
      if (['Write', 'Edit', 'MultiEdit', 'Bash', 'Agent', 'Task'].includes(this.state.activeToolName)) {
        this._emitLine(`调用工具: ${this.state.activeToolName} (#${this.state.toolCallCount})`, validTsMs);
      }
      return;
    }

    if (ev === 'tool.bash.process.started' && ctx.runInBackground === true) {
      this.state.usedBackgroundBash = true;
      this._emitLine('警告: 执行端启动了后台 Bash 进程 (runInBackground=true)', validTsMs);
      return;
    }

    if (ev === 'tool.call.completed') {
      const toolName = ctx.toolName ? String(ctx.toolName) : this.state.activeToolName;
      const sec = obj.durationMs ? (obj.durationMs / 1000).toFixed(1) : null;
      if (toolName === 'Bash' && obj.durationMs >= 10000) {
        this._emitLine(`工具 Bash 完成 (${sec}s)`, validTsMs);
      }
      this.state.activeToolName = null;
      this.state.activeToolStartedAtMs = null;
      if (!this.state.turnCompleted) {
        this.state.phase = 'running';
      }
      return;
    }

    if (ev === 'turn.completed') {
      this.state.turnCompleted = true;
      this.state.turnCompletedAtMs = validTsMs;
      this.state.phase = 'turn_completed';
      this.state.currentRequestStartMs = null;
      this.state.activeToolName = null;
      this.state.activeToolStartedAtMs = null;
      const totalTools = ctx.toolCallCount ?? this.state.toolCallCount;
      this._emitLine(
        `ZCode 主循环已完成 (turn.completed, 工具=${totalTools}, 累计tokens=${formatTokensCompact(this.state.totalTokens)})`,
        validTsMs
      );
      return;
    }

    if (
      obj.level === 'error' ||
      /rate_limit|quota|429|model\.request\.failed/i.test(ev) ||
      /rate_limit|quota|429/i.test(String(ctx.code || ''))
    ) {
      const parts = [obj.message, ctx.code, ctx.error, ctx.reason].filter(Boolean).map(String);
      if (parts.length > 0) {
        const msg = parts.join(' | ');
        this.state.errorMessages.push(msg);
        this._emitLine(`错误事件: ${msg}`, validTsMs);
      }
    }
  }

  _markMatchedEvent(tsMs) {
    this.state.matchedEventCount += 1;
    if (this.state.observerBlind) {
      this.state.observerBlind = false;
      this.state.observerBlindReason = null;
      if (this.state.phase === 'observer_blind') {
        this.state.phase = 'running';
      }
      this._emitLine('观测已恢复：重新匹配到 ZCode 会话事件', tsMs);
    }
  }

  isTurnCompletedStuck(nowMs = Date.now(), graceMs = 15000) {
    if (this.state.observerBlind) return false;
    if (!this.state.turnCompleted || !this.state.turnCompletedAtMs) return false;
    return nowMs - this.state.turnCompletedAtMs >= graceMs;
  }

  isActive(nowMs = Date.now()) {
    // 观测失明时退回“只等不杀”，绝不因观测盲区在软超时处误杀进程
    if (this.state.observerBlind) return true;
    // 只要已绑定会话且未完成、未出现致命错误，就认为处于活跃执行中
    // 注意：GLM-5.4 单轮 reasoning 可能长达 10~15 分钟且期间无新日志行，必须判定为活跃
    if (this.state.turnCompleted) return true;
    if (this.state.errorMessages.length > 0) return false;
    if (this.state.sessionId) {
      return ['starting', 'thinking', 'generating', 'tool_running', 'running'].includes(this.state.phase);
    }
    // 启动初期（尚未绑定 session）在 bindTimeoutMs 窗口内视为活跃
    return nowMs - this.startMs < this.bindTimeoutMs;
  }

  getSummary(nowMs = Date.now()) {
    const elapsedSec = Math.max(0, Math.round((nowMs - this.startMs) / 1000));
    const currentCallElapsedSec = this.state.currentRequestStartMs
      ? Math.max(0, Math.round((nowMs - this.state.currentRequestStartMs) / 1000))
      : 0;
    const activeToolElapsedSec = this.state.activeToolStartedAtMs
      ? Math.max(0, Math.round((nowMs - this.state.activeToolStartedAtMs) / 1000))
      : 0;

    const cacheHitPct =
      this.state.totalInputTokens > 0
        ? Math.round((this.state.totalCacheReadTokens * 100) / this.state.totalInputTokens)
        : null;
    const avgToolsPerCall =
      this.state.toolCallSteps > 0
        ? Number((this.state.totalModelEmittedTools / this.state.toolCallSteps).toFixed(2))
        : null;
    const effectiveOutputTokens = this.state.diagnosticsOutputTokens || this.state.totalOutputTokens;

    return {
      sessionId: this.state.sessionId,
      traceId: this.state.traceId,
      providerId: this.state.providerId,
      modelId: this.state.modelId,
      phase: this.state.phase,
      matchedEventCount: this.state.matchedEventCount,
      observerBlind: this.state.observerBlind,
      observerBlindReason: this.state.observerBlindReason,
      iteration: this.state.iteration,
      modelCallsStarted: this.state.modelCallsStarted,
      modelCallsCompleted: this.state.modelCallsCompleted,
      maxModelCallSec: Math.round(Math.max(this.state.maxModelCallSec, currentCallElapsedSec)),
      currentCallElapsedSec,
      toolCallCount: this.state.toolCallCount,
      avgToolsPerCall,
      activeToolName: this.state.activeToolName,
      activeToolElapsedSec,
      totalTokens: this.state.totalTokens,
      lastInputTokens: this.state.lastInputTokens,
      totalInputTokens: this.state.totalInputTokens,
      totalCacheReadTokens: this.state.totalCacheReadTokens,
      totalCacheWriteTokens: this.state.totalCacheWriteTokens,
      totalUncachedInputTokens: this.state.totalUncachedInputTokens,
      cacheHitPct,
      peakInputTokens: this.state.peakInputTokens,
      totalOutputTokens: effectiveOutputTokens,
      totalReasoningChars: this.state.totalReasoningChars,
      mcpServerCount: this.state.mcpServerCount,
      mcpToolCount: this.state.mcpToolCount,
      usedBackgroundBash: this.state.usedBackgroundBash,
      turnCompleted: this.state.turnCompleted,
      changedFilesCount: this.state.changedFilesCount,
      extensionsCount: this.state.extensionsCount,
      elapsedSec,
      lastEventName: this.state.lastEventName,
      updatedAt: new Date(nowMs).toISOString(),
      errorText: this.state.errorMessages.join('\n'),
      timelineTail: [...this.state.timelineTail],
    };
  }

  _writeProgress(nowMs) {
    if (!this.progressPath) return;
    try {
      fs.mkdirSync(path.dirname(this.progressPath), { recursive: true });
      fs.writeFileSync(this.progressPath, `${JSON.stringify(this.getSummary(nowMs), null, 2)}\n`, 'utf8');
    } catch {}
  }
}
