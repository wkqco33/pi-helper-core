import { spawn } from 'node:child_process';
import { getTransport } from './transport.ts';

export interface RunOptions {
  cwd: string;
  env?: NodeJS.ProcessEnv;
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
  durationMs: number;
  /**
   * True when the run ended on a deadline while something still held the stdio
   * pipes (an ssh `ControlPersist` master, for example). Output may be
   * incomplete in this case; `code` is the code observed so far, if any.
   */
  stdioHeldOpen?: boolean;
}

const DEFAULT_TERMINATION_GRACE_MS = 500;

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

function appendLimited(current: string, chunk: string, maxBytes: number): [string, boolean] {
  const next = current + chunk;
  if (Buffer.byteLength(next, 'utf8') <= maxBytes) return [next, false];
  return [Buffer.from(next, 'utf8').subarray(0, maxBytes).toString('utf8'), true];
}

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
  const transport = getTransport();
  if (transport) {
    // `mapCwd` may throw; that rejects the call rather than running the command
    // in a directory the transport cannot represent.
    return transport.exec({ ...options, executable, args, cwd: transport.mapCwd(options.cwd) });
  }
  return runLocalCommand(executable, args, options);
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
  const maxBytes = options.maxBytes ?? 100 * 1024;
  const startedAt = Date.now();
  const child = spawn(executable, args, {
    cwd: options.cwd,
    env: { ...process.env, ...options.env },
    detached: process.platform !== 'win32',
    stdio: ['pipe', 'pipe', 'pipe'],
  });

  let stdout = '';
  let stderr = '';
  let truncated = false;
  let timedOut = false;
  let cancelled = false;
  let spawnError: Error | undefined;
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
    resolve({
      code,
      stdout,
      stderr,
      timedOut,
      cancelled,
      truncated,
      durationMs: Date.now() - startedAt,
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

  if (options.signal?.aborted === true) onAbort();
  else options.signal?.addEventListener('abort', onAbort, { once: true });

  if (options.timeoutMs) {
    later(() => {
      timedOut = true;
      stop();
    }, options.timeoutMs);
  }

  child.once('error', (error) => {
    // A missing executable arrives here rather than as a rejection, so the
    // message is folded into stderr where a failure diagnosis already looks.
    spawnError = error;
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
  child.stdout.on('data', (chunk: Buffer) => {
    const [next, wasTruncated] = appendLimited(stdout, chunk.toString(), maxBytes);
    stdout = next;
    truncated ||= wasTruncated;
  });
  child.stderr.on('data', (chunk: Buffer) => {
    const [next, wasTruncated] = appendLimited(stderr, chunk.toString(), maxBytes);
    stderr = next;
    truncated ||= wasTruncated;
  });

  const finished = await result;
  if (spawnError) {
    finished.stderr = `${finished.stderr}${finished.stderr ? '\n' : ''}${spawnError.message}`;
  }
  return finished;
}

/** A command failed to start at all, which is an environment problem.
 *
 * Node reports a spawn error through `error` and then closes the child with a
 * negative code, so the exit code alone cannot identify this case; the message
 * is the reliable signal.
 */
export function isSpawnFailure(result: RunResult): boolean {
  return (
    !result.timedOut &&
    !result.cancelled &&
    result.code !== 0 &&
    /ENOENT|EACCES|not found|Failed to spawn|command not found/i.test(result.stderr)
  );
}
