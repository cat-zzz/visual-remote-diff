import * as crypto from 'crypto';
import * as fs from 'fs';
import * as path from 'path';
import { posix } from 'path';
import type * as vscode from 'vscode';
import { IgnoreMatcher } from './glob';
import { t } from './i18n';
import type { RemoteClient } from './ssh/remoteClient';
import type { DiffEntry, FileInfo, ResolvedConfig, ScanResult } from './types';
import {
  CancelledError,
  errorMessage,
  isCancelledError,
  looksBinary,
  mapLimit,
  stripCrBytes,
  throwIfCancelled,
  type Logger,
} from './util';

const MTIME_TOLERANCE_MS = 2000;
const LOCAL_DIR_CONCURRENCY = 8;
const LOCAL_ENTRY_CONCURRENCY = 16;

export type { FileInfo };

export type LocalHashFn = (
  filePath: string,
  ignoreLineEndings: boolean,
  token?: vscode.CancellationToken
) => Promise<string>;

export type RemoteHashFn = (
  remotePath: string,
  ignoreLineEndings: boolean,
  token?: vscode.CancellationToken
) => Promise<string>;

/** Minimal remote surface needed to hash one file. */
export interface RemoteCompareClient {
  hashFile(
    remotePath: string,
    ignoreLineEndings: boolean,
    token?: vscode.CancellationToken
  ): Promise<{ hash: string; size: number }>;
}

export interface ClassifyOptions {
  /**
   * When false, equal sizes are always confirmed by content hashing instead of
   * trusting a small mtime delta. Event-driven updates must use `false`.
   */
  trustMtime?: boolean;
  onContentCheck?: () => void;
  hashLocal?: LocalHashFn;
  hashRemote?: RemoteHashFn;
}

type ProgressReporter = (message: string, force?: boolean) => void;

/** Rejects names that could escape the remote root or break Windows path mapping. */
export function isSafeEntryName(name: string): boolean {
  return Boolean(name) && name !== '.' && name !== '..' && !name.includes('/') && !name.includes('\\') && !name.includes('\0');
}

function createReporter(progress: vscode.Progress<{ message?: string; increment?: number }>): ProgressReporter {
  let last = 0;
  return (message, force = false) => {
    const now = Date.now();
    if (force || now - last >= 200) {
      last = now;
      progress.report({ message });
    }
  };
}

export function hashLocalFile(
  filePath: string,
  ignoreLineEndings: boolean,
  token?: vscode.CancellationToken
): Promise<string> {
  return new Promise<string>((resolve, reject) => {
    const hash = crypto.createHash('sha256');
    const stream = fs.createReadStream(filePath, { highWaterMark: 256 * 1024 });
    let settled = false;
    let normalizeEol = ignoreLineEndings;
    let firstChunk = true;
    const fail = (err: Error): void => {
      if (!settled) {
        settled = true;
        stream.destroy();
        reject(err);
      }
    };
    stream.on('data', (chunk: string | Buffer) => {
      if (token?.isCancellationRequested) {
        fail(new CancelledError());
        return;
      }
      const buffer = typeof chunk === 'string' ? Buffer.from(chunk) : chunk;
      if (firstChunk) {
        firstChunk = false;
        // Stripping CR from binary data can make different files hash equal.
        if (looksBinary(buffer)) {
          normalizeEol = false;
        }
      }
      hash.update(normalizeEol ? stripCrBytes(buffer) : buffer);
    });
    stream.on('error', fail);
    stream.on('end', () => {
      if (!settled) {
        settled = true;
        resolve(hash.digest('hex'));
      }
    });
  });
}

