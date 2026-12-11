import type * as vscode from 'vscode';

/** Difference classification for a path that exists on at least one side. */
export type DiffStatus = 'modified' | 'localOnly' | 'remoteOnly';

export interface DiffEntry {
  /** POSIX-style path relative to the workspace root / remote root. */
  relPath: string;
  status: DiffStatus;
  localSize?: number;
  remoteSize?: number;
  /** Local mtime in milliseconds since epoch. */
  localMtime?: number;
  /** Remote mtime in milliseconds since epoch. */
  remoteMtime?: number;
}

/** Incremental changes produced by the diff index for the tree view. */
export interface DiffPatch {
  added: DiffEntry[];
  updated: DiffEntry[];
  removed: string[];
  /** Paths whose remote content may have changed (used to drop cached text). */
  remoteChanged: string[];
}

export interface FileInfo {
  size: number;
  mtimeMs: number;
}

export interface ConnectionConfig {
  host: string;
  port: number;
  username: string;
  password?: string;
  privateKeyPath?: string;
  passphrase?: string;
  /** SSH agent socket path. */
  agent?: string;
  /** Configured remote root. Empty means the login home directory; `~/x` is supported. */
  remotePath: string;
  /** Optional `SHA256:...` or `MD5:...` host key fingerprint. */
  hostFingerprint?: string;
  connectTimeoutMs: number;
}

export interface ResolvedConfig {
  workspaceFolder: vscode.WorkspaceFolder;
  /** Human readable description of where the connection settings came from. */
  source: string;
  connection: ConnectionConfig;
  ignorePatterns: string[];
  concurrency: number;
  compareConcurrency: number;
  ignoreLineEndings: boolean;
  fastFilter: boolean;
  /** 0 means unlimited. */
  maxCompareFileSize: number;
  followDirectorySymlinks: boolean;
  /** Watch local files and update the tree incrementally. */
  watchEnabled: boolean;
  /** Quiet period used to coalesce file events before reconciling. */
  watchDebounceMs: number;
  /** Revalidate the current diff set when the window regains focus. */
  watchFocusRevalidate: boolean;
  /** Periodically sweep remote metadata to discover remote-side changes. */
  remoteSweepEnabled: boolean;
  remoteSweepMode: 'structure' | 'metadata';
  remoteSweepIntervalMs: number;
  remoteSweepMaxIndexEntries: number;
}

export interface ScanResult {
  entries: DiffEntry[];
  localFiles: number;
  remoteFiles: number;
  remoteRoot: string;
  /** Number of file pairs for which content hashes were computed. */
  contentChecks: number;
  durationMs: number;
  /** Remote file metadata captured during the scan (seeds the remote sweep). */
  remoteFileMetadata: Map<string, FileInfo>;
  /** Remote directory mtimes captured during the scan (structure probing). */
  remoteDirMetadata: Map<string, number>;
}
