import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { parseExecutorOutput } from './parser.js';
import { runCommandWithTimeout } from './process.js';
import { normalizeComparePath } from './zcode_observer.js';

export function resolveBasePersonalConfigPath(env = {}) {
  if (env.ZCODE_PERSONAL_PROVIDER_CONFIG_FILE) {
    return env.ZCODE_PERSONAL_PROVIDER_CONFIG_FILE;
  }
  const baseDir = env.ZCODE_DATA_BASE_DIR || process.env.ZCODE_DATA_BASE_DIR || os.homedir();
  return path.join(baseDir, '.zcode', 'v2', 'provider_config.json');
}

export function resolveZCodeCredentialsPath(env = {}) {
  if (env.ZCODE_CREDENTIALS_FILE) {
    return env.ZCODE_CREDENTIALS_FILE;
  }
  const baseDir = env.ZCODE_DATA_BASE_DIR || process.env.ZCODE_DATA_BASE_DIR || os.homedir();
  return path.join(baseDir, '.zcode', 'v2', 'credentials.json');
}

export function prepareZCodeModelOverride({ zcodeModel, basePersonalConfigPath, tempDir = os.tmpdir() }) {
  if (!zcodeModel || !zcodeModel.providerId || !zcodeModel.modelId) {
    return { overridePath: null, cleanup: () => {} };
  }

  let baseObj;
  if (basePersonalConfigPath && fs.existsSync(basePersonalConfigPath)) {
    baseObj = JSON.parse(fs.readFileSync(basePersonalConfigPath, 'utf8'));
  } else {
    baseObj = {
      schemaVersion: 1,
      config: {
        providerOrder: [],
        providerConfigRules: { providerRules: [] },
        modelConfigRules: { providerModelRules: [], manualProviderModelRules: [] },
      },
    };
  }

  const clone = structuredClone(baseObj);
  if (!clone.config || typeof clone.config !== 'object') {
    clone.config = {};
  }

  const selection = {
    providerId: String(zcodeModel.providerId).trim(),
    modelId: String(zcodeModel.modelId).trim(),
  };
  if (zcodeModel.reasoningLevel) {
    selection.options = { reasoningLevel: String(zcodeModel.reasoningLevel).trim() };
  }
  clone.config.defaultModelSelection = selection;

  const rand = crypto.randomBytes(6).toString('hex');
  const overridePath = path.join(tempDir, `amr-zcode-provider-${process.pid}-${rand}.json`);
  fs.writeFileSync(overridePath, `${JSON.stringify(clone, null, 2)}\n`, 'utf8');

  const cleanup = () => {
    try {
      if (fs.existsSync(overridePath)) fs.unlinkSync(overridePath);
    } catch {}
  };

  return { overridePath, cleanup };
}

function getCandidateLogFiles(logDir) {
  const now = new Date();
  const yesterday = new Date(now.getTime() - 24 * 60 * 60 * 1000);
  const dates = new Set([
    now.toISOString().slice(0, 10),
    yesterday.toISOString().slice(0, 10),
    `${now.getFullYear()}-${String(now.getMonth() + 1).padStart(2, '0')}-${String(now.getDate()).padStart(2, '0')}`,
  ]);
  const files = [];
  for (const d of dates) {
    const f = path.join(logDir, `zcode-${d}.jsonl`);
    if (fs.existsSync(f)) files.push(f);
  }
  return files;
}

