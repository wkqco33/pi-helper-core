import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import { readFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  isSpawnFailure,
  runCommand,
  runLocalCommand,
  DEFAULT_TIMEOUT_MS,
} from '../src/core/runner.ts';
import type { RunResult } from '../src/core/runner.ts';

const NODE = process.execPath;

/**
 * Fails the test instead of hanging the suite when the runner never settles.
 *
 * The pending run is not leaked: the caller kills the descendant in `finally`,
 * which closes stdio and lets the abandoned promise resolve.
 */
async function withWatchdog(promise: Promise<RunResult>, ms: number): Promise<RunResult> {
  let timer: NodeJS.Timeout | undefined;
  try {
    return await Promise.race([
      promise,
      new Promise<never>((_resolve, reject) => {
        timer = setTimeout(() => reject(new Error(`run did not settle within ${ms}ms`)), ms);
      }),
    ]);
  } finally {
    if (timer) clearTimeout(timer);
  }
}

test('a bounded command captures stdout, stderr, and its exit code', async () => {
  const result = await runCommand(
    NODE,
    ['-e', 'process.stdout.write("out"); process.stderr.write("err")'],
    {
      cwd: process.cwd(),
      timeoutMs: 20_000,
    },
  );
  assert.equal(result.code, 0);
  assert.equal(result.stdout, 'out');
  assert.equal(result.stderr, 'err');
  assert.equal(result.timedOut, false);
  assert.equal(result.truncated, false);
  assert.equal(result.stdioHeldOpen, undefined);
  assert.ok(result.durationMs >= 0);
});

test('a non-zero exit code is reported rather than thrown', async () => {
  const result = await runCommand(NODE, ['-e', 'process.exit(3)'], {
    cwd: process.cwd(),
    timeoutMs: 20_000,
  });
  assert.equal(result.code, 3);
  assert.equal(result.timedOut, false);
});

test('output beyond the cap is truncated and flagged', async () => {
  const result = await runCommand(NODE, ['-e', 'process.stdout.write("x".repeat(5000))'], {
    cwd: process.cwd(),
    timeoutMs: 20_000,
    maxBytes: 128,
  });
  assert.equal(result.truncated, true);
  assert.equal(result.stdoutTruncated, true);
  assert.equal(result.stderrTruncated, false);
  assert.ok(result.stdout.length <= 128);
});

test('stdin input is delivered to the child', async () => {
  const result = await runCommand(
    NODE,
    [
      '-e',
      'let data = ""; process.stdin.on("data", (chunk) => { data += chunk; }); process.stdin.on("end", () => process.stdout.write(data));',
    ],
    { cwd: process.cwd(), timeoutMs: 20_000, stdin: 'hello from stdin' },
  );
  assert.equal(result.code, 0);
  assert.equal(result.stdout, 'hello from stdin');
});

test('env entries overlay the process environment instead of replacing it', async () => {
  const result = await runCommand(
    NODE,
    [
      '-e',
      'process.stdout.write(`${process.env.PI_RUNNER_TEST}:${process.env.PATH ? "path" : "nopath"}`)',
    ],
    { cwd: process.cwd(), timeoutMs: 20_000, env: { PI_RUNNER_TEST: '1' } },
  );
  assert.equal(result.stdout, '1:path');
});

test('maxBytes and timeoutMs reject invalid values', async () => {
  for (const maxBytes of [-1, 1.5, Number.NaN]) {
    await assert.rejects(
      runCommand(NODE, ['-e', 'process.exit(0)'], { cwd: process.cwd(), maxBytes }),
      RangeError,
    );
  }
  for (const timeoutMs of [0, -1, Number.NaN, Number.POSITIVE_INFINITY]) {
    await assert.rejects(
      runCommand(NODE, ['-e', 'process.exit(0)'], { cwd: process.cwd(), timeoutMs }),
      RangeError,
    );
  }
  assert.equal(DEFAULT_TIMEOUT_MS, 120_000);
});

test('output decoding preserves a UTF-8 character assembled across writes', async () => {
  const result = await runCommand(
    NODE,
    [
      '-e',
      'const text = Buffer.from("한"); process.stdout.write(text.subarray(0, 1)); setTimeout(() => process.stdout.write(text.subarray(1)), 60)',
    ],
    { cwd: process.cwd(), timeoutMs: 20_000 },
  );
  assert.equal(result.stdout, '한');
  assert.equal(result.truncated, false);
});

test('output clips on a complete UTF-8 boundary and applies the cap to each stream', async () => {
  const result = await runCommand(
    NODE,
    ['-e', 'process.stdout.write("x한"); process.stderr.write("y한")'],
    { cwd: process.cwd(), timeoutMs: 20_000, maxBytes: 3 },
  );
  assert.equal(result.stdout, 'x');
  assert.equal(result.stderr, 'y');
  assert.equal(result.truncated, true);
  assert.equal(result.stdoutTruncated, true);
  assert.equal(result.stderrTruncated, true);
});

test('a command that ran and reported a missing file is not a spawn failure', async () => {
  const result = await runCommand(
    NODE,
    ['-e', 'console.error("fixture not found"); process.exit(1)'],
    {
      cwd: process.cwd(),
      timeoutMs: 20_000,
    },
  );
  assert.equal(result.code, 1);
  assert.equal(isSpawnFailure(result), false);
});

