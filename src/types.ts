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
}

export interface ScanResult {
  entries: DiffEntry[];
  localFiles: number;
  remoteFiles: number;
  remoteRoot: string;
  /** Number of file pairs for which content hashes were computed. */
  contentChecks: number;
  durationMs: number;
}