export function inspectZCodeActualRoute({
  traceId = null,
  sessionId = null,
  logDir = path.join(os.homedir(), '.zcode', 'cli', 'log'),
} = {}) {
  if (!traceId && !sessionId) {
    return { providerId: null, modelId: null, errorText: '' };
  }
  if (!logDir || !fs.existsSync(logDir)) {
    return { providerId: null, modelId: null, errorText: '' };
  }

  let providerId = null;
  let modelId = null;
  const errorMessages = [];

  for (const file of getCandidateLogFiles(logDir)) {
    let raw;
    try {
      raw = fs.readFileSync(file, 'utf8');
    } catch {
      continue;
    }
    const lines = raw.split(/\r?\n/);
    for (const line of lines) {
      if (!line) continue;
      if (traceId && !line.includes(traceId)) continue;
      if (!traceId && sessionId && !line.includes(sessionId)) continue;

      let obj;
      try {
        obj = JSON.parse(line);
      } catch {
        continue;
      }

      const ctx = obj.context || {};
      if (ctx.providerId && ctx.modelId) {
        providerId = String(ctx.providerId);
        modelId = String(ctx.modelId);
      } else if (!providerId && typeof ctx.model === 'string' && ctx.model.includes('/')) {
        const slash = ctx.model.indexOf('/');
        providerId = ctx.model.slice(0, slash);
        modelId = ctx.model.slice(slash + 1);
      }

      if (
        obj.level === 'error' ||
        /rate_limit|quota|429|failed/i.test(String(obj.event || '')) ||
        /rate_limit|quota|429/i.test(String(ctx.code || ''))
      ) {
        const parts = [obj.message, ctx.code, ctx.error, ctx.reason].filter(Boolean).map(String);
        if (parts.length > 0) errorMessages.push(parts.join(' | '));
      }
    }
  }

  return {
    providerId,
    modelId,
    errorText: errorMessages.join('\n'),
  };
}

function getCandidateLogFilesSince(logDir, sinceMs = 0) {
  const files = new Set(getCandidateLogFiles(logDir));
  if (Number.isFinite(sinceMs) && sinceMs > 0) {
    const startDate = new Date(sinceMs);
    const nowMs = Date.now();
    // 最多向前补扫 7 天，避免遍历海量历史目录
    const clampedStart = Math.max(sinceMs, nowMs - 7 * 24 * 60 * 60 * 1000);
    for (let ts = clampedStart; ts <= nowMs + 24 * 60 * 60 * 1000; ts += 24 * 60 * 60 * 1000) {
      const d = new Date(ts);
      const isoDay = d.toISOString().slice(0, 10);
      const localDay = `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`;
      for (const day of [isoDay, localDay]) {
        const f = path.join(logDir, `zcode-${day}.jsonl`);
        if (fs.existsSync(f)) files.add(f);
      }
    }
    if (!Number.isNaN(startDate.getTime())) {
      const f = path.join(logDir, `zcode-${startDate.toISOString().slice(0, 10)}.jsonl`);
      if (fs.existsSync(f)) files.add(f);
    }
  }
  return [...files].sort();
}

export function findLatestZCodeSessionForWorktree({
  worktreePath,
  sinceMs = 0,
  logDir = path.join(os.homedir(), '.zcode', 'cli', 'log'),
} = {}) {
  if (!worktreePath || !logDir || !fs.existsSync(logDir)) return null;
  const normWt = normalizeComparePath(worktreePath);
  if (!normWt) return null;

  let latestSessionId = null;
  let latestTsMs = -Infinity;

  for (const file of getCandidateLogFilesSince(logDir, sinceMs)) {
    let raw;
    try {
      raw = fs.readFileSync(file, 'utf8');
    } catch {
      continue;
    }
    for (const line of raw.split(/\r?\n/)) {
      if (!line || !line.includes('sessionId')) continue;
      let obj;
      try {
        obj = JSON.parse(line);
      } catch {
        continue;
      }
      if (!obj.sessionId) continue;
      const ctx = obj.context || {};
      if (!ctx.workingDirectory || normalizeComparePath(ctx.workingDirectory) !== normWt) continue;

      const parsedTs = obj.timestamp ? Date.parse(obj.timestamp) : 0;
      const validTs = Number.isFinite(parsedTs) ? parsedTs : 0;
      if (sinceMs > 0 && validTs > 0 && validTs < sinceMs - 5000) continue;

      if (validTs >= latestTsMs) {
        latestTsMs = validTs;
        latestSessionId = String(obj.sessionId);
      }
    }
  }

  return latestSessionId;
}

