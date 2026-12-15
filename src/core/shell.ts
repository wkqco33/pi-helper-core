/**
 * Quote-aware shell lexer for risk classification.
 *
 * Splitting a command on `;|&\n` with a regex cannot tell a real separator from
 * one inside a quoted argument, and a command substitution hides a second
 * command in the middle of an argument. The lexer keeps quoting as data, splits
 * only on top-level control operators, and extracts command substitutions so
 * every command is classified on its own.
 */

export interface ShellToken {
  /** The value the shell passes as one argument, with quotes removed. */
  value: string;
  /** True when any part of the token came from a quoted string. */
  quoted: boolean;
}

export interface ShellSegment {
  /** Original segment text, trimmed, quotes preserved. */
  raw: string;
  tokens: ShellToken[];
  /** Command substitutions found in this segment, ready to classify recursively. */
  substitutions: string[];
}

export interface ParsedShell {
  segments: ShellSegment[];
  /**
   * The command with quoted strings and command substitutions replaced by `''`.
   * Control operators inside them disappear with the content, so a string like
   * `echo "a; b"` does not look like two commands.
   */
  masked: string;
}

interface SubstitutionResult {
  inner: string;
  /** Index just past the closing delimiter. */
  end: number;
}

function readDollarSubstitution(source: string, start: number): SubstitutionResult | undefined {
  let depth = 1;
  let index = start;
  while (index < source.length) {
    const char = source[index];
    if (char === '\\') {
      index += 2;
      continue;
    }
    if (char === "'") {
      index += 1;
      while (index < source.length && source[index] !== "'") index += 1;
      if (index < source.length) index += 1;
      continue;
    }
    if (char === '"') {
      index += 1;
      while (index < source.length && source[index] !== '"') {
        if (source[index] === '\\') index += 1;
        index += 1;
      }
      if (index < source.length) index += 1;
      continue;
    }
    if (char === '`') {
      index += 1;
      while (index < source.length && source[index] !== '`') {
        if (source[index] === '\\') index += 1;
        index += 1;
      }
      if (index < source.length) index += 1;
      continue;
    }
    if (char === '(') {
      depth += 1;
      index += 1;
      continue;
    }
    if (char === ')') {
      depth -= 1;
      if (depth === 0) return { inner: source.slice(start, index), end: index + 1 };
      index += 1;
      continue;
    }
    index += 1;
  }
  return undefined;
}

function readBacktick(source: string, start: number): SubstitutionResult | undefined {
  let inner = '';
  let index = start;
  while (index < source.length) {
    const char = source[index];
    if (char === '\\' && index + 1 < source.length) {
      const next = source[index + 1];
      if (next === '`' || next === '\\' || next === '$') {
        inner += next;
        index += 2;
        continue;
      }
    }
    if (char === '`') return { inner, end: index + 1 };
    inner += char;
    index += 1;
  }
  return undefined;
}

/** True when the character at `index` starts a top-level control operator. */
function operatorAt(source: string, index: number): string | undefined {
  const char = source[index];
  if (char === ';' || char === '\n') return char;
  if (char === '&' && source[index + 1] === '&') return '&&';
  if (char === '|') return source[index + 1] === '|' ? '||' : '|';
  return undefined;
}

export function parseShell(command: string): ParsedShell {
  const segments: ShellSegment[] = [];
  const tokens: ShellToken[] = [];
  const substitutions: string[] = [];
  let masked = '';

  let value = '';
  let quoted = false;
  let hasToken = false;
  let segmentStart = 0;

  const appendValue = (text: string): void => {
    value += text;
    hasToken = true;
  };

  const flushToken = (): void => {
    if (!hasToken) return;
    tokens.push({ value, quoted });
    value = '';
    quoted = false;
    hasToken = false;
  };

  const flushSegment = (end: number): void => {
    flushToken();
    const raw = command.slice(segmentStart, end).trim();
    if (tokens.length > 0 || substitutions.length > 0) {
      segments.push({ raw, tokens: [...tokens], substitutions: [...substitutions] });
      tokens.length = 0;
      substitutions.length = 0;
    } else if (raw.length > 0) {
      segments.push({ raw, tokens: [], substitutions: [] });
    }
  };

  let index = 0;
  while (index < command.length) {
    const char = command[index];

    if (char === '\\' && index + 1 < command.length) {
      appendValue(command[index + 1]);
      masked += '_';
      index += 2;
      continue;
    }

    if (char === "'") {
      let cursor = index + 1;
      let inner = '';
      while (cursor < command.length && command[cursor] !== "'") {
        inner += command[cursor];
        cursor += 1;
      }
      appendValue(inner);
      quoted = true;
      hasToken = true;
      masked += "''";
      index = cursor < command.length ? cursor + 1 : cursor;
      continue;
    }

    if (char === '"') {
      hasToken = true;
      quoted = true;
      let cursor = index + 1;
      let inner = '';
      while (cursor < command.length && command[cursor] !== '"') {
        const current = command[cursor];
        if (current === '\\' && cursor + 1 < command.length) {
          const next = command[cursor + 1];
          if (next === '"' || next === '\\' || next === '$' || next === '`' || next === '\n') {
            inner += next;
            cursor += 2;
            continue;
          }
        }
        if (current === '$' && command[cursor + 1] === '(') {
          const substitution = readDollarSubstitution(command, cursor + 2);
          if (substitution) {
            substitutions.push(substitution.inner);
            cursor = substitution.end;
            continue;
          }
        }
        if (current === '`') {
          const substitution = readBacktick(command, cursor + 1);
          if (substitution) {
            substitutions.push(substitution.inner);
            cursor = substitution.end;
            continue;
          }
        }
        inner += current;
        cursor += 1;
      }
      value += inner;
      masked += "''";
      index = cursor < command.length ? cursor + 1 : cursor;
      continue;
    }

    if (char === '$' && command[index + 1] === '(') {
      const substitution = readDollarSubstitution(command, index + 2);
      if (substitution) {
        substitutions.push(substitution.inner);
        masked += "''";
        index = substitution.end;
        continue;
      }
    }

    if (char === '`') {
      const substitution = readBacktick(command, index + 1);
      if (substitution) {
        substitutions.push(substitution.inner);
        masked += "''";
        index = substitution.end;
        continue;
      }
    }

    const operator = operatorAt(command, index);
    if (operator) {
      flushSegment(index);
      masked += ` ${operator} `;
      index += operator.length;
      segmentStart = index;
      continue;
    }

    if (/\s/.test(char)) {
      flushToken();
      masked += ' ';
      index += 1;
      continue;
    }

    appendValue(char);
    masked += char;
    index += 1;
  }

  flushSegment(command.length);
  return { segments, masked };
}
