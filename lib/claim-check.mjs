import { capabilities } from './providers.mjs';
// Compare what a worker says it did with what Peyton itself recorded.
// A worker's summary is a claim; the activity ledger and file snapshots are evidence.
export const claimCheckVersion = 'claim-check-v5';
const RECORDED_COMMAND_LIMIT = 2000;
const LEDGER_COMMANDS = 400,
  LEDGER_FILES = 1000;

export const evidenceSchema = {
  type: 'object',
  additionalProperties: false,
  required: ['criteria', 'commandsRun', 'filesChanged'],
  properties: {
    criteria: {
      type: 'array',
      items: {
        type: 'object',
        additionalProperties: false,
        required: ['id', 'status', 'evidence'],
        properties: {
          id: { type: 'string' },
          status: { type: 'string', enum: ['met', 'not_met', 'not_checked'] },
          evidence: { type: 'string' }
        }
      }
    },
    commandsRun: {
      type: 'array',
      items: {
        type: 'object',
        additionalProperties: false,
        required: ['command', 'exitCode'],
        properties: {
          command: { type: 'string' },
          exitCode: { type: 'integer' }
        }
      }
    },
    filesChanged: { type: 'array', items: { type: 'string' } }
  }
};

const plain = value => value && typeof value === 'object' && !Array.isArray(value);
const short = (value, limit) => typeof value === 'string' && value.trim() && value.length <= limit;

// Older adapters and text-only providers may omit evidence. Treat absence as "no claims".
export const MAX_CLAIMED_COMMANDS = 60;
export function normalizeEvidence(value) {
  if (value === undefined || value === null) return { criteria: [], commandsRun: [], filesChanged: [] };
  if (!plain(value)) throw Error('Worker returned invalid evidence.');
  const criteria = value.criteria ?? [],
    commandsRun = value.commandsRun ?? [],
    filesChanged = value.filesChanged ?? [];
  if (
    !Array.isArray(criteria) ||
    criteria.length > 40 ||
    !criteria.every(
      c =>
        plain(c) &&
        short(c.id, 100) &&
        ['met', 'not_met', 'not_checked'].includes(c.status) &&
        typeof c.evidence === 'string' &&
        c.evidence.length <= 4000
    )
  )
    throw Error('Worker returned invalid acceptance evidence.');
  // Long inline scripts are real commands: keep their start (the claim check matches on it) instead of rejecting the result.
  // A long run can report more commands than Peyton checks: check the first ones and say how many were left out,
  // rather than discarding finished work (Gmail run L34).
  if (!Array.isArray(commandsRun)) throw Error('Worker returned an invalid command list.');
  const checked = commandsRun.slice(0, MAX_CLAIMED_COMMANDS);
  if (!checked.every(c => plain(c) && short(c.command, 100000) && Number.isSafeInteger(c.exitCode)))
    throw Error('Worker returned an invalid command list.');
  if (!Array.isArray(filesChanged) || filesChanged.length > 200 || !filesChanged.every(path => short(path, 2000)))
    throw Error('Worker returned an invalid changed-file list.');
  return {
    criteria: criteria.map(({ id, status, evidence }) => ({ id: id.trim(), status, evidence })),
    ...(commandsRun.length > checked.length ? { omittedCommands: commandsRun.length - checked.length } : {}),
    commandsRun: checked.map(({ command, exitCode }) =>
      command.length > RECORDED_COMMAND_LIMIT
        ? { command: command.slice(0, RECORDED_COMMAND_LIMIT), exitCode, truncated: true }
        : { command, exitCode }
    ),
    filesChanged: [...new Set(filesChanged.map(path => path.trim()))]
  };
}

