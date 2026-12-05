import { readFileSync } from 'node:fs';
import { open } from 'node:fs/promises';

/**
 * Every tool returns JSON text plus the same object in `details`, so the UI can
 * render structured results while the model reads a single stable document.
 */
export function toolText(value: unknown): {
  content: { type: 'text'; text: string }[];
  details: unknown;
} {
  return {
    content: [{ type: 'text' as const, text: JSON.stringify(value, null, 2) }],
    details: value,
  };
}

export function messageOf(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

/**
 * Read at most `maxBytes` of a small text file, or `undefined` when it cannot
 * be read. Bounded so a huge manifest or ini file cannot stall a tool call.
 */
export async function readTextIfExists(
  path: string,
  maxBytes = 256 * 1024,
): Promise<string | undefined> {
  let handle;
  try {
    handle = await open(path, 'r');
    const buffer = Buffer.alloc(maxBytes);
    const { bytesRead } = await handle.read(buffer, 0, maxBytes, 0);
    return buffer.subarray(0, bytesRead).toString('utf8');
  } catch {
    return undefined;
  } finally {
    await handle?.close().catch(() => undefined);
  }
}

/**
 * Version of the package whose `package.json` is at `manifestUrl`, so tool
 * metadata cannot drift from the published version. `'0.0.0'` when unreadable.
 */
export function readPackageVersion(manifestUrl: URL): string {
  try {
    const manifest = JSON.parse(readFileSync(manifestUrl, 'utf8')) as { version?: unknown };
    return typeof manifest.version === 'string' && manifest.version.length > 0
      ? manifest.version
      : '0.0.0';
  } catch {
    return '0.0.0';
  }
}