const RESUME_FAILURE_PATTERNS = [
  /session[_\s-]?not[_\s-]?found/i,
  /session[_\s-]?corrupted/i,
  /session[_\s-]?expired/i,
  /no such session/i,
  /invalid session/i,
  /(?:cannot|unable to|failed to)\s+resume/i,
  /resume[_\s-]?failed/i,
  /会话不存在|恢复会话失败|无法恢复会话|续接会话失败/,
];

export function detectResumeFailure({
  stdout = '',
  stderr = '',
  exitCode = 0,
  zcodeTraceError = '',
  durationSec = null,
  modelCallsStarted = null,
  hadNewFileChanges = false,
  isQuotaExhausted = false,
} = {}) {
  if (exitCode === 0 || isQuotaExhausted) {
    return { isResumeFailure: false, reason: null };
  }

  const combined = [stderr, zcodeTraceError, String(stdout || '').slice(-4000)]
    .filter(Boolean)
    .join('\n');

  for (const re of RESUME_FAILURE_PATTERNS) {
    const m = combined.match(re);
    if (m) {
      const matchedLine =
        combined
          .split(/\r?\n/)
          .find((l) => re.test(l))
          ?.trim()
          ?.slice(0, 200) || m[0];
      return { isResumeFailure: true, reason: matchedLine };
    }
  }

  if (
    typeof durationSec === 'number' &&
    durationSec <= 15 &&
    modelCallsStarted === 0 &&
    !hadNewFileChanges
  ) {
    return {
      isResumeFailure: true,
      reason: `--resume 在 ${durationSec}s 内异常退出 (exit=${exitCode}) 且未进入模型调用`,
    };
  }

  return { isResumeFailure: false, reason: null };
}

export function checkZCodeAccountCredentialReady({ providerId, env = {} }) {
  if (!providerId || !String(providerId).startsWith('account:')) {
    return { ok: true, reason: 'custom API provider' };
  }

  const isStartPlan = /start-plan/i.test(String(providerId));
  const probeHint = isStartPlan ? '；完成后请运行 amr doctor --probe start-plan 实测无头可用性' : '';

  const credPath = resolveZCodeCredentialsPath(env);
  if (!fs.existsSync(credPath)) {
    return {
      ok: false,
      reason: `未找到凭证文件 (${credPath})，请运行 tools/zcode-login-bigmodel.ps1（zcode login bigmodel）完成一次浏览器授权${probeHint}`,
    };
  }

  try {
    const obj = JSON.parse(fs.readFileSync(credPath, 'utf8'));
    const requiredKey = `account-provider:${providerId}:identity`;
    if (typeof obj[requiredKey] === 'string' && obj[requiredKey].length > 0) {
      return {
        ok: true,
        reason: 'standalone account credential ready',
        ...(isStartPlan
          ? { warning: 'Start Plan 无头兼容性随 ZCode 版本变化，建议运行 amr doctor --probe start-plan 实测验证' }
          : {}),
      };
    }
    return {
      ok: false,
      reason: `尚未写入 standalone CLI 凭证（缺少 ${requiredKey}），请运行 pwsh -NoProfile -File tools/zcode-login-bigmodel.ps1（zcode login bigmodel）完成一次浏览器授权${probeHint}`,
    };
  } catch (err) {
    return {
      ok: false,
      reason: `读取凭证文件失败 (${credPath}): ${err.message}`,
    };
  }
}

