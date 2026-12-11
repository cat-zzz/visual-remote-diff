import * as path from 'path';
import * as vscode from 'vscode';
import type { LocalChange } from './diffIndex';
import { IgnoreMatcher } from './glob';
import { toPosix } from './util';

export interface LocalFileWatcherOptions {
  root: string;
  matcher: IgnoreMatcher;
  /** Quiet period used to coalesce bursts of events. */
  debounceMs: number;
  /** Batch size at which a full scan is cheaper than per-path checks. */
  stormThreshold: number;
  onBatch: (changes: LocalChange[]) => void;
  onStorm: (changes: LocalChange[]) => void;
}

/**
 * Watches the local workspace and turns raw filesystem events into debounced
 * batches of POSIX relative paths. Ignored paths and our own writes are
 * dropped before any remote I/O happens.
 */
export class LocalFileWatcher implements vscode.Disposable {
  private readonly watcher: vscode.FileSystemWatcher;
  private readonly disposables: vscode.Disposable[] = [];
  private readonly pending = new Map<string, LocalChange>();
  private readonly deferred = new Map<string, LocalChange>();
  private readonly selfWrites = new Map<string, number>();
  private timer?: NodeJS.Timeout;
  private maxTimer?: NodeJS.Timeout;
  private paused = false;
  private disposed = false;

  constructor(private readonly options: LocalFileWatcherOptions) {
    this.watcher = vscode.workspace.createFileSystemWatcher(
      new vscode.RelativePattern(vscode.Uri.file(options.root), '**/*')
    );
    this.disposables.push(
      this.watcher,
      this.watcher.onDidCreate((uri) => this.record(uri, 'create')),
      this.watcher.onDidChange((uri) => this.record(uri, 'change')),
      this.watcher.onDidDelete((uri) => this.record(uri, 'delete')),
      vscode.workspace.onDidSaveTextDocument((document) => this.record(document.uri, 'change'))
    );
  }

  /**
   * Suppresses events caused by the extension itself (downloads, created
   * parent folders). The leaf path is suppressed longer than its ancestors so
   * user edits elsewhere in the same folder are not swallowed.
   */
  markSelfWrite(relPath: string, ttlMs = 5000): void {
    if (!relPath) {
      return;
    }
    const now = Date.now();
    this.selfWrites.set(relPath, now + ttlMs);
    const ancestorExpiry = now + Math.min(ttlMs, 1500);
    let current = relPath;
    let index = current.lastIndexOf('/');
    while (index > 0) {
      current = current.slice(0, index);
      this.selfWrites.set(current, ancestorExpiry);
      index = current.lastIndexOf('/');
    }
    if (this.selfWrites.size > 4096) {
      for (const [key, expiry] of this.selfWrites) {
        if (expiry <= now) {
          this.selfWrites.delete(key);
        }
      }
    }
  }

  /** Holds events while a full scan is running; they are replayed on resume. */
  pause(): void {
    if (this.paused || this.disposed) {
      return;
    }
    this.paused = true;
    this.clearTimers();
    for (const [relPath, change] of this.pending) {
      this.deferred.set(relPath, change);
    }
    this.pending.clear();
  }

  resume(): void {
    if (!this.paused || this.disposed) {
      return;
    }
    this.paused = false;
    for (const [relPath, change] of this.deferred) {
      this.pending.set(relPath, change);
    }
    this.deferred.clear();
    if (this.pending.size > 0) {
      this.schedule();
    }
  }

  dispose(): void {
    this.disposed = true;
    this.clearTimers();
    this.pending.clear();
    this.deferred.clear();
    this.selfWrites.clear();
    for (const disposable of this.disposables) {
      disposable.dispose();
    }
    this.disposables.length = 0;
  }

  private record(uri: vscode.Uri, kind: LocalChange['kind']): void {
    if (this.disposed || uri.scheme !== 'file') {
      return;
    }
    const relPath = this.relative(uri.fsPath);
    if (!relPath) {
      return;
    }
    if (this.isSuppressed(relPath) || this.ignored(relPath)) {
      return;
    }
    const change: LocalChange = { relPath, kind };
    const target = this.paused ? this.deferred : this.pending;
    target.set(relPath, change);
    if (!this.paused) {
      this.schedule();
    }
  }

  private relative(fsPath: string): string | undefined {
    const rel = path.relative(this.options.root, fsPath);
    if (!rel || rel === '..' || rel.startsWith(`..${path.sep}`) || path.isAbsolute(rel)) {
      return undefined;
    }
    return toPosix(rel);
  }

  private ignored(relPath: string): boolean {
    const matcher = this.options.matcher;
    if (matcher.isIgnored(relPath, false)) {
      return true;
    }
    let index = relPath.lastIndexOf('/');
    while (index > 0) {
      const ancestor = relPath.slice(0, index);
      if (matcher.isIgnored(ancestor, true)) {
        return true;
      }
      index = ancestor.lastIndexOf('/');
    }
    // Watcher events do not say whether the path is a file or a folder, so
    // folder-only patterns (e.g. `dist/`) are applied to the path as well.
    return matcher.isIgnored(relPath, true);
  }

  private isSuppressed(relPath: string): boolean {
    const expiry = this.selfWrites.get(relPath);
    if (expiry === undefined) {
      return false;
    }
    if (expiry <= Date.now()) {
      this.selfWrites.delete(relPath);
      return false;
    }
    return true;
  }

  private schedule(): void {
    if (this.disposed || this.paused) {
      return;
    }
    if (this.timer) {
      clearTimeout(this.timer);
    }
    if (!this.maxTimer) {
      // Guarantee progress even while files keep changing.
      this.maxTimer = setTimeout(
        () => this.flush(),
        Math.max(this.options.debounceMs * 4, 1500)
      );
    }
    this.timer = setTimeout(() => this.flush(), this.options.debounceMs);
  }

  private flush(): void {
    this.clearTimers();
    if (this.disposed || this.paused) {
      return;
    }
    const changes = [...this.pending.values()];
    this.pending.clear();
    if (changes.length === 0) {
      return;
    }
    if (changes.length >= this.options.stormThreshold) {
      this.options.onStorm(changes);
    } else {
      this.options.onBatch(changes);
    }
  }

  private clearTimers(): void {
    if (this.timer) {
      clearTimeout(this.timer);
      this.timer = undefined;
    }
    if (this.maxTimer) {
      clearTimeout(this.maxTimer);
      this.maxTimer = undefined;
    }
  }
}
