import { spawn } from 'node:child_process';
import { StringDecoder } from 'node:string_decoder';
import { getTransport } from './transport.ts';

export interface RunOptions {
  cwd: string;
  env?: NodeJS.ProcessEnv;
  /**
   * Hard deadline for the run. Must be a positive finite number; when omitted
   * the runner still enforces `DEFAULT_TIMEOUT_MS` so no call can hang forever.
   */
  timeoutMs?: number;
  signal?: AbortSignal;
  /** Cap applied to stdout and stderr independently. */
  maxBytes?: number;
  stdin?: string;
  /**
   * How long a stopping child gets between SIGTERM and SIGKILL.
   *
   * A toolchain driver that ignores SIGTERM would otherwise survive its own
   * timeout; the default is short because the caller has already decided this
   * run must end.
   */
  terminationGraceMs?: number;
}

export interface RunResult {
  code: number | null;
  stdout: string;
  stderr: string;
  timedOut: boolean;
  cancelled: boolean;
  truncated: boolean;
  /** True when stdout alone hit `maxBytes`. */
  stdoutTruncated?: boolean;
  /** True when stderr alone hit `maxBytes`. */
  stderrTruncated?: boolean;
  durationMs: number;
  /** OS error code if the executable could not be started. */
  spawnErrorCode?: string;
  /**
   * True when the run ended on a deadline while something still held the stdio
   * pipes (an ssh `ControlPersist` master, for example). Output may be
   * incomplete in this case; `code` is the code observed so far, if any.
   */
  stdioHeldOpen?: boolean;
}

const DEFAULT_TERMINATION_GRACE_MS = 500;
export const DEFAULT_TIMEOUT_MS = 120_000;
const MAX_TIMEOUT_MS = 2_147_483_647;

function resolveTimeoutMs(value: number | undefined): number {
  if (value === undefined) return DEFAULT_TIMEOUT_MS;
  if (!Number.isFinite(value) || value <= 0 || value > MAX_TIMEOUT_MS) {
    throw new RangeError('timeoutMs must be a positive finite number no greater than 2147483647');
  }
  return value;
}

/**
 * How long stdio may stay open after the child itself is gone.
 *
 * `close` fires only when every inherited descriptor is closed. A daemonized
 * grandchild — ssh's `ControlPersist` master is the real-world case — keeps a
 * copy of the child's stdout/stderr long after that child exits, so waiting for
 * `close` alone turns a bounded run into an unbounded one. Data the child wrote
 * is already delivered by the time `exit` arrives, so a short drain is safe.
 */
const STDIO_DRAIN_MS = 200;

function captureOutput(maxBytes: number) {
  const chunks: Buffer[] = [];
  let length = 0;
  let truncated = false;
  return {
    append(chunk: Buffer): void {
      const available = maxBytes - length;
      if (chunk.length > available) truncated = true;
      if (available === 0) return;
      const retained =
        chunk.length <= available ? chunk : Buffer.from(chunk.subarray(0, available));
      chunks.push(retained);
      length += retained.length;
    },
    finish(): { text: string; truncated: boolean } {
      const decoder = new StringDecoder('utf8');
      const bytes = Buffer.concat(chunks, length);
      const text = truncated ? decoder.write(bytes) : decoder.end(bytes);
      // Replacement characters from malformed input can expand its byte count.
      if (Buffer.byteLength(text) > maxBytes) {
        return {
          text: new StringDecoder('utf8').write(Buffer.from(text).subarray(0, maxBytes)),
          truncated: true,
        };
      }
      return { text, truncated };
    },
  };
}

const cancelledBeforeSpawn = (): RunResult => ({
  code: null,
  stdout: '',
  stderr: '',
  timedOut: false,
  cancelled: true,
  truncated: false,
  stdoutTruncated: false,
  stderrTruncated: false,
  durationMs: 0,
});

type Child = ReturnType<typeof spawn>;