export async function probeZCodeStartPlan({
  cliCfg,
  providerId = 'account:bigmodel-start-plan',
  modelId = 'GLM-5.3-Flash',
  reasoningLevel = 'low',
  extraEnv = {},
  cwd = process.cwd(),
  timeoutSec = 90,
} = {}) {
  const expectedModel = { providerId, modelId, reasoningLevel };
  if (!cliCfg || !Array.isArray(cliCfg.cmd) || cliCfg.cmd.length === 0) {
    return {
      target: 'start-plan',
      available: false,
      status: 'UNAVAILABLE',
      expectedModel,
      actualModel: null,
      exitCode: null,
      durationSec: 0,
      traceId: null,
      sessionId: null,
      replyPreview: '',
      reason: '未配置有效的 zcode CLI 命令',
    };
  }

  const execEnv = { ...(cliCfg.env || {}), ...extraEnv };
  const basePersonalConfigPath = resolveBasePersonalConfigPath(execEnv);
  const { overridePath, cleanup } = prepareZCodeModelOverride({
    zcodeModel: expectedModel,
    basePersonalConfigPath,
  });
  if (overridePath) {
    execEnv.ZCODE_PERSONAL_PROVIDER_CONFIG_FILE = overridePath;
  }

  const prompt = '只回复 OK，不要调用任何工具，不要修改任何文件。';
  const [cmd, ...cmdPrefixArgs] = cliCfg.cmd.map(String);
  // 在独立临时空目录运行探测，避免在用户仓库留下 .mimosa/ 等副产物
  const probeTempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'amr-probe-'));
  const substitute = (list) =>
    (list || []).map((item) => String(item).replaceAll('{prompt}', prompt).replaceAll('{cwd}', probeTempDir));
  const promptArgs =
    Array.isArray(cliCfg.prompt_args) && cliCfg.prompt_args.length > 0
      ? substitute(cliCfg.prompt_args)
      : ['-p', prompt, '--cwd', probeTempDir, '--json', '--mode', 'yolo'];
  const extraArgs = substitute(cliCfg.extra_args || []);
  const args = [...cmdPrefixArgs, ...promptArgs, ...extraArgs];

  let res;
  try {
    res = await runCommandWithTimeout({
      cmd,
      args,
      cwd: probeTempDir,
      env: execEnv,
      timeoutSec,
    });
  } finally {
    cleanup();
    try {
      fs.rmSync(probeTempDir, { recursive: true, force: true });
    } catch {}
  }

  const parsed = parseExecutorOutput(res.stdout, cliCfg, res.stderr);
  const logDir = execEnv.ZCODE_LOG_DIR || process.env.ZCODE_LOG_DIR || undefined;
  let route = { providerId: null, modelId: null, errorText: '' };
  if (parsed.traceId || parsed.sessionId) {
    route = inspectZCodeActualRoute({
      traceId: parsed.traceId,
      sessionId: parsed.sessionId,
      ...(logDir ? { logDir } : {}),
    });
  }

  const actualModel =
    route.providerId && route.modelId ? { providerId: route.providerId, modelId: route.modelId } : null;

  let available = false;
  let reason = '';

  if (res.timedOut) {
    reason = `探测超时 (${timeoutSec}s)`;
  } else if (res.exitCode !== 0) {
    const errText = [res.stderr, route.errorText, parsed.finalReply]
      .map((s) => String(s || '').trim())
      .filter(Boolean)
      .join(' | ')
      .replace(/\s+/g, ' ')
      .slice(0, 300);
    reason = errText ? `执行失败 (exit=${res.exitCode}): ${errText}` : `执行失败 (exit=${res.exitCode})`;
  } else if (actualModel && actualModel.providerId !== providerId) {
    reason = `发生静默回退：期望 ${providerId}/${modelId}，实际路由到 ${actualModel.providerId}/${actualModel.modelId}`;
  } else if (actualModel && actualModel.providerId === providerId) {
    available = true;
    reason = `探测成功，实际路由确认命中 ${actualModel.providerId}/${actualModel.modelId}`;
  } else {
    reason = `进程退出 0 但未能从 ZCode 日志核实实际路由到 ${providerId}（无法确认是否静默回退）`;
  }

  return {
    target: 'start-plan',
    available,
    status: available ? 'AVAILABLE' : 'UNAVAILABLE',
    expectedModel,
    actualModel,
    exitCode: res.exitCode,
    durationSec: res.durationSec,
    traceId: parsed.traceId,
    sessionId: parsed.sessionId,
    replyPreview: String(parsed.finalReply || '').slice(0, 120),
    reason,
  };
}

