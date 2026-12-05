import assert from 'node:assert/strict';
import { mkdtemp, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { messageOf, readPackageVersion, readTextIfExists, toolText } from '../src/index.ts';

test('toolText mirrors the value into content and details', () => {
  const value = { ok: true };
  const out = toolText(value);
  assert.equal(out.details, value);
  assert.equal(JSON.parse(out.content[0]!.text).ok, true);
});

test('messageOf handles errors and non-errors', () => {
  assert.equal(messageOf(new Error('boom')), 'boom');
  assert.equal(messageOf('plain'), 'plain');
});

test('readTextIfExists is bounded and tolerates missing files', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'core-util-'));
  const file = join(dir, 'a.txt');
  await writeFile(file, 'abcdefgh');
  assert.equal(await readTextIfExists(file, 4), 'abcd');
  assert.equal(await readTextIfExists(join(dir, 'missing')), undefined);
});

test('readPackageVersion reads this package and falls back to 0.0.0', () => {
  assert.match(readPackageVersion(new URL('../package.json', import.meta.url)), /^\d+\.\d+\.\d+/);
  assert.equal(readPackageVersion(new URL('../nope.json', import.meta.url)), '0.0.0');
});