test('a command that exceeds its timeout is terminated and flagged', async () => {
  const result = await runCommand(NODE, ['-e', 'setTimeout(() => {}, 30_000)'], {
    cwd: process.cwd(),
    timeoutMs: 500,
  });
  assert.equal(result.timedOut, true);
  assert.equal(result.code === 0, false);
});

test('an abort signal cancels the run and is distinguished from a timeout', async () => {
  const controller = new AbortController();
  const promise = runCommand(NODE, ['-e', 'setTimeout(() => {}, 30_000)'], {
    cwd: process.cwd(),
    timeoutMs: 30_000,
    signal: controller.signal,
  });
  controller.abort();
  const result = await promise;
  assert.equal(result.cancelled, true);
  assert.equal(result.timedOut, false);
});

test('a missing executable surfaces as a spawn failure, not an exception', async () => {
  const result = await runCommand('definitely-not-installed-xyz', [], {
    cwd: process.cwd(),
    timeoutMs: 20_000,
  });
  assert.notEqual(result.code, 0);
  assert.equal(isSpawnFailure(result), true);
  assert.match(result.stderr, /ENOENT|not found/i);
  // A timeout or a cancellation is not a spawn failure.
  assert.equal(isSpawnFailure({ ...result, timedOut: true }), false);
  assert.equal(isSpawnFailure({ ...result, cancelled: true }), false);
});

/**
 * ssh's `ControlPersist` master is exactly this shape: it calls `setsid()`, so
 * a process-group kill cannot reach it, and it keeps a copy of the caller's
 * stdio. The runner used to wait for `close` (every descriptor closed), which
 * that copy postpones indefinitely.
 */
function detachedHolderScript(pidFile: string): string {
  return [
    `setsid bash -c 'echo $$ > ${pidFile}; trap "" TERM; sleep 30' &`,
    'echo foreground-done',
  ].join('\n');
}

function killHolder(pidFile: string): void {
  let pid: string;
  try {
    pid = readFileSync(pidFile, 'utf8').trim();
  } catch {
    return;
  }
  if (pid === '') return;
  try {
    process.kill(-Number(pid), 'SIGKILL');
  } catch {
    try {
      process.kill(Number(pid), 'SIGKILL');
    } catch {
      /* already gone */
    }
  }
}

const posixOnly = process.platform === 'win32' ? 'POSIX process groups are required' : false;

test(
  'a run settles when a detached descendant holds its stdio after the child exits',
  { skip: posixOnly },
  async () => {
    const dir = await mkdtemp(join(tmpdir(), 'pi-runner-detached-'));
    const pidFile = join(dir, 'holder.pid');
    try {
      const result = await withWatchdog(
        runLocalCommand('bash', ['-c', detachedHolderScript(pidFile)], {
          cwd: dir,
          timeoutMs: 60_000,
        }),
        5_000,
      );
      assert.equal(result.code, 0);
      assert.equal(result.timedOut, false);
      assert.equal(result.stdout.includes('foreground-done'), true);
      // The report came from the drain deadline, not from stdio EOF.
      assert.equal(result.stdioHeldOpen, true);
    } finally {
      killHolder(pidFile);
      await rm(dir, { recursive: true, force: true });
    }
  },
);

test(
  'a timed-out run settles even when a detached descendant holds its stdio',
  { skip: posixOnly },
  async () => {
    const dir = await mkdtemp(join(tmpdir(), 'pi-runner-timeout-'));
    const pidFile = join(dir, 'holder.pid');
    try {
      const started = Date.now();
      // The foreground shell ignores SIGTERM too, so only the escalation to
      // SIGKILL and the hard settle can end this run.
      const script = [
        `setsid bash -c 'echo $$ > ${pidFile}; trap "" TERM; sleep 30' &`,
        `trap '' TERM;`,
        'while :; do sleep 1; done',
      ].join('\n');
      const result = await withWatchdog(
        runLocalCommand('bash', ['-c', script], { cwd: dir, timeoutMs: 300 }),
        8_000,
      );
      assert.equal(result.timedOut, true);
      assert.equal(result.stdioHeldOpen, true);
      assert.ok(Date.now() - started < 8_000);
    } finally {
      killHolder(pidFile);
      await rm(dir, { recursive: true, force: true });
    }
  },
);

test(
  'an aborted run settles even when a detached descendant holds its stdio',
  { skip: posixOnly },
  async () => {
    const dir = await mkdtemp(join(tmpdir(), 'pi-runner-abort-'));
    const pidFile = join(dir, 'holder.pid');
    try {
      const controller = new AbortController();
      const started = Date.now();
      const promise = runLocalCommand(
        'bash',
        [
          '-c',
          `setsid bash -c 'echo $$ > ${pidFile}; sleep 30' & trap '' TERM; while :; do sleep 1; done`,
        ],
        { cwd: dir, timeoutMs: 60_000, signal: controller.signal },
      );
      setTimeout(() => controller.abort(), 200);
      const result = await withWatchdog(promise, 8_000);
      assert.equal(result.cancelled, true);
      assert.equal(result.timedOut, false);
      assert.ok(Date.now() - started < 8_000);
    } finally {
      killHolder(pidFile);
      await rm(dir, { recursive: true, force: true });
    }
  },
);
