import * as fs from 'fs';
import type * as vscode from 'vscode';
import { t } from './i18n';

export class CancelledError extends Error {
  constructor(message = t('Operation cancelled')) {
    super(message);
    this.name = 'CancelledError';
  }
}

export function isCancelledError(err: unknown): boolean {
  return err instanceof CancelledError || (err instanceof Error && err.name === 'CancelledError');
}

export function throwIfCancelled(token?: vscode.CancellationToken): void {
  if (token?.isCancellationRequested) {
    throw new CancelledError();
  }
}

/** Converts a native path to POSIX separators. */
export function toPosix(value: string): string {
  return value.replace(/\\/g, '/');
}

/** Joins a remote root and a POSIX relative path without touching drive letters. */
export function joinRemote(root: string, relPath: string): string {
  const rel = relPath.replace(/^\/+/, '');
  if (!root || root === '.') {
    return rel;
  }
  return root.endsWith('/') ? root + rel : `${root}/${rel}`;
}

/** Removes CR bytes so CRLF and LF hash identically. */
export function stripCrBytes(chunk: Buffer): Buffer {
  if (chunk.indexOf(0x0d) === -1) {
    return chunk;
  }
  const out = Buffer.allocUnsafe(chunk.length);
  let written = 0;
  for (let i = 0; i < chunk.length; i++) {
    const byte = chunk[i];
    if (byte !== 0x0d) {
      out[written++] = byte;
    }
  }
  return out.subarray(0, written);
}

export function looksBinary(buf: Buffer): boolean {
  const limit = Math.min(buf.length, 8192);
  for (let i = 0; i < limit; i++) {
    if (buf[i] === 0) {
      return true;
    }
  }
  return false;
}

export async function readFirstBytes(filePath: string, count: number): Promise<Buffer | undefined> {
  let handle: fs.promises.FileHandle | undefined;
  try {
    handle = await fs.promises.open(filePath, 'r');
    const buffer = Buffer.allocUnsafe(count);
    const { bytesRead } = await handle.read(buffer, 0, count, 0);
    return buffer.subarray(0, bytesRead);
  } catch {
    return undefined;
  } finally {
    await handle?.close().catch(() => undefined);
  }
}

export function formatBytes(bytes?: number): string {
  if (bytes === undefined || Number.isNaN(bytes)) {
    return '—';
  }
  if (bytes < 1024) {
    return `${bytes} B`;
  }
  const units = ['KB', 'MB', 'GB', 'TB'];
  let value = bytes / 1024;
  let unit = 0;
  while (value >= 1024 && unit < units.length - 1) {
    value /= 1024;
    unit++;
  }
  return `${value.toFixed(value >= 100 ? 0 : 1)} ${units[unit]}`;
}

export function formatTimestamp(ms?: number): string {
  if (ms === undefined || Number.isNaN(ms)) {
    return '—';
  }
  return new Date(ms).toLocaleString();
}

/**
 * Runs `fn` over all items with at most `limit` concurrent executions.
 * Results keep the input order.
 */
export async function mapLimit<T, R>(
  items: readonly T[],
  limit: number,
  fn: (item: T, index: number) => Promise<R>,
  token?: vscode.CancellationToken
): Promise<R[]> {
  if (items.length === 0) {
    return [];
  }
  const results = new Array<R>(items.length);
  let next = 0;
  const workerCount = Math.max(1, Math.min(Math.floor(limit), items.length));
  const worker = async (): Promise<void> => {
    while (true) {
      throwIfCancelled(token);
      const index = next++;
      if (index >= items.length) {
        return;
      }
      results[index] = await fn(items[index], index);
    }
  };
  await Promise.all(Array.from({ length: workerCount }, () => worker()));
  return results;
}

export function errorMessage(err: unknown): string {
  if (err instanceof Error && err.message) {
    return err.message;
  }
  return String(err);
}

export class Logger {
  constructor(private readonly channel: vscode.OutputChannel) {}

  info(message: string): void {
    this.channel.appendLine(`[${new Date().toISOString()}] [info] ${message}`);
  }

  warn(message: string): void {
    this.channel.appendLine(`[${new Date().toISOString()}] [warn] ${message}`);
  }

  error(message: string, err?: unknown): void {
    const suffix = err === undefined ? '' : `: ${errorMessage(err)}`;
    this.channel.appendLine(`[${new Date().toISOString()}] [error] ${message}${suffix}`);
  }

  show(): void {
    this.channel.show(true);
  }
}