/**
 * True while the child's process group still has members.
 *
 * A pid is not reused while it is the id of a live process group, so this check
 * keeps a late SIGKILL from reaching an unrelated group after the child exited.
 */
function groupAlive(child: Child): boolean {
  if (child.pid === undefined) return false;
  if (process.platform === 'win32') return child.exitCode === null;
  try {
    process.kill(-child.pid, 0);
    return true;
  } catch {
    return false;
  }
}

/**
 * Signals the child process group, falling back to the child alone.
 *
 * `detached` makes the child a group leader, so the negative pid reaches the
 * compilers and linkers a toolchain driver spawned. A descendant that called
 * `setsid()` (an ssh master) is deliberately out of reach here; the runner must
 * report the run instead of waiting for such a process to release stdio.
 */
function signalTree(child: Child, signal: NodeJS.Signals): void {
  if (child.pid === undefined) return;
  try {
    if (process.platform !== 'win32') process.kill(-child.pid, signal);
    else child.kill(signal);
  } catch {
    try {
      child.kill(signal);
    } catch {
      /* already gone */
    }
  }
}

/**
 * Single bounded subprocess entry point for every helper.
 *
 * User-supplied paths and package names must always reach the process through
 * `args`, never through a shell string, and every call must stay inside a
 * timeout and an output cap. Killing the whole process group matters because a
 * toolchain driver spawns compilers and linkers that would otherwise survive.
 *
 * This is the only place a transport is consulted: every helper routes through
 * here, so one branch makes all of them remote-capable. The local path below is
 * untouched when no transport is registered.
 */
export async function runCommand(
  executable: string,
  args: string[],
  options: RunOptions,
): Promise<RunResult> {
  if (options.signal?.aborted) return cancelledBeforeSpawn();
  const timeoutMs = resolveTimeoutMs(options.timeoutMs);
  const transport = getTransport();
  if (transport) {
    // `mapCwd` may throw; that rejects the call rather than running the command
    // in a directory the transport cannot represent.
    return transport.exec({
      ...options,
      timeoutMs,
      executable,
      args,
      cwd: transport.mapCwd(options.cwd),
    });
  }
  return runLocalCommand(executable, args, { ...options, timeoutMs });
}

/**
 * Runs a command on this machine, ignoring any registered transport.
 *
 * A transport that shells out needs this: calling `runCommand` from inside a
 * transport would route the transport's own client process back into itself.
 *
 * The deadline is a *hard* bound: after SIGTERM, then SIGKILL, the run reports
 * whatever it collected even if some process outside this process group still
 * holds the stdio pipes. A caller that waits forever for a child that already
 * exited is indistinguishable from a hung tool call.
 */
