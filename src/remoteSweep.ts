import type * as vscode from 'vscode';
import { IgnoreMatcher } from './glob';
import { t } from './i18n';
import { isSafeEntryName } from './scanner';
import type { RemoteDirEntry, RemoteFileMeta } from './ssh/remoteClient';
import type { FileInfo } from './types';
import { errorMessage, isCancelledError, joinRemote, mapLimit, throwIfCancelled, type Logger } from './util';

export type RemoteSweepMode = 'structure' | 'metadata';

/** Minimal remote surface used by the sweep. */
export interface RemoteSweepClient {
  readdir(remotePath: string): Promise<RemoteDirEntry[]>;
  stat(remotePath: string): Promise<RemoteFileMeta | undefined>;
}

export interface RemoteSweepOptions {
  client: RemoteSweepClient;
  /** Resolved lazily because the session may reconnect between runs. */
  remoteRoot: () => Promise<string>;
  matcher: IgnoreMatcher;
  followDirectorySymlinks: boolean;
  mode: RemoteSweepMode;
  concurrency: number;
  /** Above this number of indexed entries the sweep reports overflow. */
  maxIndexEntries: number;
  /** Maximum remote requests (readdir/stat) per run. */
  budgetRtts: number;
  /** Maximum wall-clock time per run. */
  budgetMs: number;
  logger: Pick<Logger, 'warn'>;
}

export interface RemoteSweepResult {
  /** Paths whose remote state changed (added, modified or deleted). */
  changed: string[];
  /** True when the current traversal cycle finished within the budget. */
  complete: boolean;
  /** Remote requests performed during this run. */
  rtts: number;
  directories: number;
  /** The metadata index outgrew `maxIndexEntries`. */
  overflow: boolean;
  durationMs: number;
}

interface FileMeta {
  size: number;
  mtimeMs: number;
}

interface DirNode {
  mtimeMs: number;
  files: Map<string, FileMeta>;
  dirs: Map<string, DirNode>;
}

interface DirObservation {
  relDir: string;
  entries?: RemoteDirEntry[];
  meta?: RemoteFileMeta;
  failed?: boolean;
}

interface RunCounters {
  rtts: number;
  directories: number;
}

function createNode(mtimeMs: number): DirNode {
  return { mtimeMs, files: new Map(), dirs: new Map() };
}

function parentOf(relPath: string): string {
  const index = relPath.lastIndexOf('/');
  return index === -1 ? '' : relPath.slice(0, index);
}

function baseName(relPath: string): string {
  const index = relPath.lastIndexOf('/');
  return index === -1 ? relPath : relPath.slice(index + 1);
}

function childPath(relDir: string, name: string): string {
  return relDir ? `${relDir}/${name}` : name;
}

/**
 * Low-frequency remote metadata sweep (T2).
 *
 * The index is a directory tree of last-seen metadata. A run walks a bounded
 * number of directories and turns the differences into a list of paths that
 * the caller feeds back into the incremental reconcile pipeline. It never
 * reads file contents and never treats a failed directory listing as deletion.
 */
export class RemoteSweeper {
  private readonly options: RemoteSweepOptions;
  private nodes = new Map<string, DirNode>();
  private rootNode: DirNode = createNode(0);
  private queue: string[] = [''];
  /** Newly discovered directories that still need a listing in structure mode. */
  private readonly pendingExpansion = new Set<string>();
  private head = 0;
  private indexed = 0;
  private hasSeed = false;
  private overflow = false;

  constructor(options: RemoteSweepOptions) {
    this.options = options;
  }

  get indexSize(): number {
    return this.indexed;
  }

  /** Seeds the baseline from the remote metadata captured by a full scan. */
  seed(files: ReadonlyMap<string, FileInfo>, dirs: ReadonlyMap<string, number>): void {
    this.nodes = new Map<string, DirNode>();
    this.rootNode = createNode(dirs.get('') ?? 0);
    this.nodes.set('', this.rootNode);
    this.indexed = 0;
    this.hasSeed = false;
    this.overflow = false;

    for (const [relDir, mtimeMs] of dirs) {
      if (!relDir) {
        continue;
      }
      this.ensureNode(relDir).mtimeMs = mtimeMs;
    }
    for (const [relPath, info] of files) {
      const node = this.ensureNode(parentOf(relPath));
      const name = baseName(relPath);
      if (!node.files.has(name)) {
        this.indexed++;
      }
      node.files.set(name, { size: info.size, mtimeMs: info.mtimeMs });
    }

    this.hasSeed = true;
    // The first cycle must visit every known directory: in structure mode a
    // folder is only listed when its own mtime changed.
    this.queue = [...this.nodes.keys()];
    this.head = 0;
    this.pendingExpansion.clear();
  }

