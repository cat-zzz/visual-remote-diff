import * as fs from 'fs';
import * as path from 'path';
import type * as vscode from 'vscode';
import { IgnoreMatcher } from './glob';
import { t } from './i18n';
import { classifyFilePair, hashLocalFile, type FileInfo, type RemoteCompareClient } from './scanner';
import type { RemoteFileMeta } from './ssh/remoteClient';
import type { DiffEntry, DiffPatch, ResolvedConfig } from './types';
import {
  errorMessage,
  isCancelledError,
  joinRemote,
  mapLimit,
  throwIfCancelled,
  type Logger,
} from './util';

/** Files enumerated for a newly created directory before escalating to a scan. */
const MAX_DIRECTORY_EXPANSION = 500;
const MAX_DIRECTORY_DEPTH = 32;
const HASH_CACHE_ENTRIES = 2048;
const WATCH_CONCURRENCY = 6;

const NEVER_CANCELLED: vscode.CancellationToken = {
  isCancellationRequested: false,
  onCancellationRequested: () => ({ dispose: () => undefined }),
};

export type LocalEntryKind = 'file' | 'dir' | 'missing' | 'unknown';

export interface LocalChange {
  relPath: string;
  kind: 'create' | 'change' | 'delete';
}

export type WatchInput = string | LocalChange;

export interface LocalChild {
  name: string;
  isDirectory: boolean;
}

/**
 * Local filesystem surface used by the index. Injectable so the reconcile
 * logic can be unit tested without touching a real disk.
 */
export interface LocalFs {
  kind(relPath: string): Promise<LocalEntryKind>;
  info(relPath: string): Promise<FileInfo | undefined>;
  children(relPath: string): Promise<LocalChild[]>;
  hash(relPath: string, ignoreLineEndings: boolean, token?: vscode.CancellationToken): Promise<string>;
}

export interface DiffIndexClient extends RemoteCompareClient {
  stat(remotePath: string): Promise<RemoteFileMeta | undefined>;
}

export interface DiffIndexOptions {
  config: ResolvedConfig;
  client: DiffIndexClient;
  logger: Pick<Logger, 'warn'>;
  /** Resolves the effective remote root lazily (it may reconnect). */
  remoteRoot: () => Promise<string>;
  onChange: (patch: DiffPatch) => void;
  /** Called when an incremental update is not worth it (e.g. huge new folder). */
  onRequestFullScan: (reason: string) => void;
  localFs?: LocalFs;
}

export function createLocalFs(config: ResolvedConfig): LocalFs {
  const root = config.workspaceFolder.uri.fsPath;
  const absolute = (relPath: string): string =>
    relPath ? path.join(root, ...relPath.split('/')) : root;

  return {
    async kind(relPath) {
      const target = absolute(relPath);
      try {
        const stats = await fs.promises.lstat(target);
        if (stats.isSymbolicLink()) {
          const resolved = await fs.promises.stat(target);
          if (resolved.isDirectory()) {
            return config.followDirectorySymlinks ? 'dir' : 'unknown';
          }
          return resolved.isFile() ? 'file' : 'unknown';
        }
        if (stats.isDirectory()) {
          return 'dir';
        }
        return stats.isFile() ? 'file' : 'unknown';
      } catch (err) {
        const code = (err as NodeJS.ErrnoException).code;
        return code === 'ENOENT' || code === 'ENOTDIR' ? 'missing' : 'unknown';
      }
    },
    async info(relPath) {
      try {
        const stats = await fs.promises.stat(absolute(relPath));
        return stats.isFile() ? { size: stats.size, mtimeMs: stats.mtimeMs } : undefined;
      } catch {
        return undefined;
      }
    },
    async children(relPath) {
      const dir = absolute(relPath);
      const entries = await fs.promises.readdir(dir, { withFileTypes: true });
      const children: LocalChild[] = [];
      for (const entry of entries) {
        let isDirectory = entry.isDirectory();
        if (entry.isSymbolicLink()) {
          try {
            const target = await fs.promises.stat(path.join(dir, entry.name));
            isDirectory = target.isDirectory();
            if (isDirectory && !config.followDirectorySymlinks) {
              continue;
            }
            if (!isDirectory && !target.isFile()) {
              continue;
            }
          } catch {
            continue;
          }
        }
        children.push({ name: entry.name, isDirectory });
      }
      return children;
    },
    async hash(relPath, ignoreLineEndings, token) {
      return hashLocalFile(absolute(relPath), ignoreLineEndings, token);
    },
  };
}

interface PathResult {
  relPath: string;
  entry?: DiffEntry;
}