// Record finished commands and reported file changes for the whole run.
// The run's display event window is bounded; this ledger is what claims are checked against.
export function recordActivity(ledger, event) {
  const next = ledger ?? { commands: [], files: [], truncated: false };
  if (event?.type === 'command_execution' && Number.isInteger(event.exitCode)) {
    if (next.commands.length >= LEDGER_COMMANDS) next.truncated = true;
    else
      next.commands.push({
        command: String(event.text ?? '').slice(0, RECORDED_COMMAND_LIMIT),
        exitCode: event.exitCode
      });
  }
  if (event?.type === 'file_change' && Array.isArray(event.changes))
    for (const change of event.changes) {
      if (typeof change?.path !== 'string' || next.files.includes(change.path)) continue;
      if (next.files.length >= LEDGER_FILES) {
        next.truncated = true;
        break;
      }
      next.files.push(change.path);
    }
  return next;
}

// The first shell word of `text`, unquoted the way sh/bash/zsh would: adjacent
// '...', "..." and bare segments join into one word, so zsh's '"'"' style of
// embedding a single quote reads back as the command that ran.
export function firstShellWord(text) {
  let word = '',
    i = 0;
  while (i < text.length && !/\s/.test(text[i])) {
    const char = text[i];
    if (char === "'") {
      const end = text.indexOf("'", i + 1);
      if (end < 0) return null;
      word += text.slice(i + 1, end);
      i = end + 1;
    } else if (char === '"') {
      i++;
      while (i < text.length && text[i] !== '"') {
        if (text[i] === '\\' && '\\"$`\n'.includes(text[i + 1] ?? '')) {
          if (text[i + 1] !== '\n') word += text[i + 1];
          i += 2;
        } else word += text[i++];
      }
      if (i >= text.length) return null;
      i++;
    } else if (char === '\\') {
      word += text[i + 1] ?? '';
      i += 2;
    } else word += text[i++];
  }
  return word;
}
// Codex records commands wrapped in the login shell (`/bin/zsh -lc "…"`); workers report the inner command. Undo only the
// wrapper's own quoting: inside double quotes the shell escapes \\ \" \$ and \`, inside single quotes it writes ' as '\''.
// Backslashes that belong to the command itself (a \n inside a node -e string) stay on both sides.
// The argument is unquoted as one shell word, so concatenated segments such as zsh's '"'%s'"' read back correctly.
// A command cut at the ledger limit has unbalanced quotes; then only the outer quotes and their escapes are undone.
const unwrapShell = value => {
  const match = /^\s*(?:\S*\/)?(?:ba|z|da)?sh\s+-l?c\s+([\s\S]*)$/.exec(value);
  if (!match) return value;
  const inner = match[1].trim();
  if (!inner.startsWith('"') && !inner.startsWith("'")) return inner;
  const word = firstShellWord(inner);
  if (word !== null) return word;
  if (inner.startsWith('"'))
    return inner
      .replace(/^"/, '')
      .replace(/"$/, '')
      .replace(/\\([\\"$`])/g, '$1');
  return inner.replace(/^'/, '').replace(/'$/, '').replaceAll("'\\''", "'");
};
export const commandText = value =>
  unwrapShell(String(value)).replace(/["'`]/g, '').replace(/\s+/g, ' ').trim().toLowerCase();
const commandMatches = (wanted, entry) => {
  const seen = commandText(entry.command);
  if (seen.includes(wanted)) return true;
  // Both sides cut at the limit: the shorter start must match.
  if (wanted.length > 200 && seen.length > 200 && (seen.startsWith(wanted) || wanted.startsWith(seen))) return true;
  // A recorded command cut at the ledger limit still matches a claim that starts the same way.
  return String(entry.command).length >= RECORDED_COMMAND_LIMIT && wanted.startsWith(seen.slice(0, -20));
};
const pathText = value => String(value).replace(/^\.\//, '').trim();
const matches = (claimed, path) => {
  const a = pathText(claimed),
    b = pathText(path);
  return a === b || b.endsWith('/' + a) || a.endsWith('/' + b);
};

// Returns failures (claims contradicted by recorded activity) and warnings (claims Peyton could not confirm).
export function checkClaims({ result, ledger, artifacts = [], provider, allowEdits }) {
  const evidence = result.evidence ?? { criteria: [], commandsRun: [], filesChanged: [] };
  const failures = [],
    warnings = [];
  const commands = ledger?.commands ?? [];
  const { commandLog, localFiles } = capabilities(provider);
  if (!localFiles || !allowEdits) {
    // Text-only and read-only runs cannot execute project commands or change files through Peyton.
    if (!commandLog && evidence.commandsRun.length)
      failures.push(`Claimed ${evidence.commandsRun.length} command run(s), but this provider has no command tool.`);
    if (!allowEdits && evidence.filesChanged.length)
      failures.push(
        `Claimed changed files (${evidence.filesChanged.slice(0, 3).join(', ')}), but the run was read-only.`
      );
  }
  // For each command claim that failed, what was compared and the nearest
  // recorded commands, so a mismatch on a long script can be diagnosed later.
  const mismatches = [];
  const shown = command => (command.length > 500 ? command.slice(0, 500) + '…' : command);
  if (commandLog)
    for (const claim of evidence.commandsRun) {
      const wanted = commandText(claim.command);
      const seen = commands.filter(entry => commandMatches(wanted, entry));
      if (!seen.length) {
        if (ledger?.truncated)
          warnings.push(`Could not confirm "${shown(claim.command)}": the activity log reached its limit.`);
        else {
          failures.push(`Claimed "${shown(claim.command)}" ran, but Peyton recorded no such command.`);
          mismatches.push(mismatch(claim, wanted, nearest(wanted, commands)));
        }
      } else if (!seen.some(entry => entry.exitCode === claim.exitCode)) {
        failures.push(
          `Claimed "${shown(claim.command)}" exited ${claim.exitCode}, but Peyton recorded exit ${seen.map(entry => entry.exitCode).join(', ')}.`
        );
        mismatches.push(mismatch(claim, wanted, seen.slice(0, 3)));
      }
    }
  if (evidence.omittedCommands)
    warnings.push(
      `The worker reported ${evidence.commandsRun.length + evidence.omittedCommands} commands; Peyton checked the first ${evidence.commandsRun.length} and did not check the other ${evidence.omittedCommands}.`
    );
  if (localFiles && allowEdits) {
    const known = [
      ...(ledger?.files ?? []),
      ...artifacts.filter(a => a.kind === 'file' || a.kind === 'diff').map(a => a.path)
    ];
    for (const path of evidence.filesChanged)
      if (!known.some(other => matches(path, other)))
        warnings.push(`Claimed change to ${path.slice(0, 200)} was not seen in Peyton's file snapshot.`);
  }
  if (result.outcome === 'completed') {
    const unmet = evidence.criteria.filter(c => c.status === 'not_met');
    if (unmet.length)
      failures.push(`Reported completion while acceptance criteria ${unmet.map(c => c.id).join(', ')} are not met.`);
  }
  return {
    version: claimCheckVersion,
    passed: failures.length === 0,
    failures: failures.slice(0, 20),
    warnings: warnings.slice(0, 20),
    claimed: {
      criteria: evidence.criteria.length,
      commands: evidence.commandsRun.length,
      files: evidence.filesChanged.length
    },
    recorded: { commands: commands.length, files: ledger?.files?.length ?? 0, truncated: Boolean(ledger?.truncated) },
    ...(mismatches.length ? { mismatches: mismatches.slice(0, 5) } : {})
  };
}
const mismatch = (claim, wanted, closest) => ({
  claimed: String(claim.command).slice(0, 4000),
  claimedExit: claim.exitCode,
  compared: wanted.slice(0, 4000),
  closest: closest.map(entry => ({
    command: String(entry.command).slice(0, 4000),
    compared: commandText(entry.command).slice(0, 4000),
    exitCode: entry.exitCode
  }))
});
// Recorded commands sharing the longest normalized prefix with the claim.
function nearest(wanted, commands) {
  const shared = text => {
    let n = 0;
    while (n < text.length && n < wanted.length && text[n] === wanted[n]) n++;
    return n;
  };
  return commands
    .map(entry => ({ entry, score: shared(commandText(entry.command)) }))
    .filter(item => item.score > 0)
    .sort((a, b) => b.score - a.score)
    .slice(0, 3)
    .map(item => item.entry);
}
