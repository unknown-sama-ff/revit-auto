#!/usr/bin/env node
import { pathToFileURL } from 'node:url';
import { runStagedExecution } from './cad-execution-runner.mjs';

const help = `Usage: revit-cad-execute [--input] <artifactDir> [options]
  --dry-run-preview             Preview and cancel plans (default)
  --execute                     Commit reviewed batches in Revit
  --allow-document <path>       Required absolute RVT path for --execute
  --stages <stage,stage,...>     Run selected stages in manifest order
  --resume                      Skip completed batches from the checkpoint
  --modeling-kickoff-id <id>    Operator-approved Revit kickoff for this task
  --modeling-scope <scope>      Same task scope as the operator-approved request
  --recover-structural-copy     Reconcile an exact two-type receipt before preview or resume
  --audit-after | --no-audit-after
  --continue-on-error           Continue after recoverable batch errors
  --json                        Print the structured result
  -h, --help                    Show help
`;

export function parseExecuteCliArgs(argv) {
  const options = { mode: 'dry-run-preview' };
  let explicitMode;
  function input(value) {
    if (options.artifactDir) throw new Error('Specify the artifact directory once.');
    options.artifactDir = value;
  }
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    function value() {
      const next = argv[++i];
      if (!next || next.startsWith('-')) throw new Error(arg + ' requires a value.');
      return next;
    }
    switch (arg) {
      case '-i':
      case '--input': input(value()); break;
      case '--dry-run-preview':
      case '--execute': {
        const mode = arg.slice(2);
        if (explicitMode && explicitMode !== mode) throw new Error('--dry-run-preview and --execute are mutually exclusive.');
        explicitMode = options.mode = mode;
        break;
      }
      case '--allow-document': options.allowDocumentPath = value(); break;
      case '--stages':
        options.stagesFilter = value().split(',').map(stage => stage.trim());
        if (options.stagesFilter.some(stage => !stage)) throw new Error('--stages requires a comma-separated list of stage keys.');
        break;
      case '--modeling-kickoff-id': options.modelingKickoffId = value(); break;
      case '--modeling-scope': options.modelingScope = value(); break;
      case '--resume': options.resume = true; break;
      case '--recover-structural-copy': options.recoverStructuralCopy = true; break;
      case '--audit-after': options.auditAfter = true; break;
      case '--no-audit-after': options.auditAfter = false; break;
      case '--continue-on-error': options.stopOnError = false; break;
      case '--json': options.json = true; break;
      case '-h':
      case '--help': options.help = true; break;
      default:
        if (arg.startsWith('-')) throw new Error('Unknown option: ' + arg);
        input(arg);
    }
  }
  if (!options.help && !options.artifactDir) throw new Error('An artifact directory is required.');
  if (!options.help && options.recoverStructuralCopy && (!options.resume || options.stagesFilter?.length !== 1 || !options.allowDocumentPath?.trim())) {
    throw new Error('--recover-structural-copy requires --resume, exactly one placement stage and --allow-document.');
  }
  if (!options.help && options.mode === 'execute' && !options.allowDocumentPath?.trim()) {
    throw new Error('--execute requires --allow-document.');
  }
  return options;
}

export async function runExecuteCli(argv, io = process, { callRevitImpl } = {}) {
  try {
    const { help: showHelp, json, ...options } = parseExecuteCliArgs(argv);
    if (showHelp) {
      io.stdout.write(help);
      return 0;
    }
    const result = await runStagedExecution({ ...options, callRevitImpl });
    if (json) {
      io.stdout.write(JSON.stringify(result, null, 2) + '\n');
    } else {
      const lines = [
        'CAD staged execution — ' + result.status + ' (' + result.mode + ')',
        'Batches: ' + result.batchesSucceeded + ' succeeded, ' + result.batchesSkipped +
          ' skipped, ' + result.batchesFailed + ' failed / ' + result.batchesTotal + ' selected',
        ...result.batches.map(batch => '  ' + batch.batchId + ' — ' +
          (batch.skipped ? 'skipped (' + batch.status + ')' : batch.status) +
          (batch.error ? ' — ' + batch.error : '')),
        result.error, result.auditError,
        ...(result.auditSummary ? Object.entries(result.auditSummary).map(([key, count]) => '  ' + key + ': ' + (count ?? 'unavailable')) : []),
        ...(result.batches.some(batch => ['committed', 'commit_unverified'].includes(batch.status))
          ? ['Review the model and save manually in Revit with Ctrl + S.'] : []),
        ...(!result.error ? ['Report: ' + result.reportPath] : [])
      ];
      io.stdout.write(lines.filter(Boolean).join('\n') + '\n');
    }
    return result.status === 'completed' ? 0 : 1;
  } catch (error) {
    io.stderr.write(error.message + '\n');
    return 1;
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  process.exitCode = await runExecuteCli(process.argv.slice(2));
}