function sameEntry(a: DiffEntry, b: DiffEntry): boolean {
  return (
    a.status === b.status &&
    a.localSize === b.localSize &&
    a.remoteSize === b.remoteSize &&
    a.localMtime === b.localMtime &&
    a.remoteMtime === b.remoteMtime
  );
}

function sameMetadata(
  entry: DiffEntry,
  local: FileInfo | undefined,
  remote: FileInfo | undefined
): boolean {
  return (
    entry.localSize === local?.size &&
    entry.localMtime === local?.mtimeMs &&
    entry.remoteSize === remote?.size &&
    entry.remoteMtime === remote?.mtimeMs
  );
}

/**
 * In-memory diff state plus the incremental reconcile pipeline.
 *
 * The index never walks the whole tree on its own: callers enqueue paths that
 * the filesystem watcher reported (or that focus revalidation selected), and
 * each path is compared against its remote counterpart individually.
 */
export class DiffIndex {
  private readonly config: ResolvedConfig;
  private readonly client: DiffIndexClient;
  private readonly logger: Pick<Logger, 'warn'>;
  private readonly localFs: LocalFs;
  private readonly matcher: IgnoreMatcher;
  private readonly onChange: (patch: DiffPatch) => void;
  private readonly onRequestFullScan: (reason: string) => void;
  private readonly remoteRoot: () => Promise<string>;

  private readonly entriesByPath = new Map<string, DiffEntry>();
  private dirty = new Map<string, number>();
  private readonly hints = new Map<string, LocalChange['kind']>();
  private readonly revalidateOnly = new Set<string>();
  private draining?: Promise<void>;
  private token: vscode.CancellationToken = NEVER_CANCELLED;
  private disposed = false;

  private readonly localHashCache = new Map<string, string>();
  private readonly remoteHashCache = new Map<string, string>();

  constructor(options: DiffIndexOptions) {
    this.config = options.config;
    this.client = options.client;
    this.logger = options.logger;
    this.matcher = new IgnoreMatcher(options.config.ignorePatterns);
    this.localFs = options.localFs ?? createLocalFs(options.config);
    this.remoteRoot = options.remoteRoot;
    this.onChange = options.onChange;
    this.onRequestFullScan = options.onRequestFullScan;
  }

  get size(): number {
    return this.entriesByPath.size;
  }

  list(): DiffEntry[] {
    return [...this.entriesByPath.values()];
  }

  get(relPath: string): DiffEntry | undefined {
    return this.entriesByPath.get(relPath);
  }

  seed(entries: readonly DiffEntry[]): void {
    this.entriesByPath.clear();
    for (const entry of entries) {
      this.entriesByPath.set(entry.relPath, entry);
    }
  }

  /** Removes paths that were just uploaded/downloaded, without re-statting. */
  remove(relPaths: readonly string[]): void {
    const removed: string[] = [];
    const remoteChanged: string[] = [];
    for (const relPath of relPaths) {
      const entry = this.entriesByPath.get(relPath);
      if (!entry) {
        continue;
      }
      this.entriesByPath.delete(relPath);
      removed.push(relPath);
      if (entry.remoteSize !== undefined) {
        remoteChanged.push(relPath);
      }
    }
    if (removed.length > 0) {
      this.onChange({ added: [], updated: [], removed, remoteChanged });
    }
  }

  /** Reconciles paths reported by the watcher; content is always verified. */
  reconcile(changes: readonly WatchInput[], token: vscode.CancellationToken): Promise<void> {
    return this.enqueue(changes, token, false);
  }

  /** Re-checks the given paths but skips ones whose metadata is unchanged. */
  refreshPaths(relPaths: readonly string[], token: vscode.CancellationToken): Promise<void> {
    return this.enqueue(relPaths, token, true);
  }

  /** Re-checks every current diff entry (used on window focus). */
  revalidate(token: vscode.CancellationToken): Promise<void> {
    return this.enqueue([...this.entriesByPath.keys()], token, true);
  }

  dispose(): void {
    this.disposed = true;
    this.dirty.clear();
    this.hints.clear();
    this.revalidateOnly.clear();
    this.entriesByPath.clear();
    this.localHashCache.clear();
    this.remoteHashCache.clear();
  }

  private enqueue(
    changes: readonly WatchInput[],
    token: vscode.CancellationToken,
    revalidate: boolean
  ): Promise<void> {
    if (this.disposed) {
      return Promise.resolve();
    }
    this.token = token;
    for (const change of changes) {
      const relPath = typeof change === 'string' ? change : change.relPath;
      const kind = typeof change === 'string' ? undefined : change.kind;
      if (!relPath) {
        continue;
      }
      if (revalidate) {
        if (!this.dirty.has(relPath)) {
          this.revalidateOnly.add(relPath);
        }
      } else {
        this.revalidateOnly.delete(relPath);
        if (kind) {
          this.hints.set(relPath, kind);
        } else {
          this.hints.delete(relPath);
        }
      }
      this.dirty.set(relPath, (this.dirty.get(relPath) ?? 0) + 1);
    }
    if (!this.draining) {
      this.draining = this.drain().finally(() => {
        this.draining = undefined;
      });
    }
    return this.draining;
  }