async function scanLocalFiles(
  root: string,
  matcher: IgnoreMatcher,
  config: ResolvedConfig,
  logger: Logger,
  token: vscode.CancellationToken,
  onProgress: (count: number) => void
): Promise<Map<string, FileInfo>> {
  const files = new Map<string, FileInfo>();
  const followedSymlinkDirs = new Set<string>();
  let frontier: string[] = [''];

  while (frontier.length > 0) {
    throwIfCancelled(token);
    const next = await mapLimit(
      frontier,
      LOCAL_DIR_CONCURRENCY,
      async (relDir) => {
        const absDir = relDir ? path.join(root, ...relDir.split('/')) : root;
        let entries: fs.Dirent[];
        try {
          entries = await fs.promises.readdir(absDir, { withFileTypes: true });
        } catch (err) {
          if (!relDir) {
            throw new Error(t('Cannot read local root {0}: {1}', absDir, errorMessage(err)));
          }
          logger.warn(t('Cannot read local folder {0}: {1}', absDir, errorMessage(err)));
          return [];
        }

        const children: string[] = [];
        await mapLimit(
          entries,
          LOCAL_ENTRY_CONCURRENCY,
          async (entry) => {
            throwIfCancelled(token);
            const rel = relDir ? `${relDir}/${entry.name}` : entry.name;
            const abs = path.join(absDir, entry.name);
            let isDirectory = entry.isDirectory();
            let isFile = entry.isFile();
            let size: number | undefined;
            let mtimeMs: number | undefined;

            if (entry.isSymbolicLink()) {
              try {
                const target = await fs.promises.stat(abs);
                isDirectory = target.isDirectory();
                isFile = target.isFile();
                size = target.size;
                mtimeMs = target.mtimeMs;
              } catch {
                return;
              }
            }

            if (isDirectory) {
              if (entry.isSymbolicLink()) {
                if (!config.followDirectorySymlinks) {
                  return;
                }
                try {
                  const real = await fs.promises.realpath(abs);
                  if (followedSymlinkDirs.has(real)) {
                    return;
                  }
                  followedSymlinkDirs.add(real);
                } catch {
                  return;
                }
              }
              if (!matcher.isIgnored(rel, true)) {
                children.push(rel);
              }
              return;
            }
            if (!isFile || matcher.isIgnored(rel, false)) {
              return;
            }
            if (size === undefined || mtimeMs === undefined) {
              try {
                const info = await fs.promises.stat(abs);
                size = info.size;
                mtimeMs = info.mtimeMs;
              } catch {
                return;
              }
            }
            files.set(rel, { size, mtimeMs });
          },
          token
        );
        return children;
      },
      token
    );
    frontier = next.flat();
    onProgress(files.size);
  }
  return files;
}

interface RemoteTreeScan {
  files: Map<string, FileInfo>;
  dirs: Map<string, number>;
}

async function scanRemoteFiles(
  client: RemoteClient,
  root: string,
  matcher: IgnoreMatcher,
  config: ResolvedConfig,
  logger: Logger,
  token: vscode.CancellationToken,
  onProgress: (count: number) => void
): Promise<RemoteTreeScan> {
  const files = new Map<string, FileInfo>();
  const dirs = new Map<string, number>();
  const followedSymlinkDirs = new Set<string>();
  let frontier: string[] = [''];

  try {
    const rootMeta = await client.stat(root);
    if (rootMeta?.isDirectory) {
      dirs.set('', rootMeta.mtimeMs);
    }
  } catch {
    /* structure probing degrades gracefully without the root mtime */
  }

  while (frontier.length > 0) {
    throwIfCancelled(token);
    const next = await mapLimit(
      frontier,
      config.concurrency,
      async (relDir) => {
        const absDir = relDir ? posix.join(root, relDir) : root;
        let entries;
        try {
          entries = await client.readdir(absDir);
        } catch (err) {
          if (!relDir) {
            throw new Error(t('Cannot read remote root {0}: {1}', absDir, errorMessage(err)));
          }
          logger.warn(t('Cannot read remote folder {0}: {1}', absDir, errorMessage(err)));
          return [];
        }

        const children: string[] = [];
        for (const entry of entries) {
          throwIfCancelled(token);
          if (!isSafeEntryName(entry.name)) {
            logger.warn(t('Skipped unsafe remote entry name: {0}', JSON.stringify(entry.name)));
            continue;
          }
          const rel = relDir ? `${relDir}/${entry.name}` : entry.name;
          const meta = entry.meta;

          if (meta.isDirectory) {
            if (!matcher.isIgnored(rel, true)) {
              dirs.set(rel, meta.mtimeMs);
              children.push(rel);
            }
            continue;
          }
          if (meta.isFile) {
            if (!matcher.isIgnored(rel, false)) {
              files.set(rel, { size: meta.size, mtimeMs: meta.mtimeMs });
            }
            continue;
          }
          if (!meta.isSymbolicLink) {
            continue;
          }

          const abs = posix.join(root, rel);
          let target;
          try {
            target = await client.stat(abs);
          } catch (err) {
            logger.warn(t('Cannot read remote symlink {0}: {1}', abs, errorMessage(err)));
            continue;
          }
          if (!target) {
            continue;
          }
          if (target.isDirectory) {
            if (!config.followDirectorySymlinks) {
              continue;
            }
            try {
              const real = await client.realpath(abs);
              if (followedSymlinkDirs.has(real)) {
                continue;
              }
              followedSymlinkDirs.add(real);
            } catch {
              continue;
            }
            if (!matcher.isIgnored(rel, true)) {
              dirs.set(rel, target.mtimeMs);
              children.push(rel);
            }
          } else if (target.isFile && !matcher.isIgnored(rel, false)) {
            files.set(rel, { size: target.size, mtimeMs: target.mtimeMs });
          }
        }
        return children;
      },
      token
    );
    frontier = next.flat();
    onProgress(files.size);
  }
  return { files, dirs };
}

