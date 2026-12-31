import fs from 'node:fs';
import path from 'node:path';
import { EXIT_ERROR, EXIT_OK } from '../errors.js';
import { loadConfig } from '../config.js';
import { getRepoRoot } from '../git.js';
import { runCommandWithTimeout } from '../process.js';
import { readVerifiedZCodeFingerprint } from '../state.js';
import {
  checkZCodeAccountCredentialReady,
  collectZCodeFingerprint,
  compareZCodeFingerprint,
} from '../zcode.js';

function collectExpectedFlags(cliName, cliCfg, executors) {
  if (Array.isArray(cliCfg.contract_flags)) {
    return [...new Set(cliCfg.contract_flags.map(String))];
  }
  const flags = new Set();
  const sources = [
    ...(cliCfg.prompt_args || []),
    ...(cliCfg.supports_resume === false ? [] : (cliCfg.resume_args || [])),
    ...(cliCfg.extra_args || []),
  ];
  for (const execCfg of Object.values(executors || {})) {
    if (execCfg.cli === cliName && Array.isArray(execCfg.args)) {
      sources.push(...execCfg.args);
    }
  }
  for (const token of sources) {
    const s = String(token);
    if (/^--?[A-Za-z][A-Za-z0-9-]*$/.test(s)) {
      flags.add(s);
    }
  }
  return [...flags];
}

function checkCmdFilesExist(cmdArray) {
  const issues = [];
  if (!Array.isArray(cmdArray) || cmdArray.length === 0) {
    return ['缺少 cmd 配置'];
  }
  for (const part of cmdArray) {
    const s = String(part);
    if (path.isAbsolute(s) || s.includes('\\') || s.includes('/')) {
      if (!fs.existsSync(s)) {
        issues.push(`文件不存在: ${s}`);
      }
    }
  }
  return issues;
}