  private enqueueDirty(relPath: string): void {
    this.dirty.set(relPath, (this.dirty.get(relPath) ?? 0) + 1);
  }

  private async drain(): Promise<void> {
    while (!this.disposed && this.dirty.size > 0) {
      const batch = this.dirty;
      this.dirty = new Map();
      const patch: DiffPatch = { added: [], updated: [], removed: [], remoteChanged: [] };
      const concurrency = Math.max(1, Math.min(WATCH_CONCURRENCY, this.config.concurrency));
      try {
        await mapLimit(
          [...batch.entries()],
          concurrency,
          async ([relPath]) => {
            if (this.disposed) {
              return;
            }
            const revalidate = this.revalidateOnly.delete(relPath);
            const hint = this.hints.get(relPath);
            try {
              const result = await this.processPath(relPath, revalidate, hint);
              // A newer event arrived while this path was being processed.
              if (result && !this.dirty.has(relPath)) {
                this.applyResult(result, patch);
              }
              if (!this.dirty.has(relPath)) {
                this.hints.delete(relPath);
              }
            } catch (err) {
              if (isCancelledError(err) || this.token.isCancellationRequested) {
                throw err;
              }
              this.logger.warn(t('Skipped live update for {0}: {1}', relPath, errorMessage(err)));
            }
          },
          this.token
        );
      } catch (err) {
        // Cancelled by a full scan or config change: keep the work for later.
        for (const [relPath, version] of batch) {
          if (!this.dirty.has(relPath)) {
            this.dirty.set(relPath, version);
          }
        }
        if (!isCancelledError(err)) {
          this.logger.warn(t('Live update failed: {0}', errorMessage(err)));
        }
        throw err;
      }
      if (patch.added.length > 0 || patch.updated.length > 0 || patch.removed.length > 0) {
        this.onChange(patch);
      }
    }
  }

  private async processPath(
    relPath: string,
    revalidate: boolean,
    hint?: LocalChange['kind']
  ): Promise<PathResult | undefined> {
    const previous = this.entriesByPath.get(relPath);
    const kind = await this.localFs.kind(relPath);

    if (kind === 'dir') {
      // A folder "change" only means a child was added/removed; the child has
      // its own event, so only newly created folders are expanded.
      await this.handleDirectory(relPath, hint !== 'change');
      // The same path may have been a file before; drop that stale entry.
      return previous ? { relPath, entry: undefined } : undefined;
    }
    if (kind === 'unknown') {
      // Transient filesystem error; the next event or focus pass retries.
      return undefined;
    }

    // A directory that turned into a file (or a removed directory) leaves
    // entries below the path; reconcile them by prefix.
    const descendants = this.knownDescendants(relPath);
    if (descendants.length > 0) {
      for (const child of descendants) {
        this.enqueueDirty(child);
      }
    }

    let local: FileInfo | undefined;
    if (kind === 'file') {
      local = await this.localFs.info(relPath);
      if (!local) {
        return undefined;
      }
    }

    const remote = await this.remoteStat(relPath);
    if (remote === 'error') {
      return undefined;
    }
    if (revalidate && previous && sameMetadata(previous, local, remote)) {
      return undefined;
    }

    const remoteRoot = await this.remoteRoot();
    const entry = await classifyFilePair(
      this.config,
      this.client,
      remoteRoot,
      relPath,
      local,
      remote,
      this.token,
      {
        // A path that just changed must be verified by content, never by mtime.
        trustMtime: false,
        hashLocal: (_absolute, ignoreEol, token) =>
          this.hashLocal(relPath, local as FileInfo, ignoreEol, token),
        hashRemote: (_absolute, ignoreEol, token) =>
          this.hashRemote(relPath, remote as FileInfo, ignoreEol, token),
      }
    );
    return { relPath, entry };
  }