/**
 * Compares one path. Missing sides produce `localOnly` / `remoteOnly`; when
 * both sides exist the pair is classified as equal (undefined) or modified.
 *
 * `trustMtime: false` is required for event-driven updates: a file that was
 * just saved is naturally close in mtime to its previous state, so an mtime
 * heuristic would hide the change.
 */
export async function classifyFilePair(
  config: ResolvedConfig,
  client: RemoteCompareClient,
  remoteRoot: string,
  relPath: string,
  local: FileInfo | undefined,
  remote: FileInfo | undefined,
  token: vscode.CancellationToken,
  options: ClassifyOptions = {}
): Promise<DiffEntry | undefined> {
  if (!local && !remote) {
    return undefined;
  }
  if (!local) {
    return {
      relPath,
      status: 'remoteOnly',
      remoteSize: remote!.size,
      remoteMtime: remote!.mtimeMs,
    };
  }
  if (!remote) {
    return {
      relPath,
      status: 'localOnly',
      localSize: local.size,
      localMtime: local.mtimeMs,
    };
  }

  const base: DiffEntry = {
    relPath,
    status: 'modified',
    localSize: local.size,
    remoteSize: remote.size,
    localMtime: local.mtimeMs,
    remoteMtime: remote.mtimeMs,
  };
  const localAbsolute = path.join(config.workspaceFolder.uri.fsPath, ...relPath.split('/'));
  const remoteAbsolute = posix.join(remoteRoot, relPath);
  const mtimeClose = Math.abs(local.mtimeMs - remote.mtimeMs) <= MTIME_TOLERANCE_MS;
  const maxSize = config.maxCompareFileSize;
  const tooLarge = maxSize > 0 && Math.max(local.size, remote.size) > maxSize;
  const onContentCheck = options.onContentCheck ?? (() => undefined);
  const hashLocal: LocalHashFn =
    options.hashLocal ?? ((filePath, ignoreEol, tok) => hashLocalFile(filePath, ignoreEol, tok));
  const hashRemote: RemoteHashFn =
    options.hashRemote ??
    ((remotePath, ignoreEol, tok) =>
      client.hashFile(remotePath, ignoreEol, tok).then((result) => result.hash));

  if (local.size === remote.size) {
    if (local.size === 0) {
      return undefined;
    }
    if (tooLarge) {
      // Content hashing is disabled for huge files; fall back to metadata.
      return mtimeClose ? undefined : base;
    }
    if (config.fastFilter && options.trustMtime !== false && mtimeClose) {
      return undefined;
    }
    onContentCheck();
    const [localHash, remoteHash] = await Promise.all([
      hashLocal(localAbsolute, config.ignoreLineEndings, token),
      hashRemote(remoteAbsolute, config.ignoreLineEndings, token),
    ]);
    return localHash === remoteHash ? undefined : base;
  }

  // Sizes differ. With line-ending normalization enabled the difference may
  // vanish after stripping CRs, so hash both sides before reporting.
  if (config.ignoreLineEndings && !tooLarge) {
    onContentCheck();
    const [localHash, remoteHash] = await Promise.all([
      hashLocal(localAbsolute, true, token),
      hashRemote(remoteAbsolute, true, token),
    ]);
    if (localHash === remoteHash) {
      return undefined;
    }
  }
  return base;
}

