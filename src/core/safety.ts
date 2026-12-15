import type { CommandRisk } from './result.ts';
import { parseShell, type ShellSegment, type ShellToken } from './shell.ts';

/**
 * Risk is inferred from the command text, never from a domain name, because no
 * toolchain has a deterministic signal like `cmd_vel`. A compound command
 * inherits the highest risk of its segments so nothing hides behind a safe
 * sibling.
 */

const RISK_ORDER: Record<CommandRisk, number> = { read: 0, mutating: 1, irreversible: 2 };

export interface RiskRule {
  pattern: RegExp;
  risk: Exclude<CommandRisk, 'read'>;
  reason: string;
}

export interface SafetyRules {
  /**
   * Matched only against a command's own option/command text — never against a
   * quoted argument or after `--` — and never able to downgrade a universal
   * irreversible rule. It exists so a read-only flag does not inherit the risk
   * of the command it qualifies (`--check`, `--dry-run`, `--collect-only`).
   */
  safeOverrides: RegExp[];
  patterns: RiskRule[];
}

/**
 * Read-only forms that would otherwise inherit their command's risk.
 * Ecosystem-neutral: these are generic flags, not tool names.
 */
export const UNIVERSAL_SAFE_OVERRIDES: RegExp[] = [
  /\bgit\s+(?:diff|log|status|show|rev-parse|ls-files|cat-file|describe|rev-list)\b/,
  /\bgit\s+branch\s+--show-current\b/,
  // Only flags that describe the command itself (`--check`, `--dry-run`,
  // `--collect-only`) make it read-only. `--frozen`/`--locked`/`--list` merely
  // pin inputs or request a listing, so a state-changing command they qualify
  // (for example `uv sync --frozen`) must keep its adapter-classified risk.
  /(?:^|\s)--(?:check|dry-run|collect-only)\b/,
];

const GIT_READ_ONLY_SUBCOMMANDS = new Set([
  'diff',
  'log',
  'status',
  'show',
  'rev-parse',
  'ls-files',
  'cat-file',
  'describe',
  'rev-list',
]);

const SAFE_FLAG_NAMES = new Set(['--check', '--dry-run', '--collect-only']);

// Options whose following token is a value, not another option. Needed so a
// flag after a `-c` payload (`some-tool -c "..." --check`) is not mistaken for
// an option of the command itself.
const OPTION_VALUE_NAMES = new Set(['-c', '-m', '-o', '--message', '--command', '--output']);

const SHELL_NAMES = new Set(['sh', 'bash', 'zsh', 'dash', 'ksh']);

const WRAPPER_VALUE_OPTIONS: Record<string, ReadonlySet<string>> = {
  sudo: new Set([
    '-u',
    '-g',
    '-h',
    '-p',
    '-C',
    '-T',
    '-r',
    '-t',
    '-U',
    '--user',
    '--group',
    '--host',
    '--prompt',
    '--close-from',
    '--command-timeout',
    '--role',
    '--type',
    '--other-user',
  ]),
  env: new Set(['-u', '-C', '-S', '--unset', '--chdir', '--split-string']),
  nice: new Set(['-n', '--adjustment']),
  ionice: new Set([
    '-c',
    '-n',
    '-p',
    '-P',
    '-u',
    '--class',
    '--classdata',
    '--pid',
    '--pgid',
    '--uid',
  ]),
  xargs: new Set([
    '-I',
    '-L',
    '-n',
    '-P',
    '-s',
    '-E',
    '-a',
    '-d',
    '-e',
    '-i',
    '-l',
    '--max-args',
    '--max-procs',
    '--delimiter',
    '--arg-file',
    '--eof',
    '--replace',
  ]),
  exec: new Set(['-a']),
  time: new Set(['-f', '-o', '--format', '--output']),
  timeout: new Set(['-s', '--signal', '-k', '--kill-after']),
  nohup: new Set(),
  command: new Set(),
};

const GIT_GLOBAL_VALUE_OPTIONS = new Set([
  '-C',
  '-c',
  '--git-dir',
  '--work-tree',
  '--namespace',
  '--super-prefix',
  '--config-env',
  '--attr-source',
  '--exec-path',
]);