  private async handleDirectory(relPath: string, expandWhenUnknown: boolean): Promise<void> {
    const known = this.knownDescendants(relPath);
    if (known.length > 0) {
      // The folder already participates in the diff set: its children have
      // their own watcher events, so re-checking the known ones is enough.
      for (const child of known) {
        this.enqueueDirty(child);
      }
      return;
    }
    if (!expandWhenUnknown) {
      return;
    }

    const files: string[] = [];
    const visited = new Set<string>([relPath]);
    const queue: Array<{ relPath: string; depth: number }> = [{ relPath, depth: 0 }];
    let overflow = false;

    for (let head = 0; head < queue.length && !overflow; head++) {
      throwIfCancelled(this.token);
      const current = queue[head];
      if (current.depth >= MAX_DIRECTORY_DEPTH) {
        continue;
      }
      let children: LocalChild[];
      try {
        children = await this.localFs.children(current.relPath);
      } catch (err) {
        this.logger.warn(t('Skipped live update for {0}: {1}', current.relPath, errorMessage(err)));
        continue;
      }
      for (const child of children) {
        const rel = current.relPath ? `${current.relPath}/${child.name}` : child.name;
        if (child.isDirectory) {
          if (this.matcher.isIgnored(rel, true) || visited.has(rel)) {
            continue;
          }
          visited.add(rel);
          queue.push({ relPath: rel, depth: current.depth + 1 });
        } else {
          if (this.matcher.isIgnored(rel, false)) {
            continue;
          }
          files.push(rel);
          if (files.length > MAX_DIRECTORY_EXPANSION) {
            overflow = true;
            break;
          }
        }
      }
    }

    if (overflow) {
      const reason = t(
        'Directory {0} exceeds {1} files; running a full scan',
        relPath,
        MAX_DIRECTORY_EXPANSION
      );
      this.logger.warn(reason);
      this.onRequestFullScan(reason);
      return;
    }
    for (const file of files) {
      this.enqueueDirty(file);
    }
  }

  private knownDescendants(relPath: string): string[] {
    const prefix = `${relPath}/`;
    return [...this.entriesByPath.keys()].filter((candidate) => candidate.startsWith(prefix));
  }

  private async remoteStat(relPath: string): Promise<FileInfo | undefined | 'error'> {
    try {
      const root = await this.remoteRoot();
      const meta = await this.client.stat(joinRemote(root, relPath));
      if (!meta || !meta.isFile) {
        return undefined;
      }
      return { size: meta.size, mtimeMs: meta.mtimeMs };
    } catch (err) {
      if (isCancelledError(err) || this.token.isCancellationRequested) {
        throw err;
      }
      this.logger.warn(t('Skipped live update for {0}: {1}', relPath, errorMessage(err)));
      return 'error';
    }
  }

  private hashLocal(
    relPath: string,
    local: FileInfo,
    ignoreLineEndings: boolean,
    token?: vscode.CancellationToken
  ): Promise<string> {
    return this.cachedHash(
      this.localHashCache,
      [relPath, ignoreLineEndings ? '1' : '0', local.size, local.mtimeMs].join('\u0000'),
      () => this.localFs.hash(relPath, ignoreLineEndings, token)
    );
  }

  private hashRemote(
    relPath: string,
    remote: FileInfo,
    ignoreLineEndings: boolean,
    token?: vscode.CancellationToken
  ): Promise<string> {
    return this.cachedHash(
      this.remoteHashCache,
      [relPath, ignoreLineEndings ? '1' : '0', remote.size, remote.mtimeMs].join('\u0000'),
      async () => (await this.client.hashFile(joinRemote(await this.remoteRoot(), relPath), ignoreLineEndings, token)).hash
    );
  }

  private async cachedHash(
    cache: Map<string, string>,
    key: string,
    compute: () => Promise<string>
  ): Promise<string> {
    const cached = cache.get(key);
    if (cached !== undefined) {
      // Refresh LRU position.
      cache.delete(key);
      cache.set(key, cached);
      return cached;
    }
    const value = await compute();
    cache.set(key, value);
    if (cache.size > HASH_CACHE_ENTRIES) {
      const oldest = cache.keys().next().value as string | undefined;
      if (oldest !== undefined) {
        cache.delete(oldest);
      }
    }
    return value;
  }

  private applyResult(result: PathResult, patch: DiffPatch): void {
    const previous = this.entriesByPath.get(result.relPath);
    if (!result.entry) {
      if (previous) {
        this.entriesByPath.delete(result.relPath);
        patch.removed.push(result.relPath);
        if (previous.remoteSize !== undefined) {
          patch.remoteChanged.push(result.relPath);
        }
      }
      return;
    }
    this.entriesByPath.set(result.relPath, result.entry);
    if (!previous) {
      patch.added.push(result.entry);
      if (result.entry.remoteSize !== undefined) {
        patch.remoteChanged.push(result.relPath);
      }
    } else if (!sameEntry(previous, result.entry)) {
      patch.updated.push(result.entry);
      if (
        previous.remoteSize !== result.entry.remoteSize ||
        previous.remoteMtime !== result.entry.remoteMtime
      ) {
        patch.remoteChanged.push(result.relPath);
      }
    }
  }
}