  async run(token: vscode.CancellationToken): Promise<RemoteSweepResult> {
    const startedAt = Date.now();
    const changed = new Set<string>();
    const counters: RunCounters = { rtts: 0, directories: 0 };
    // Without a seeded baseline the first pass only builds the index.
    const baseline = !this.hasSeed;
    this.hasSeed = true;
    this.overflow = false;

    if (this.head >= this.queue.length) {
      this.resetQueue();
    }

    const root = await this.options.remoteRoot();
    const budgetRtts = Math.max(1, this.options.budgetRtts);
    const budgetMs = Math.max(100, this.options.budgetMs);
    const concurrency = Math.max(1, this.options.concurrency);

    while (this.head < this.queue.length) {
      throwIfCancelled(token);
      if (this.overflow || counters.rtts >= budgetRtts || Date.now() - startedAt >= budgetMs) {
        break;
      }
      const batch = this.queue.slice(
        this.head,
        this.head + Math.min(concurrency, this.queue.length - this.head)
      );
      this.head += batch.length;

      const observations = await mapLimit(
        batch,
        concurrency,
        async (relDir): Promise<DirObservation> => {
          throwIfCancelled(token);
          const absolute = joinRemote(root, relDir);
          try {
            if (this.options.mode === 'structure') {
              const meta = await this.options.client.stat(absolute);
              counters.rtts++;
              return { relDir, meta };
            }
            const entries = await this.options.client.readdir(absolute);
            counters.rtts++;
            return { relDir, entries };
          } catch (err) {
            if (isCancelledError(err) || token.isCancellationRequested) {
              throw err;
            }
            this.options.logger.warn(
              t('Remote sweep skipped {0}: {1}', relDir || '.', errorMessage(err))
            );
            return { relDir, failed: true };
          }
        },
        token
      );

      for (const observation of observations) {
        counters.directories++;
        if (observation.failed) {
          continue;
        }
        if (observation.entries) {
          await this.applyEntries(
            observation.relDir,
            observation.entries,
            changed,
            counters,
            baseline,
            root,
            token
          );
        } else {
          await this.applyStructure(
            observation.relDir,
            observation.meta,
            changed,
            counters,
            baseline,
            root,
            token
          );
        }
        if (this.indexed > this.options.maxIndexEntries) {
          this.overflow = true;
          break;
        }
      }
    }

    return {
      changed: [...changed],
      complete: !this.overflow && this.head >= this.queue.length,
      rtts: counters.rtts,
      directories: counters.directories,
      overflow: this.overflow,
      durationMs: Date.now() - startedAt,
    };
  }

  private async applyStructure(
    relDir: string,
    meta: RemoteFileMeta | undefined,
    changed: Set<string>,
    counters: RunCounters,
    baseline: boolean,
    root: string,
    token: vscode.CancellationToken
  ): Promise<void> {
    if (relDir === '') {
      if (!meta?.isDirectory) {
        this.options.logger.warn(t('Remote sweep skipped {0}: {1}', '.', 'remote root is not a directory'));
        return;
      }
      const node = this.nodes.get('');
      if (node && node.mtimeMs === meta.mtimeMs) {
        return;
      }
    } else if (!meta || !meta.isDirectory) {
      // A disappeared / retyped directory only reaches this branch after a
      // successful stat (not-found), so treating it as removal is safe.
      this.removeSubtree(relDir, changed, !baseline);
      if (!baseline) {
        changed.add(relDir);
      }
      return;
    }

    const node = this.ensureNode(relDir);
    const mustExpand = this.pendingExpansion.delete(relDir);
    if (!mustExpand && node.mtimeMs === meta.mtimeMs) {
      return;
    }
    const absolute = joinRemote(root, relDir);
    let entries: RemoteDirEntry[];
    try {
      entries = await this.options.client.readdir(absolute);
    } catch (err) {
      if (isCancelledError(err) || token.isCancellationRequested) {
        throw err;
      }
      // Keep the old mtime so the next sweep retries this directory.
      this.options.logger.warn(
        t('Remote sweep skipped {0}: {1}', relDir || '.', errorMessage(err))
      );
      return;
    }
    counters.rtts++;
    await this.applyEntries(relDir, entries, changed, counters, baseline, root, token);
    node.mtimeMs = meta.mtimeMs;
  }

