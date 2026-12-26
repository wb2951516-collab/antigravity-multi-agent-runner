const MAX_REPLY_CHARS = 600;

function tailChars(text, maxChars = MAX_REPLY_CHARS) {
  const cleaned = String(text ?? '').trim();
  if (!cleaned) return '';
  if (cleaned.length <= maxChars) return cleaned;
  return `…${cleaned.slice(-(maxChars - 1))}`;
}

function findSessionIdRecursive(node) {
  if (!node || typeof node !== 'object') return null;
  if (Array.isArray(node)) {
    for (const item of node) {
      const found = findSessionIdRecursive(item);
      if (found) return found;
    }
    return null;
  }
  for (const [k, v] of Object.entries(node)) {
    if (/^session(_?id)?$/i.test(k) && typeof v === 'string' && v.trim()) {
      return v.trim();
    }
    if (v && typeof v === 'object') {
      const found = findSessionIdRecursive(v);
      if (found) return found;
    }
  }
  return null;
}

function extractSessionId(stdout, stderr, cliCfg = {}) {
  const combined = [stdout || '', stderr || ''];

  // 1) 优先尝试 JSON / JSONL 结构化提取，避免正则误命中 JSON 键名（如 "session_id"）
  for (const text of combined) {
    if (!text.trim()) continue;
    try {
      const whole = JSON.parse(text);
      const found = findSessionIdRecursive(whole);
      if (found) return found;
    } catch {}

    const lines = text.split(/\r?\n/);
    for (let i = lines.length - 1; i >= 0; i--) {
      const line = lines[i].trim();
      if (!line.startsWith('{') && !line.startsWith('[')) continue;
      try {
        const obj = JSON.parse(line);
        const found = findSessionIdRecursive(obj);
        if (found) return found;
      } catch {}
    }
  }

  // 2) 回退：按配置的 session_regex 匹配（先 stdout，后 stderr）
  if (cliCfg.session_regex) {
    let re;
    try {
      re = new RegExp(cliCfg.session_regex);
    } catch {
      re = null;
    }
    if (re) {
      for (const text of combined) {
        const m = text.match(re);
        if (m) return m[1] || m[0];
      }
    }
  }

  return null;
}

function extractZCodeReply(stdout) {
  try {
    const obj = JSON.parse(stdout);
    if (typeof obj.response === 'string' && obj.response.trim()) {
      return obj.response;
    }
    if (typeof obj.message === 'string' && obj.message.trim()) {
      return obj.message;
    }
  } catch {}
  return null;
}

function extractKimiStreamReply(stdout) {
  const lines = stdout.split(/\r?\n/);
  let lastAssistantText = null;
  for (const line of lines) {
    const trimmed = line.trim();
    if (!trimmed.startsWith('{')) continue;
    try {
      const obj = JSON.parse(trimmed);
      if (obj.role === 'assistant') {
        if (typeof obj.content === 'string' && obj.content.trim()) {
          lastAssistantText = obj.content;
        } else if (Array.isArray(obj.content)) {
          const textParts = obj.content
            .filter((part) => part && part.type === 'text' && typeof part.text === 'string')
            .map((part) => part.text)
            .join('\n')
            .trim();
          if (textParts) lastAssistantText = textParts;
        }
      }
    } catch {}
  }
  return lastAssistantText;
}

function extractZCodeTraceId(stdout) {
  try {
    const obj = JSON.parse(stdout);
    if (typeof obj.traceId === 'string' && obj.traceId.trim()) {
      return obj.traceId.trim();
    }
  } catch {}
  return null;
}

const QUOTA_PATTERNS = [
  { re: /\b429\b|rate[_\s-]?limit|model_rate_limited|too many requests/i, label: 'HTTP 429 / 触发限流' },
  { re: /quota[_\s-]?exceeded|insufficient[_\s-]?quota|billing|balance.*insufficient/i, label: '额度/配额已耗尽' },
  { re: /\b403\b.*(?:subscription|does not have access|plan|entitled)|coding_plan_required/i, label: '订阅额度无权限或已耗尽 (403)' },
  { re: /(?:\bcode["':\s]+)?(?:1302|1305|1308)\b.*(?:限流|并发|额度|配额|limit|quota)|(?:限流|并发|额度|配额|limit|quota).*(?:1302|1305|1308)\b/i, label: '智谱套餐限流/配额限制' },
  { re: /额度不足|额度已用完|额度用完|配额已用尽|配额不足|5\s*小时.*(?:上限|额度|用完|限流)|每周.*(?:上限|额度|用完)|请求过于频繁|触发限流/i, label: '套餐额度已达上限或触发限流' },
];

function extractResetHint(text) {
  const patterns = [
    /(?:将于|预计|重置时间[：:]?)\s*([0-9]{4}[-/年][0-9]{1,2}[-/月][0-9]{1,2}[日\sT]*[0-9]{1,2}:[0-9]{2}|[0-9]{1,2}:[0-9]{2})/,
    /reset(?:At|_at| time)?["':\s=]+([0-9TZ:.\-+ ]{5,30})/i,
    /retry[- ]after["':\s=]+([0-9]+\s*(?:s|sec|seconds|m|min|minutes|h|hours)?)/i,
    /([0-9]+\s*(?:小时|分钟|秒)后)/,
  ];
  for (const re of patterns) {
    const m = text.match(re);
    if (m && m[1]) return m[1].trim();
  }
  return null;
}

export function detectQuotaExhaustion({ stdout = '', stderr = '', exitCode = 0, zcodeTraceError = '' } = {}) {
  // 正常退出码 0 绝不误判为额度耗尽（防止模型回复内容里讨论 429 触发假阳性）
  if (exitCode === 0) {
    return { isQuotaExhausted: false, reason: null, resetHint: null };
  }

  const combined = [stderr, zcodeTraceError, stdout.slice(-4000)].filter(Boolean).join('\n');
  if (!combined.trim()) {
    return { isQuotaExhausted: false, reason: null, resetHint: null };
  }

  for (const { re, label } of QUOTA_PATTERNS) {
    const m = combined.match(re);
    if (m) {
      const matchedLine =
        combined
          .split(/\r?\n/)
          .find((l) => re.test(l))
          ?.trim()
          ?.slice(0, 200) || m[0];
      return {
        isQuotaExhausted: true,
        reason: `${label}: ${matchedLine}`,
        resetHint: extractResetHint(combined),
      };
    }
  }

  return { isQuotaExhausted: false, reason: null, resetHint: null };
}

export function parseExecutorOutput(stdout, cliCfg = {}, stderr = '') {
  const out = typeof stdout === 'string' ? stdout : '';
  const err = typeof stderr === 'string' ? stderr : '';
  const sessionId = extractSessionId(out, err, cliCfg);
  const traceId = extractZCodeTraceId(out);

  let reply = null;
  const format = cliCfg.output_format || 'auto';
  if (format === 'zcode-json') {
    reply = extractZCodeReply(out);
  } else if (format === 'kimi-stream-json') {
    reply = extractKimiStreamReply(out);
  } else if (format === 'auto') {
    reply = extractZCodeReply(out) ?? extractKimiStreamReply(out);
  }

  if (reply === null) {
    reply = out.trim() ? out : err;
  }

  return {
    sessionId,
    traceId,
    finalReply: tailChars(reply, MAX_REPLY_CHARS),
  };
}