export function resolveZCodeEntryPath(cmdArray) {
  if (!Array.isArray(cmdArray) || cmdArray.length === 0) return null;
  const parts = cmdArray.map((p) => String(p));
  const firstBase = path.basename(parts[0]).toLowerCase();
  const isNodeRunner = firstBase === 'node' || firstBase === 'node.exe';

  const candidates = isNodeRunner ? parts.slice(1) : parts;
  for (const cand of candidates) {
    if (!cand || cand.startsWith('-')) continue;
    if (fs.existsSync(cand) && fs.statSync(cand).isFile()) {
      return cand;
    }
  }
  if (!isNodeRunner && fs.existsSync(parts[0]) && fs.statSync(parts[0]).isFile()) {
    return parts[0];
  }
  return null;
}

export function computeFileSha256(filePath) {
  if (!filePath || !fs.existsSync(filePath)) return null;
  try {
    const buf = fs.readFileSync(filePath);
    return crypto.createHash('sha256').update(buf).digest('hex');
  } catch {
    return null;
  }
}

export function extractCliVersion(text) {
  const cleaned = String(text ?? '').trim();
  if (!cleaned) return null;
  const m = cleaned.match(/\b(\d+\.\d+\.\d+(?:[-+][A-Za-z0-9.-]+)?)\b/);
  if (m) return m[1];
  return cleaned.split(/\r?\n/)[0].trim().slice(0, 80) || null;
}

export async function collectZCodeFingerprint({ cmdArray, env = {}, cwd = process.cwd() } = {}) {
  const entryPath = resolveZCodeEntryPath(cmdArray);
  const sha256 = entryPath ? computeFileSha256(entryPath) : null;

  let cliVersion = null;
  if (Array.isArray(cmdArray) && cmdArray.length > 0) {
    const [cmd, ...prefixArgs] = cmdArray.map(String);
    try {
      const res = await runCommandWithTimeout({
        cmd,
        args: [...prefixArgs, '--version'],
        cwd,
        env,
        timeoutSec: 10,
      });
      if (!res.timedOut) {
        cliVersion = extractCliVersion(`${res.stdout}\n${res.stderr}`);
      }
    } catch {
      cliVersion = null;
    }
  }

  return { entryPath, sha256, cliVersion };
}

export function compareZCodeFingerprint(current, verifiedBaseline) {
  if (!current || !current.sha256) {
    return {
      status: 'WARN',
      changed: false,
      missingBaseline: false,
      reason: '无法计算 ZCode 入口文件的 sha256 指纹',
      current: current || null,
      baseline: verifiedBaseline || null,
    };
  }

  const curShort = current.sha256.slice(0, 12);
  const verLabel = current.cliVersion || 'unknown';

  if (!verifiedBaseline || !verifiedBaseline.sha256) {
    return {
      status: 'WARN',
      changed: false,
      missingBaseline: true,
      reason: `尚未记录已验证的 ZCode 指纹（当前 sha256=${curShort}, version=${verLabel}），建议跑一次小任务实测确认观测器可用`,
      current,
      baseline: null,
    };
  }

  if (current.sha256 !== verifiedBaseline.sha256) {
    const oldShort = verifiedBaseline.sha256.slice(0, 12);
    return {
      status: 'WARN',
      changed: true,
      missingBaseline: false,
      reason: `检测到 ZCode 文件指纹变化（已验证 ${oldShort} -> 当前 ${curShort}, version=${verLabel}），内部日志格式未验证，建议跑一次小任务实测`,
      current,
      baseline: verifiedBaseline,
    };
  }

  return {
    status: 'OK',
    changed: false,
    missingBaseline: false,
    reason: `指纹已验证（sha256=${curShort}, version=${verLabel}, verifiedAt=${verifiedBaseline.verifiedAt || 'unknown'}）`,
    current,
    baseline: verifiedBaseline,
  };
}

function matchesPluginWhitelist(pluginId, whitelist) {
  if (!Array.isArray(whitelist) || whitelist.length === 0) return false;
  const full = String(pluginId).toLowerCase();
  const shortName = full.includes('@') ? full.slice(0, full.indexOf('@')) : full;
  return whitelist.some((entry) => {
    const norm = String(entry).trim().toLowerCase();
    return norm === full || norm === shortName;
  });
}

