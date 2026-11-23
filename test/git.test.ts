import assert from 'node:assert/strict';
import { mkdtemp, mkdir, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { collectGitChanges, runLocalCommand, setTransport, type RunResult } from '../src/index.ts';

test('collects staged, unstaged, and untracked paths relative to the requested directory', async (t) => {
  const root = await mkdtemp(join(tmpdir(), 'pi-helper-core-git-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const git = async (...args: string[]) => {
    const result = await runLocalCommand('git', args, { cwd: root, timeoutMs: 5000 });
    assert.equal(result.code, 0, result.stderr);
  };
  await git('init', '-q');
  const subdir = join(root, 'nested');
  await mkdir(subdir);
  await writeFile(join(subdir, 'unstaged.txt'), 'original');
  await git('add', 'nested/unstaged.txt');
  await git(
    '-c',
    'user.name=Fixture',
    '-c',
    'user.email=fixture@example.invalid',
    'commit',
    '-qm',
    'fixture',
  );
  await writeFile(join(subdir, 'unstaged.txt'), 'changed');
  await writeFile(join(subdir, 'staged file.txt'), '');
  await git('add', 'nested/staged file.txt');
  const untracked = process.platform === 'win32' ? 'untracked file.txt' : 'untracked\n한.txt';
  await writeFile(join(subdir, untracked), '');
  await writeFile(join(root, 'outside.txt'), '');

  const changes = await collectGitChanges(subdir);
  assert.deepEqual(changes, {
    ok: true,
    paths: ['staged file.txt', 'unstaged.txt', untracked],
  });
});

test('does not treat failed, incomplete, or cancelled Git evidence as a clean worktree', async (t) => {
  let status: Partial<RunResult> = {};
  setTransport({
    id: 'git-test',
    mapCwd: (cwd) => cwd,
    async exec(spec) {
      const isStatus = spec.args.includes('status');
      return {
        code: 0,
        stdout: isStatus ? '' : '\n',
        stderr: '',
        timedOut: false,
        cancelled: false,
        truncated: false,
        durationMs: 0,
        ...(isStatus ? status : {}),
      };
    },
  });
  t.after(() => setTransport(null));
  assert.deepEqual(await collectGitChanges('/project'), { ok: true, paths: [] });
  for (const [result, reason] of [
    [{ code: 128 }, 'failed'],
    [{ stdout: '?? incomplete' }, 'failed'],
    [{ truncated: true }, 'truncated'],
    [{ stdioHeldOpen: true }, 'truncated'],
    [{ timedOut: true }, 'timed_out'],
    [{ cancelled: true }, 'cancelled'],
  ] as const) {
    status = result;
    assert.deepEqual(await collectGitChanges('/project'), { ok: false, reason });
  }
});