  private async applyEntries(
    relDir: string,
    entries: readonly RemoteDirEntry[],
    changed: Set<string>,
    counters: RunCounters,
    baseline: boolean,
    root: string,
    token: vscode.CancellationToken
  ): Promise<void> {
    const node = this.ensureNode(relDir);
    const seenFiles = new Set<string>();
    const seenDirs = new Set<string>();

    for (const entry of entries) {
      throwIfCancelled(token);
      if (!isSafeEntryName(entry.name)) {
        this.options.logger.warn(t('Skipped unsafe remote entry name: {0}', JSON.stringify(entry.name)));
        continue;
      }
      const rel = childPath(relDir, entry.name);
      let meta = entry.meta;

      if (meta.isSymbolicLink) {
        try {
          const resolved = await this.options.client.stat(joinRemote(root, rel));
          counters.rtts++;
          if (!resolved) {
            continue;
          }
          if (resolved.isDirectory && !this.options.followDirectorySymlinks) {
            continue;
          }
          if (!resolved.isDirectory && !resolved.isFile) {
            continue;
          }
          meta = resolved;
        } catch (err) {
          if (isCancelledError(err) || token.isCancellationRequested) {
            throw err;
          }
          continue;
        }
      }

      if (meta.isDirectory) {
        if (this.options.matcher.isIgnored(rel, true)) {
          continue;
        }
        seenDirs.add(entry.name);
        const existing = node.dirs.get(entry.name);
        if (existing) {
          existing.mtimeMs = meta.mtimeMs;
        } else {
          const child = createNode(meta.mtimeMs);
          node.dirs.set(entry.name, child);
          this.nodes.set(rel, child);
          this.indexed++;
          this.pendingExpansion.add(rel);
          this.queue.push(rel);
        }
        continue;
      }
      if (!meta.isFile || this.options.matcher.isIgnored(rel, false)) {
        continue;
      }
      seenFiles.add(entry.name);
      const previous = node.files.get(entry.name);
      if (!previous) {
        node.files.set(entry.name, { size: meta.size, mtimeMs: meta.mtimeMs });
        this.indexed++;
        if (!baseline) {
          changed.add(rel);
        }
      } else if (previous.size !== meta.size || previous.mtimeMs !== meta.mtimeMs) {
        node.files.set(entry.name, { size: meta.size, mtimeMs: meta.mtimeMs });
        if (!baseline) {
          changed.add(rel);
        }
      }
    }

    // The listing succeeded, so anything missing from it is genuinely gone.
    for (const name of [...node.files.keys()]) {
      if (seenFiles.has(name)) {
        continue;
      }
      node.files.delete(name);
      this.indexed--;
      if (!baseline) {
        changed.add(childPath(relDir, name));
      }
    }
    for (const name of [...node.dirs.keys()]) {
      if (seenDirs.has(name)) {
        continue;
      }
      const rel = childPath(relDir, name);
      this.removeSubtree(rel, changed, !baseline);
      if (!baseline) {
        changed.add(rel);
      }
    }
  }

  private removeSubtree(relDir: string, changed: Set<string>, report: boolean): void {
    this.pendingExpansion.delete(relDir);
    const parentRel = parentOf(relDir);
    const parent = this.nodes.get(parentRel);
    const node = this.nodes.get(relDir);
    if (parent) {
      parent.dirs.delete(baseName(relDir));
    }
    if (!node) {
      return;
    }
    this.collectFiles(node, relDir, changed, report);
    this.dropNode(relDir, node);
  }

  private collectFiles(
    node: DirNode,
    relDir: string,
    changed: Set<string>,
    report: boolean
  ): void {
    if (report) {
      for (const name of node.files.keys()) {
        changed.add(childPath(relDir, name));
      }
    }
    for (const [name, child] of node.dirs) {
      this.collectFiles(child, childPath(relDir, name), changed, report);
    }
  }

  private dropNode(relDir: string, node: DirNode): void {
    this.nodes.delete(relDir);
    this.indexed--;
    for (const [name, child] of node.dirs) {
      this.dropNode(childPath(relDir, name), child);
    }
  }

  private ensureNode(relDir: string): DirNode {
    const existing = this.nodes.get(relDir);
    if (existing) {
      return existing;
    }
    if (!relDir) {
      this.nodes.set('', this.rootNode);
      return this.rootNode;
    }
    const parent = this.ensureNode(parentOf(relDir));
    const node = createNode(0);
    parent.dirs.set(baseName(relDir), node);
    this.nodes.set(relDir, node);
    this.indexed++;
    return node;
  }

  private resetQueue(): void {
    this.queue = [...this.nodes.keys()];
    this.head = 0;
  }
}