/**
 * Risks that do not depend on the ecosystem: repository history, the file
 * system, containers, and databases behave the same everywhere. Anything that
 * names a package manager belongs to the adapter.
 */
const CMD_PREFIX =
  /(?:^\s*|(?<![\w./-])(?:sudo|env|xargs|nohup|time|nice|ionice|command|exec|-exec)\s+(?:-[A-Za-z0-9-]+\s+)*(?:[A-Za-z_][A-Za-z0-9_]*=\S+\s+)*|(?:ba|z|da|k)?sh\s+-[a-zA-Z]*c\s+['"]?\s*)(?:(?:\/usr)?\/s?bin\/)?/;

export const UNIVERSAL_RISK_PATTERNS: RiskRule[] = [
  // Irreversible: cannot be undone by a local revert.
  {
    risk: 'irreversible',
    pattern: new RegExp(
      `${CMD_PREFIX.source}git\\s+push\\b[^&|;]*(?:--force(?:-with-lease)?|(?<![\\w-])-f(?![a-z]))`,
    ),
    reason: 'Force pushing rewrites shared remote history.',
  },
  {
    risk: 'irreversible',
    pattern: new RegExp(`${CMD_PREFIX.source}git\\s+(?:reset\\s+--hard|clean\\b[^&|;]*-[a-z]*f)`),
    reason: 'Hard reset or clean discards uncommitted work permanently.',
  },
  {
    risk: 'irreversible',
    pattern: new RegExp(
      `${CMD_PREFIX.source}rm\\s+(?:-[a-zA-Z]+\\s+|--[a-z-]+\\s+)*(?:-[a-zA-Z]*[rfRF][a-zA-Z]*\\b|--recursive\\b|--force\\b)`,
    ),
    reason: 'Recursive or forced deletion is not recoverable.',
  },
  {
    risk: 'irreversible',
    pattern:
      /^(?:drop|truncate)\s+(?:table|database|schema)\b|^delete\s+from\b(?![^&|;]*\bwhere\b)/i,
    reason: 'Destructive SQL without a narrowing predicate.',
  },
  {
    risk: 'irreversible',
    pattern: new RegExp(`${CMD_PREFIX.source}docker\\s+(?:system|volume|image)\\s+(?:prune|rm)\\b`),
    reason: 'Docker prune removes volumes or images outside the project.',
  },

  // Mutating: recoverable, but changes project, repository, or remote state.
  {
    risk: 'mutating',
    pattern: new RegExp(
      `${CMD_PREFIX.source}git\\s+(?:commit|add|checkout|switch|restore|stash|merge|rebase|push|tag|init|rm|mv)\\b`,
    ),
    reason: 'Changes repository or remote state.',
  },
  {
    risk: 'mutating',
    pattern: new RegExp(`${CMD_PREFIX.source}(?:rm|mv|chmod|chown|truncate)\\b`),
    reason: 'Changes files on disk.',
  },
];

const UNIVERSAL_IRREVERSIBLE = UNIVERSAL_RISK_PATTERNS.filter(
  (entry) => entry.risk === 'irreversible',
);

/**
 * `curl ... | sh` is invisible after segment splitting because the pipe itself
 * is the hazard, so it is matched against the whole command first.
 */
const PIPE_TO_SHELL = /\b(?:curl|wget)\b[^;&\n]*\|\s*(?:sudo\s+)?(?:ba|z|k)?sh\b/;

export interface CommandClassification {
  risk: CommandRisk;
  reasons: { segment: string; risk: CommandRisk; reason: string }[];
}

/** Split a compound command so no segment can hide behind a safe sibling. */
export function splitCommandSegments(command: string): string[] {
  return parseShell(command)
    .segments.map((segment) => segment.raw)
    .filter((segment) => segment.length > 0);
}

interface MergedRules {
  adapterSafeOverrides: RegExp[];
  universalPatterns: RiskRule[];
  adapterPatterns: RiskRule[];
}

function mergeRules(rules?: Partial<SafetyRules>): MergedRules {
  return {
    // Universal safe overrides are checked with token awareness below; only
    // adapter regexes are matched against the option text here.
    adapterSafeOverrides: rules?.safeOverrides ?? [],
    universalPatterns: UNIVERSAL_RISK_PATTERNS,
    adapterPatterns: rules?.patterns ?? [],
  };
}

function basename(value: string): string {
  const slash = value.lastIndexOf('/');
  return slash === -1 ? value : value.slice(slash + 1);
}

/** Index of the real command after leading wrappers (`sudo`, `env`, `xargs`). */
function commandStartIndex(tokens: ShellToken[]): number {
  let index = 0;
  while (index < tokens.length) {
    const value = tokens[index].value;
    if (/^[A-Za-z_][A-Za-z0-9_]*=/.test(value)) {
      index += 1;
      continue;
    }
    const name = basename(value);
    const valueOptions = WRAPPER_VALUE_OPTIONS[name];
    if (!valueOptions) break;
    index += 1;
    while (index < tokens.length) {
      const option = tokens[index].value;
      if (option === '--' || option === '-' || !option.startsWith('-')) break;
      index += 1;
      if (valueOptions.has(option) && index < tokens.length) index += 1;
    }
    if (index < tokens.length && tokens[index].value === '--') index += 1;
    // `timeout` takes a duration before the wrapped command.
    if (name === 'timeout' && index < tokens.length) index += 1;
  }
  return index;
}

interface GitAnalysis {
  tokens: ShellToken[];
  start: number;
  /** Index of the subcommand in `tokens`, or -1 when git has no subcommand. */
  subcommandIndex: number;
}

/**
 * Removes git's global options (`-C repo`, `-c key=value`, `--git-dir=...`) so
 * `git -C repo push --force` is classified like `git push --force`.
 */
function normalizeGit(tokens: ShellToken[], start: number): GitAnalysis {
  if (start >= tokens.length || basename(tokens[start].value) !== 'git') {
    return { tokens, start, subcommandIndex: -1 };
  }
  let index = start + 1;
  while (index < tokens.length) {
    const value = tokens[index].value;
    if (value === '--' || value === '-' || !value.startsWith('-')) break;
    if (GIT_GLOBAL_VALUE_OPTIONS.has(value)) {
      index += 2;
      continue;
    }
    // Flags and attached values (`-C<path>`, `--git-dir=<path>`) take one token.
    index += 1;
  }
  const subcommandIndex = index < tokens.length && tokens[index].value !== '--' ? start + 1 : -1;
  const normalized = [...tokens.slice(0, start + 1), ...tokens.slice(index)];
  return { tokens: normalized, start, subcommandIndex };
}

function isOptionToken(token: ShellToken): boolean {
  return token.value.startsWith('-') && token.value !== '-' && token.value !== '--';
}

/**
 * Token indices that carry command syntax rather than data: the executable,
 * the subcommand words, options, and the value of a known value option. A real
 * option stays visible even when the shell quoted it (`git push "--force"`),
 * while a quoted argument with spaces stays data (`echo "rm -rf /tmp"`).
 */
function syntaxTokenIndices(
  tokens: ShellToken[],
  start: number,
  subcommandIndex: number,
): Set<number> {
  const indices = new Set<number>([start]);
  if (subcommandIndex !== -1) indices.add(subcommandIndex);
  let words = 0;
  let expectOptionValue = false;
  for (let index = start + 1; index < tokens.length; index += 1) {
    const token = tokens[index];
    const value = token.value;
    if (value === '--') break;
    if (expectOptionValue) {
      // A quoted option value is still the real value the command receives.
      indices.add(index);
      expectOptionValue = false;
      continue;
    }
    if (isOptionToken(token)) {
      indices.add(index);
      if (OPTION_VALUE_NAMES.has(value)) expectOptionValue = true;
      continue;
    }
    // The first words after the executable are the command's own subcommand
    // text; a quoted single word is a real argument, not shell data.
    if (words < 2 && (!token.quoted || !/[\s;&|]/.test(value))) {
      indices.add(index);
      words += 1;
    }
  }
  return indices;
}

/**
 * Command text the risk regexes are matched against. Starts at the executable
 * after wrappers and global git options, masks quoted data, and hides
 * everything after `--` so an option-looking argument is not an option.
 */
function commandText(
  tokens: ShellToken[],
  start: number,
  subcommandIndex: number,
  stopAtSeparator: boolean,
): string {
  const syntax = syntaxTokenIndices(tokens, start, subcommandIndex);
  const parts: string[] = [];
  let optionsClosed = false;
  for (let index = start; index < tokens.length; index += 1) {
    const token = tokens[index];
    if (token.value === '--') {
      if (stopAtSeparator) break;
      parts.push(token.value);
      optionsClosed = true;
      continue;
    }
    if (optionsClosed) {
      parts.push("''");
      continue;
    }
    if (!token.quoted || syntax.has(index)) {
      parts.push(index === start ? basename(token.value) : token.value);
    } else {
      parts.push("''");
    }
  }
  return parts.join(' ');
}

function matchText(tokens: ShellToken[], start: number, subcommandIndex: number): string {
  return commandText(tokens, start, subcommandIndex, false);
}

/**
 * Text an adapter's safe override is matched against: quotes masked and nothing
 * after `--` (options, not data).
 */
function safeOptionText(tokens: ShellToken[], start: number, subcommandIndex: number): string {
  return commandText(tokens, start, subcommandIndex, true);
}

function matchesAtCommandStart(pattern: RegExp, text: string): boolean {
  const { lastIndex } = pattern;
  pattern.lastIndex = 0;
  const match = pattern.exec(text);
  pattern.lastIndex = lastIndex;
  return match?.index === 0;
}

/**
 * Safe overrides describe command forms at the command position, while an
 * option-only override (starting with `-`) can match at its option position.
 */
function matchesSafeOverride(pattern: RegExp, text: string): boolean {
  const { lastIndex } = pattern;
  pattern.lastIndex = 0;
  const match = pattern.exec(text);
  pattern.lastIndex = lastIndex;
  if (!match || match.index === undefined) return false;
  return match.index === 0 || match[0].trimStart().startsWith('-');
}

function hasSafeOverrideFlag(tokens: ShellToken[], fromIndex: number): boolean {
  let optionsClosed = false;
  for (let index = fromIndex; index < tokens.length; index += 1) {
    const value = tokens[index].value;
    if (value === '--') return false;
    // `-c payload` and similar options end the command's own option list: the
    // remaining tokens belong to the payload, not to this command.
    if (optionsClosed) continue;
    if (value.startsWith('-') && value !== '-') {
      if (SAFE_FLAG_NAMES.has(value)) return true;
      if (OPTION_VALUE_NAMES.has(value)) {
        index += 1;
        optionsClosed = true;
      }
    }
  }
  return false;
}

function isGitReadOnly(git: GitAnalysis): boolean {
  if (git.subcommandIndex === -1) return false;
  const subcommand = git.tokens[git.subcommandIndex].value;
  if (GIT_READ_ONLY_SUBCOMMANDS.has(subcommand)) return true;
  if (subcommand === 'branch') {
    for (let index = git.subcommandIndex + 1; index < git.tokens.length; index += 1) {
      const value = git.tokens[index].value;
      if (value === '--') return false;
      if (value === '--show-current') return true;
    }
  }
  return false;
}

function shellCommandPayload(tokens: ShellToken[], start: number): string | undefined {
  if (start >= tokens.length || !SHELL_NAMES.has(basename(tokens[start].value))) return undefined;
  for (let index = start + 1; index < tokens.length; index += 1) {
    const token = tokens[index];
    const value = token.value;
    if (value === '--') return undefined;
    if (value === '-' || !value.startsWith('-')) return undefined;
    if (value === '-o' || value === '+o' || value === '--rcfile' || value === '--init-file') {
      index += 1;
      continue;
    }
    if (/^-[a-zA-Z]*c[a-zA-Z]*$/.test(value)) return tokens[index + 1]?.value;
  }
  return undefined;
}

function classifySegment(
  segment: ShellSegment,
  rules: MergedRules,
): { risk: CommandRisk; reason?: string; nested: string[] } {
  const tokens = segment.tokens;
  const nested: string[] = [];
  if (tokens.length === 0) return { risk: 'read', nested };
  const start = commandStartIndex(tokens);
  if (start >= tokens.length) return { risk: 'read', nested };

  const git = normalizeGit(tokens, start);
  const normalized = git.tokens;
  const text = matchText(normalized, git.start, git.subcommandIndex);
  const payload = shellCommandPayload(normalized, git.start);
  if (payload !== undefined) nested.push(payload);

  // Universal irreversible rules always win: no safe flag can downgrade them.
  for (const entry of UNIVERSAL_IRREVERSIBLE) {
    if (entry.pattern.test(text)) return { risk: entry.risk, reason: entry.reason, nested };
  }

  const flagScanStart = git.subcommandIndex === -1 ? git.start + 1 : git.subcommandIndex + 1;
  const safeText = safeOptionText(normalized, git.start, git.subcommandIndex);
  const safeOverride =
    isGitReadOnly(git) ||
    hasSafeOverrideFlag(normalized, flagScanStart) ||
    rules.adapterSafeOverrides.some((pattern) => matchesSafeOverride(pattern, safeText));
  if (safeOverride) return { risk: 'read', nested };

  let risk: CommandRisk = 'read';
  let reason: string | undefined;
  const consider = (entry: RiskRule): void => {
    if (RISK_ORDER[entry.risk] > RISK_ORDER[risk]) {
      risk = entry.risk;
      reason = entry.reason;
    }
  };
  for (const entry of rules.universalPatterns) {
    if (entry.pattern.test(text)) consider(entry);
  }
  for (const entry of rules.adapterPatterns) {
    if (matchesAtCommandStart(entry.pattern, text)) consider(entry);
  }
  return { risk, reason, nested };
}

const MAX_NESTING_DEPTH = 8;

function classifyInternal(
  command: string,
  rules: MergedRules,
  depth: number,
): CommandClassification {
  const parsed = parseShell(command);
  const reasons: CommandClassification['reasons'] = [];
  let risk: CommandRisk = 'read';

  const apply = (segment: string, segmentRisk: CommandRisk, reason?: string): void => {
    if (RISK_ORDER[segmentRisk] > RISK_ORDER[risk]) risk = segmentRisk;
    if (segmentRisk !== 'read' && reason) {
      reasons.push({ segment, risk: segmentRisk, reason });
    }
  };

  const piped = parsed.masked.match(PIPE_TO_SHELL);
  if (piped) {
    apply(piped[0].trim(), 'irreversible', 'Piping a download into a shell runs unreviewed code.');
  }

  for (const segment of parsed.segments) {
    const analysis = classifySegment(segment, rules);
    apply(segment.raw, analysis.risk, analysis.reason);
    if (depth >= MAX_NESTING_DEPTH) continue;
    for (const inner of [...segment.substitutions, ...analysis.nested]) {
      const nested = classifyInternal(inner, rules, depth + 1);
      if (RISK_ORDER[nested.risk] > RISK_ORDER[risk]) risk = nested.risk;
      reasons.push(...nested.reasons);
    }
  }
  return { risk, reasons };
}

/**
 * Classify a shell command by the highest risk of its segments. Used to warn
 * before running something that cannot be undone, and to gate a helper's own
 * state-changing commands behind explicit opt-in.
 *
 * The adapter supplies only the ecosystem-specific rules; the universal ones
 * are always applied, so a new helper cannot forget `git push --force`.
 */
export function classifyCommand(
  command: string,
  rules?: Partial<SafetyRules>,
): CommandClassification {
  return classifyInternal(command, mergeRules(rules), 0);
}

export function isMutatingCommand(command: string, rules?: Partial<SafetyRules>): boolean {
  return classifyCommand(command, rules).risk !== 'read';
}

/** Commands a helper runs itself always carry a known risk class. */
export function riskOf(args: string[], rules?: Partial<SafetyRules>): CommandRisk {
  return classifyCommand(args.join(' '), rules).risk;
}
