#!/usr/bin/env node
import { AmrError, EXIT_ERROR, EXIT_OK, EXIT_VALIDATION } from '../src/errors.js';
import { cmdRun } from '../src/commands/run.js';
import { cmdRetry } from '../src/commands/retry.js';
import { cmdReport } from '../src/commands/report.js';
import { cmdMerge } from '../src/commands/merge.js';
import { cmdDiscard } from '../src/commands/discard.js';
import { cmdStatus } from '../src/commands/status.js';
import { cmdWatch } from '../src/commands/watch.js';
import { cmdDoctor } from '../src/commands/doctor.js';

const USAGE = `amr (Antigravity Multi-agent Runner)

Usage:
  amr run --spec <path>
  amr retry <id> --feedback <file> [--executor <name>]
  amr report <id> [--diff [path...]] [--max-bytes <n>] [--json]
  amr merge <id> [--ack-gate <reason>] [--force]
  amr discard <id> --yes
  amr status [--json]
  amr watch <id> [--follow] [--json]
  amr doctor [--probe start-plan] [--json]

Exit codes:
  0   Success
  2   Validation or preflight check failed (executor not started)
  3   Guardrail check failed
  4   Quota exhausted / rate limited (paused, worktree preserved)
  124 Timed out
  1   Other error
`;

function parseCliArgs(argv) {
  const positionals = [];
  const options = {};
  let collectingDiffPaths = false;

  for (let i = 0; i < argv.length; i++) {
    const tok = argv[i];
    if (tok === '--') {
      positionals.push(...argv.slice(i + 1));
      break;
    }

    if (tok === '--help' || tok === '-h') {
      options.help = true;
      collectingDiffPaths = false;
    } else if (tok === '--json') {
      options.json = true;
      collectingDiffPaths = false;
    } else if (tok === '--force') {
      options.force = true;
      collectingDiffPaths = false;
    } else if (tok === '--yes') {
      options.yes = true;
      collectingDiffPaths = false;
    } else if (tok === '--follow' || tok === '-f') {
      options.follow = true;
      collectingDiffPaths = false;
    } else if (tok === '--diff') {
      options.diff = true;
      options.diffPaths = options.diffPaths || [];
      collectingDiffPaths = true;
    } else if (
      tok === '--spec' ||
      tok === '--feedback' ||
      tok === '--executor' ||
      tok === '--max-bytes' ||
      tok === '--probe' ||
      tok === '--ack-gate'
    ) {
      collectingDiffPaths = false;
      const key = tok === '--max-bytes' ? 'maxBytes' : tok === '--ack-gate' ? 'ackGate' : tok.slice(2);
      const next = argv[i + 1];
      if (next === undefined || next.startsWith('--')) {
        throw new AmrError(`选项 ${tok} 缺少参数值`, EXIT_VALIDATION);
      }
      options[key] = key === 'maxBytes' ? Number.parseInt(next, 10) : next;
      i++;
    } else if (tok.startsWith('--') && tok.includes('=')) {
      collectingDiffPaths = false;
      const eq = tok.indexOf('=');
      const rawKey = tok.slice(2, eq);
      const val = tok.slice(eq + 1);
      const key = rawKey === 'max-bytes' ? 'maxBytes' : rawKey === 'ack-gate' ? 'ackGate' : rawKey;
      options[key] = key === 'maxBytes' ? Number.parseInt(val, 10) : val;
    } else if (tok.startsWith('-')) {
      throw new AmrError(`未知选项: ${tok}`, EXIT_VALIDATION);
    } else if (collectingDiffPaths) {
      options.diffPaths.push(tok);
    } else {
      positionals.push(tok);
    }
  }

  return { positionals, options };
}

async function main() {
  const argv = process.argv.slice(2);
  if (argv.length === 0 || argv[0] === '--help' || argv[0] === '-h') {
    process.stdout.write(USAGE);
    process.exit(EXIT_OK);
  }

  const subcommand = argv[0];
  const { positionals, options } = parseCliArgs(argv.slice(1));
  if (options.help) {
    process.stdout.write(USAGE);
    process.exit(EXIT_OK);
  }

  let code = EXIT_OK;
  switch (subcommand) {
    case 'run':
      code = await cmdRun(options);
      break;
    case 'retry':
      code = await cmdRetry(positionals[0], options);
      break;
    case 'report':
      code = await cmdReport(positionals[0], options);
      break;
    case 'merge':
      code = await cmdMerge(positionals[0], options);
      break;
    case 'discard':
      code = await cmdDiscard(positionals[0], options);
      break;
    case 'status':
      code = await cmdStatus(options);
      break;
    case 'watch':
      code = await cmdWatch(positionals[0], options);
      break;
    case 'doctor':
      code = await cmdDoctor(options);
      break;
    default:
      throw new AmrError(`未知子命令: "${subcommand}"\n\n${USAGE}`, EXIT_VALIDATION);
  }

  process.exit(code);
}

main().catch((err) => {
  if (err instanceof AmrError) {
    process.stderr.write(`[amr] ${err.message}\n`);
    process.exit(err.exitCode);
  }
  process.stderr.write(`[amr] 未预期错误: ${err?.stack || err}\n`);
  process.exit(EXIT_ERROR);
});