export async function listEnabledZCodePluginIds({
  cmdArray,
  env = {},
  cwd = process.cwd(),
  userConfigPath = path.join(os.homedir(), '.zcode', 'cli', 'config.json'),
} = {}) {
  if (Array.isArray(cmdArray) && cmdArray.length > 0) {
    const [cmd, ...prefixArgs] = cmdArray.map(String);
    try {
      const res = await runCommandWithTimeout({
        cmd,
        args: [...prefixArgs, 'plugins', 'list', '--json'],
        cwd,
        env,
        timeoutSec: 15,
      });
      if (!res.timedOut && res.exitCode === 0 && res.stdout) {
        const start = res.stdout.indexOf('[');
        if (start >= 0) {
          const list = JSON.parse(res.stdout.slice(start));
          if (Array.isArray(list)) {
            return list
              .filter((p) => p && p.enabled === true && typeof p.id === 'string')
              .map((p) => p.id);
          }
        }
      }
    } catch {
      // 兜底读用户配置文件
    }
  }

  if (userConfigPath && fs.existsSync(userConfigPath)) {
    try {
      const obj = JSON.parse(fs.readFileSync(userConfigPath, 'utf8'));
      const map = obj?.plugins?.enabledPlugins || {};
      return Object.entries(map)
        .filter(([, enabled]) => enabled === true)
        .map(([id]) => id);
    } catch {
      return [];
    }
  }

  return [];
}

export async function prepareZCodeLeanWorkspace({
  cmdArray,
  worktreePath,
  keepPlugins = [],
  env = {},
  userConfigPath = path.join(os.homedir(), '.zcode', 'cli', 'config.json'),
} = {}) {
  if (!worktreePath) {
    return { configPath: null, disabledPlugins: [], keptPlugins: [], cleanup: () => {} };
  }

  const enabledIds = await listEnabledZCodePluginIds({
    cmdArray,
    env,
    cwd: worktreePath,
    userConfigPath,
  });

  const disabledPlugins = [];
  const keptPlugins = [];
  for (const id of enabledIds) {
    if (matchesPluginWhitelist(id, keepPlugins)) {
      keptPlugins.push(id);
    } else {
      disabledPlugins.push(id);
    }
  }

  if (disabledPlugins.length === 0) {
    return { configPath: null, disabledPlugins: [], keptPlugins, cleanup: () => {} };
  }

  const zcodeDir = path.join(worktreePath, '.zcode');
  const configPath = path.join(zcodeDir, 'config.json');
  const dirExistedBefore = fs.existsSync(zcodeDir);
  const fileExistedBefore = fs.existsSync(configPath);
  const originalContent = fileExistedBefore ? fs.readFileSync(configPath, 'utf8') : null;

  let mergedObj = {};
  if (originalContent !== null) {
    try {
      const parsed = JSON.parse(originalContent);
      if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
        mergedObj = structuredClone(parsed);
      }
    } catch {
      mergedObj = {};
    }
  }

  if (!mergedObj.plugins || typeof mergedObj.plugins !== 'object') {
    mergedObj.plugins = {};
  }
  const existingEnabledMap =
    mergedObj.plugins.enabledPlugins && typeof mergedObj.plugins.enabledPlugins === 'object'
      ? { ...mergedObj.plugins.enabledPlugins }
      : {};
  for (const id of disabledPlugins) {
    existingEnabledMap[id] = false;
  }
  mergedObj.plugins.enabledPlugins = existingEnabledMap;

  fs.mkdirSync(zcodeDir, { recursive: true });
  fs.writeFileSync(configPath, `${JSON.stringify(mergedObj, null, 2)}\n`, 'utf8');

  const cleanup = () => {
    try {
      if (fileExistedBefore && originalContent !== null) {
        fs.writeFileSync(configPath, originalContent, 'utf8');
      } else if (fs.existsSync(configPath)) {
        fs.unlinkSync(configPath);
      }
      if (!dirExistedBefore && fs.existsSync(zcodeDir)) {
        const remaining = fs.readdirSync(zcodeDir);
        if (remaining.length === 0) {
          fs.rmdirSync(zcodeDir);
        }
      }
    } catch {}
  };

  return { configPath, disabledPlugins, keptPlugins, cleanup };
}
