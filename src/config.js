import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import YAML from 'yaml';
import { AmrError, EXIT_VALIDATION } from './errors.js';

export const DEFAULT_DIFF_EXCLUDE = [
  'package-lock.json',
  'yarn.lock',
  'pnpm-lock.yaml',
  'bun.lockb',
  'Cargo.lock',
  'poetry.lock',
  'composer.lock',
  'Gemfile.lock',
  'dist/**',
  'build/**',
  'out/**',
  'coverage/**',
  '.next/**',
  '*.min.js',
  '*.min.css',
  '*.map',
];

export const DEFAULT_MAX_RETRIES = 3;

export function getDefaultGlobalConfigPath() {
  return process.env.AMR_CONFIG_PATH || path.join(os.homedir(), '.amr', 'executors.yaml');
}

function parseYamlFile(filePath) {
  if (!filePath || !fs.existsSync(filePath)) return null;
  const raw = fs.readFileSync(filePath, 'utf8');
  if (!raw.trim()) return {};
  try {
    const parsed = YAML.parse(raw);
    if (parsed === null || parsed === undefined) return {};
    if (typeof parsed !== 'object' || Array.isArray(parsed)) {
      throw new Error('顶层必须是 YAML 对象');
    }
    return parsed;
  } catch (err) {
    throw new AmrError(`配置文件解析失败 (${filePath}): ${err.message}`, EXIT_VALIDATION);
  }
}

export function loadConfig({ repoRoot = null, globalConfigPath = null } = {}) {
  const gPath = globalConfigPath ?? getDefaultGlobalConfigPath();
  const rPath = repoRoot ? path.join(repoRoot, '.amr.yaml') : null;

  const globalCfg = parseYamlFile(gPath) || {};
  const repoCfg = parseYamlFile(rPath) || {};

  const clis = {};
  for (const [k, v] of Object.entries(globalCfg.clis || {})) {
    clis[k] = { ...v };
  }
  for (const [k, v] of Object.entries(repoCfg.clis || {})) {
    clis[k] = { ...(clis[k] || {}), ...v };
  }

  const executors = {};
  for (const [k, v] of Object.entries(globalCfg.executors || {})) {
    executors[k] = { ...v };
  }
  for (const [k, v] of Object.entries(repoCfg.executors || {})) {
    executors[k] = { ...v };
  }

  const maxRetries = repoCfg.max_retries ?? globalCfg.max_retries ?? DEFAULT_MAX_RETRIES;
  const diffExclude = repoCfg.diff_exclude ?? globalCfg.diff_exclude ?? DEFAULT_DIFF_EXCLUDE;
  const rawMaxTimeout = repoCfg.max_timeout_sec ?? globalCfg.max_timeout_sec ?? null;
  const maxTimeoutSec =
    typeof rawMaxTimeout === 'number' && Number.isInteger(rawMaxTimeout) && rawMaxTimeout >= 0
      ? rawMaxTimeout
      : null;

  return {
    clis,
    executors,
    max_retries: Number.isInteger(maxRetries) && maxRetries > 0 ? maxRetries : DEFAULT_MAX_RETRIES,
    max_timeout_sec: maxTimeoutSec,
    diff_exclude: Array.isArray(diffExclude) ? diffExclude : DEFAULT_DIFF_EXCLUDE,
    sources: {
      global: fs.existsSync(gPath) ? gPath : null,
      repo: rPath && fs.existsSync(rPath) ? rPath : null,
    },
  };
}

function substituteTokens(list, vars) {
  return (list || []).map((item) => {
    let s = String(item);
    for (const [k, v] of Object.entries(vars)) {
      s = s.replaceAll(`{${k}}`, v ?? '');
    }
    return s;
  });
}

export function buildExecutorInvocation(
  config,
  executorName,
  { prompt, cwd, sessionId = null, forceNewSessionReason = null }
) {
  const execCfg = config.executors?.[executorName];
  if (!execCfg) {
    const avail = Object.keys(config.executors || {}).sort().join(', ') || '(无)';
    throw new AmrError(
      `未找到执行端档位 "${executorName}"（当前已定义：${avail}）`,
      EXIT_VALIDATION
    );
  }
  const cliName = execCfg.cli;
  const cliCfg = config.clis?.[cliName];
  if (!cliCfg) {
    throw new AmrError(
      `档位 "${executorName}" 引用了未定义的 CLI "${cliName}"`,
      EXIT_VALIDATION
    );
  }
  if (!Array.isArray(cliCfg.cmd) || cliCfg.cmd.length === 0) {
    throw new AmrError(`CLI "${cliName}" 缺少有效的 cmd 数组配置`, EXIT_VALIDATION);
  }

  const [cmd, ...cmdPrefixArgs] = cliCfg.cmd.map(String);
  const vars = { prompt, cwd, session: sessionId || '' };

  let resumed = false;
  let sessionReason = '';
  let resumeArgs = [];

  if (forceNewSessionReason) {
    resumed = false;
    sessionReason = forceNewSessionReason;
  } else if (sessionId) {
    if (cliCfg.supports_resume === false || !Array.isArray(cliCfg.resume_args) || cliCfg.resume_args.length === 0) {
      resumed = false;
      sessionReason = `档位 "${executorName}"（CLI: ${cliName}）不支持续会话，已开新会话`;
    } else {
      resumed = true;
      sessionReason = '同执行端续接上次会话';
      resumeArgs = substituteTokens(cliCfg.resume_args, vars);
    }
  } else {
    resumed = false;
    sessionReason = '首次执行或未获取到 session id，已开新会话';
  }

  const promptArgs = substituteTokens(cliCfg.prompt_args || [], vars);
  const extraArgs = substituteTokens(cliCfg.extra_args || [], vars);
  const execArgs = substituteTokens(execCfg.args || [], vars);

  const args = [...cmdPrefixArgs, ...resumeArgs, ...promptArgs, ...extraArgs, ...execArgs];
  const env = { ...(cliCfg.env || {}), ...(execCfg.env || {}) };
  const ignoredArtifacts = Array.isArray(cliCfg.ignored_artifacts) ? cliCfg.ignored_artifacts : [];

  const execMaxTimeout =
    typeof execCfg.max_timeout_sec === 'number' &&
    Number.isInteger(execCfg.max_timeout_sec) &&
    execCfg.max_timeout_sec >= 0
      ? execCfg.max_timeout_sec
      : (config.max_timeout_sec ?? null);

  return {
    cmd,
    args,
    env,
    cliName,
    cliCfg,
    executorName,
    resumed,
    sessionReason,
    ignoredArtifacts,
    zcodeModel: execCfg.zcode_model || null,
    onQuotaFallback: execCfg.on_quota_fallback || null,
    maxTimeoutSec: execMaxTimeout,
  };
}