/**
 * Walks both sides, joins the file lists by relative path and classifies each
 * path as modified / local-only / remote-only.
 */
export class RemoteDiffScanner {
  constructor(
    private readonly config: ResolvedConfig,
    private readonly client: RemoteClient,
    private readonly logger: Logger
  ) {}

  async scan(
    token: vscode.CancellationToken,
    progress: vscode.Progress<{ message?: string; increment?: number }>
  ): Promise<ScanResult> {
    const startedAt = Date.now();
    const root = this.config.workspaceFolder.uri.fsPath;
    const matcher = new IgnoreMatcher(this.config.ignorePatterns);
    const report = createReporter(progress);

    report(t('Scanning local files…'), true);
    const localFiles = await scanLocalFiles(root, matcher, this.config, this.logger, token, (count) =>
      report(t('Scanning local: {0} files', count))
    );
    throwIfCancelled(token);

    report(t('Local: {0} files; connecting to remote…', localFiles.size), true);
    const remoteRoot = await this.client.resolveRoot(this.config.connection.remotePath, token);
    throwIfCancelled(token);

    report(t('Scanning remote {0}…', remoteRoot), true);
    const remoteTree = await scanRemoteFiles(
      this.client,
      remoteRoot,
      matcher,
      this.config,
      this.logger,
      token,
      (count) => report(t('Scanning remote: {0} files', count))
    );
    const remoteFiles = remoteTree.files;
    throwIfCancelled(token);

    const entries: DiffEntry[] = [];
    const common: Array<{ relPath: string; local: FileInfo; remote: FileInfo }> = [];

    for (const [rel, local] of localFiles) {
      const remote = remoteFiles.get(rel);
      if (!remote) {
        entries.push({
          relPath: rel,
          status: 'localOnly',
          localSize: local.size,
          localMtime: local.mtimeMs,
        });
      } else {
        common.push({ relPath: rel, local, remote });
      }
    }
    for (const [rel, remote] of remoteFiles) {
      if (!localFiles.has(rel)) {
        entries.push({
          relPath: rel,
          status: 'remoteOnly',
          remoteSize: remote.size,
          remoteMtime: remote.mtimeMs,
        });
      }
    }

    let contentChecks = 0;
    let compared = 0;
    if (common.length > 0) {
      report(t('Comparing {0} matching files…', common.length), true);
      const results = await mapLimit(
        common,
        this.config.compareConcurrency,
        async (item) => {
          try {
            return await classifyFilePair(
              this.config,
              this.client,
              remoteRoot,
              item.relPath,
              item.local,
              item.remote,
              token,
              {
                onContentCheck: () => {
                  contentChecks++;
                },
              }
            );
          } catch (err) {
            if (isCancelledError(err) || token.isCancellationRequested) {
              throw err;
            }
            this.logger.warn(t('Skipped {0}: comparison failed ({1})', item.relPath, errorMessage(err)));
            return undefined;
          } finally {
            compared++;
            report(t('Comparing files: {0}/{1}', compared, common.length));
          }
        },
        token
      );
      for (const entry of results) {
        if (entry) {
          entries.push(entry);
        }
      }
    }

    entries.sort((a, b) => (a.relPath < b.relPath ? -1 : a.relPath > b.relPath ? 1 : 0));

    return {
      entries,
      localFiles: localFiles.size,
      remoteFiles: remoteFiles.size,
      remoteRoot,
      contentChecks,
      durationMs: Date.now() - startedAt,
      remoteFileMetadata: remoteFiles,
      remoteDirMetadata: remoteTree.dirs,
    };
  }
}