export async function cmdDoctor(options, cwd = process.cwd()) {
  let repoRoot = null;
  try {
    repoRoot = getRepoRoot(cwd);
  } catch {
    repoRoot = null;
  }

  const config = loadConfig({ repoRoot });
  const executorEntries = Object.entries(config.executors || {});
  const cliResults = {};
  let allOk = true;

  // 对每个配置的 CLI 执行真实 --help 契约检查
  const cliNames = new Set([
    ...Object.keys(config.clis || {}),
    ...executorEntries.map(([, e]) => e.cli).filter(Boolean),
  ]);

  for (const cliName of [...cliNames].sort()) {
    const cliCfg = config.clis?.[cliName];
    if (!cliCfg) {
      cliResults[cliName] = { ok: false, errors: [`未定义的 CLI "${cliName}"`], missingFlags: [] };
      allOk = false;
      continue;
    }

    const fileIssues = checkCmdFilesExist(cliCfg.cmd);
    if (fileIssues.length > 0) {
      cliResults[cliName] = { ok: false, errors: fileIssues, missingFlags: [] };
      allOk = false;
      continue;
    }

    const [cmd, ...prefixArgs] = cliCfg.cmd.map(String);
    const helpArgs = Array.isArray(cliCfg.help_args) && cliCfg.help_args.length > 0
      ? cliCfg.help_args.map(String)
      : ['--help'];

    const helpRes = await runCommandWithTimeout({
      cmd,
      args: [...prefixArgs, ...helpArgs],
      cwd: repoRoot || cwd,
      env: cliCfg.env || {},
      timeoutSec: 20,
    });

    const helpText = `${helpRes.stdout}\n${helpRes.stderr}`;
    const expectedFlags = collectExpectedFlags(cliName, cliCfg, config.executors);
    const missingFlags = [];
    for (const flag of expectedFlags) {
      // 按边界匹配 flag（避免 -p 误匹配 --prompt 之外的单词中间字符）
      const escaped = flag.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
      const re = new RegExp(`(^|[\\s,(\\[/])${escaped}(?=$|[\\s,\\])=<])`, 'm');
      if (!re.test(helpText)) {
        missingFlags.push(flag);
      }
    }

    const errors = [];
    if (helpRes.timedOut) errors.push('--help 超时');
    else if (helpRes.exitCode !== 0 && !helpText.trim()) errors.push(`--help 退出码 ${helpRes.exitCode}`);
    if (missingFlags.length > 0) errors.push(`--help 中未找到配置参数: ${missingFlags.join(', ')}`);

    const ok = errors.length === 0;
    if (!ok) allOk = false;

    let fingerprint = null;
    if (cliName === 'zcode' && ok) {
      const currentFp = await collectZCodeFingerprint({
        cmdArray: cliCfg.cmd,
        env: cliCfg.env || {},
        cwd: repoRoot || cwd,
      });
      const verifiedBaseline = readVerifiedZCodeFingerprint();
      fingerprint = compareZCodeFingerprint(currentFp, verifiedBaseline);
    }

    cliResults[cliName] = {
      ok,
      cmd: cliCfg.cmd,
      helpArgs,
      supportsResume: cliCfg.supports_resume !== false && Array.isArray(cliCfg.resume_args) && cliCfg.resume_args.length > 0,
      checkedFlags: expectedFlags,
      missingFlags,
      errors,
      ...(fingerprint ? { fingerprint } : {}),
    };
  }

  const executorsSummary = executorEntries.map(([name, cfg]) => {
    const cliOk = Boolean(cliResults[cfg.cli]?.ok);
    const cliCfg = config.clis?.[cfg.cli] || {};
    let modelNote = null;
    let credOk = true;
    let credReason = null;

    if (cfg.zcode_model?.providerId && cfg.zcode_model?.modelId) {
      const rl = cfg.zcode_model.reasoningLevel ? ` (reasoning=${cfg.zcode_model.reasoningLevel})` : '';
      modelNote = `${cfg.zcode_model.providerId}/${cfg.zcode_model.modelId}${rl}`;
      const mergedEnv = { ...(cliCfg.env || {}), ...(cfg.env || {}) };
      const cred = checkZCodeAccountCredentialReady({
        providerId: cfg.zcode_model.providerId,
        env: mergedEnv,
      });
      credOk = cred.ok;
      if (!cred.ok) {
        credReason = cred.reason;
        allOk = false;
      }
    }

    return {
      name,
      cli: cfg.cli,
      args: cfg.args || [],
      zcodeModel: modelNote,
      onQuotaFallback: cfg.on_quota_fallback || null,
      ok: cliOk && credOk,
      credentialError: credReason,
    };
  });

  if (executorEntries.length === 0) {
    allOk = false;
  }

  const report = {
    ok: allOk,
    sources: config.sources,
    max_retries: config.max_retries,
    executors: executorsSummary,
    clis: cliResults,
  };

  if (options.json) {
    process.stdout.write(`${JSON.stringify(report, null, 2)}\n`);
  } else {
    const lines = ['# amr doctor'];
    lines.push(`Config global : ${config.sources.global || '(not found)'}`);
    lines.push(`Config repo   : ${config.sources.repo || '(none)'}`);
    lines.push(`max_retries   : ${config.max_retries}`);
    lines.push('');
    lines.push('## Executors');
    if (executorsSummary.length === 0) {
      lines.push('  (未配置任何档位，请创建 ~/.amr/executors.yaml 或仓库 .amr.yaml)');
    } else {
      for (const ex of executorsSummary) {
        const mark = ex.ok ? 'OK' : 'FAIL';
        const argsText = ex.args.length > 0 ? ` args=[${ex.args.join(' ')}]` : '';
        const modelText = ex.zcodeModel ? ` model=${ex.zcodeModel}` : '';
        const fbText = ex.onQuotaFallback ? ` fallback=${ex.onQuotaFallback}` : '';
        lines.push(`  [${mark}] ${ex.name} -> cli=${ex.cli}${argsText}${modelText}${fbText}`);
        if (ex.credentialError) {
          lines.push(`       WARN/ERROR: ${ex.credentialError}`);
        }
      }
    }
    lines.push('');
    lines.push('## CLI Contract Checks');
    for (const [cliName, res] of Object.entries(cliResults)) {
      const mark = res.ok ? 'OK' : 'FAIL';
      lines.push(
        `  [${mark}] ${cliName} (resume=${res.supportsResume ? 'yes' : 'no'}, flags=[${(res.checkedFlags || []).join(', ')}])`
      );
      for (const err of res.errors || []) {
        lines.push(`       ERROR: ${err}`);
      }
      if (res.fingerprint) {
        if (res.fingerprint.status === 'OK') {
          lines.push(`       fingerprint: OK (${res.fingerprint.reason})`);
        } else {
          lines.push(`       WARN: ${res.fingerprint.reason}`);
        }
      }
    }
    process.stdout.write(`${lines.join('\n')}\n`);
  }

  return allOk ? EXIT_OK : EXIT_ERROR;
}