export async function runLocalCommand(
  executable: string,
  args: string[],
  options: RunOptions,
): Promise<RunResult> {
  if (options.signal?.aborted) return cancelledBeforeSpawn();
  const maxBytes = options.maxBytes ?? 100 * 1024;
  if (!Number.isSafeInteger(maxBytes) || maxBytes < 0) {
    throw new RangeError('maxBytes must be a non-negative safe integer');
  }
  const timeoutMs = resolveTimeoutMs(options.timeoutMs);
  const startedAt = performance.now();
  const child = spawn(executable, args, {
    cwd: options.cwd,
    env: { ...process.env, ...options.env },
    detached: process.platform !== 'win32',
    stdio: ['pipe', 'pipe', 'pipe'],
  });

  const stdout = captureOutput(maxBytes);
  const stderr = captureOutput(maxBytes);
  let timedOut = false;
  let cancelled = false;
  let spawnErrorCode: string | undefined;
  let exitCode: number | null = null;
  let settled = false;
  let escalation: NodeJS.Timeout | undefined;

  const timers = new Set<NodeJS.Timeout>();
  const later = (fn: () => void, ms: number): void => {
    const timer = setTimeout(() => {
      timers.delete(timer);
      fn();
    }, ms);
    timers.add(timer);
  };
  const clearTimers = (): void => {
    for (const timer of timers) clearTimeout(timer);
    timers.clear();
  };

  let resolve!: (result: RunResult) => void;
  const result = new Promise<RunResult>((resolveResult) => {
    resolve = resolveResult;
  });

  const settle = (code: number | null, stdioHeldOpen = false): void => {
    if (settled) return;
    settled = true;
    clearTimers();
    options.signal?.removeEventListener('abort', onAbort);
    // Release this process's ends of the pipes. A copy held by a descendant
    // would otherwise keep the libuv handles — and the event loop — alive for
    // as long as that descendant lives.
    child.stdin.destroy();
    child.stdout?.destroy();
    child.stderr?.destroy();
    const out = stdout.finish();
    const err = stderr.finish();
    resolve({
      code,
      stdout: out.text,
      stderr: err.text,
      timedOut,
      cancelled,
      truncated: out.truncated || err.truncated,
      stdoutTruncated: out.truncated,
      stderrTruncated: err.truncated,
      durationMs: Math.round(performance.now() - startedAt),
      ...(spawnErrorCode === undefined ? {} : { spawnErrorCode }),
      ...(stdioHeldOpen ? { stdioHeldOpen: true } : {}),
    });
  };

  /** Ends the run: SIGTERM, then SIGKILL, then report even without `close`. */
  const stop = (): void => {
    signalTree(child, 'SIGTERM');
    if (escalation !== undefined) return;
    // Deliberately not tracked with the other timers: settling the result must
    // not cancel the kill, because a group member that outlived the child (a
    // compiler, a test binary) has to be stopped as well.
    escalation = setTimeout(() => {
      escalation = undefined;
      // The child may have exited while group members (a compiler, a test
      // binary) survived; only an existing group is worth signalling.
      if (!groupAlive(child)) return;
      signalTree(child, 'SIGKILL');
      if (!settled) later(() => settle(exitCode, true), STDIO_DRAIN_MS);
    }, options.terminationGraceMs ?? DEFAULT_TERMINATION_GRACE_MS);
  };

  const onAbort = (): void => {
    cancelled = true;
    stop();
  };

  // A listener on stdin is required: a child that dies before reading (an ssh
  // client failing authentication, a missing executable) makes `write`/`end`
  // emit EPIPE, and an unhandled stream error would take down the process.
  child.stdin.on('error', () => undefined);
  if (options.stdin !== undefined) child.stdin.write(options.stdin);
  child.stdin.end();

  options.signal?.addEventListener('abort', onAbort, { once: true });

  later(() => {
    timedOut = true;
    stop();
  }, timeoutMs);

  child.once('error', (error) => {
    const errno = (error as NodeJS.ErrnoException).code;
    spawnErrorCode = errno ?? 'UNKNOWN';
    stderr.append(Buffer.from(error.message));
    later(() => settle(null), STDIO_DRAIN_MS);
  });
  child.once('exit', (code) => {
    if (settled) return;
    exitCode = code;
    // The child is gone; do not let a descendant's copy of its stdio decide
    // when this promise resolves.
    later(() => settle(code, true), STDIO_DRAIN_MS);
  });
  child.once('close', (code) => settle(code));

  // Streams can fail after the child is gone (a reset socketpair, a destroyed
  // handle on an already-killed group). An unhandled stream error would crash
  // the process, so these are swallowed; the exit code carries the outcome.
  child.stdout.on('error', () => undefined);
  child.stderr.on('error', () => undefined);
  child.stdout.on('data', (chunk: Buffer) => stdout.append(chunk));
  child.stderr.on('data', (chunk: Buffer) => stderr.append(chunk));

  return result;
}

/** A command failed to start, as indicated by the runner or transport. */
export function isSpawnFailure(result: RunResult): boolean {
  return !result.timedOut && !result.cancelled && result.spawnErrorCode !== undefined;
}
