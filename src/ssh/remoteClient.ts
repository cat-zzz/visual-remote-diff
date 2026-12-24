import * as crypto from 'crypto';
import * as fs from 'fs';
import { posix } from 'path';
import { Client, type ConnectConfig, type FileEntryWithStats, type SFTPWrapper, type Stats } from 'ssh2';
import type { CancellationToken } from 'vscode';
import { t } from '../i18n';
import type { ConnectionConfig } from '../types';
import { throwIfCancelled, type Logger, stripCrBytes, looksBinary } from '../util';

const READ_CHUNK_SIZE = 256 * 1024;
const WRITE_CHUNK_SIZE = 32 * 1024;
const OPERATION_TIMEOUT_MS = 60_000;

export interface RemoteFileMeta {
  size: number;
  mtimeMs: number;
  isDirectory: boolean;
  isFile: boolean;
  isSymbolicLink: boolean;
}

export interface RemoteDirEntry {
  name: string;
  meta: RemoteFileMeta;
}

interface SftpError extends Error {
  code?: number;
}

function isNotFound(err: unknown): boolean {
  const code = (err as SftpError | undefined)?.code;
  // 2 = SSH_FX_NO_SUCH_FILE
  return code === 2;
}

function toMeta(stats: Stats): RemoteFileMeta {
  return {
    size: stats.size,
    mtimeMs: stats.mtime * 1000,
    isDirectory: stats.isDirectory(),
    isFile: stats.isFile(),
    isSymbolicLink: stats.isSymbolicLink(),
  };
}

function sha256Fingerprint(key: Buffer): string {
  return `SHA256:${crypto.createHash('sha256').update(key).digest('base64').replace(/=+$/, '')}`;
}

function md5Fingerprint(key: Buffer): string {
  const hex = crypto.createHash('md5').update(key).digest('hex');
  return `MD5:${(hex.match(/../g) ?? []).join(':')}`;
}

function matchesFingerprint(expected: string, key: Buffer): boolean {
  const normalized = expected.trim();
  if (/^MD5:/i.test(normalized)) {
    return normalized.toLowerCase() === md5Fingerprint(key).toLowerCase();
  }
  const expectedDigest = normalized.replace(/^SHA256:/i, '').replace(/=+$/, '');
  const actualDigest = sha256Fingerprint(key).replace(/^SHA256:/, '');
  return expectedDigest === actualDigest;
}

export interface SshConnectCallbacks {
  onClose?: () => void;
  onError?: (err: Error) => void;
}

/**
 * Opens and authenticates an `ssh2` Client using the resolved connection config.
 * `callbacks` are attached as soon as the handshake finishes so there is never
 * a tick without an `error` listener on the live client.
 */
export async function connectSshClient(
  cfg: ConnectionConfig,
  log: Logger,
  callbacks?: SshConnectCallbacks
): Promise<Client> {
  const client = new Client();
  let fingerprintLogged = false;

  const connectConfig: ConnectConfig = {
    host: cfg.host,
    port: cfg.port,
    username: cfg.username,
    readyTimeout: cfg.connectTimeoutMs,
    keepaliveInterval: 15_000,
    keepaliveCountMax: 3,
    tryKeyboard: Boolean(cfg.password),
    hostVerifier: (key: Buffer) => {
      if (!fingerprintLogged) {
        fingerprintLogged = true;
        log.info(t('Remote host key fingerprint: {0}', sha256Fingerprint(key)));
      }
      if (!cfg.hostFingerprint) {
        return true;
      }
      const matches = matchesFingerprint(cfg.hostFingerprint, key);
      if (!matches) {
        log.error(
          t('Host key fingerprint mismatch: expected {0}, got {1}', cfg.hostFingerprint, sha256Fingerprint(key))
        );
      }
      return matches;
    },
  };

  if (cfg.password) {
    connectConfig.password = cfg.password;
    client.on('keyboard-interactive', (_name, _instructions, _lang, prompts, finish) => {
      finish(prompts.map(() => cfg.password ?? ''));
    });
  }
  if (cfg.agent) {
    connectConfig.agent = cfg.agent;
  }
  if (cfg.privateKeyPath) {
    try {
      connectConfig.privateKey = await fs.promises.readFile(cfg.privateKeyPath);
    } catch (err) {
      throw new Error(
        t('Cannot read private key {0}: {1}', cfg.privateKeyPath, err instanceof Error ? err.message : String(err))
      );
    }
    if (cfg.passphrase) {
      connectConfig.passphrase = cfg.passphrase;
    }
  }

  await new Promise<void>((resolve, reject) => {
    let settled = false;
    const cleanup = (): void => {
      client.removeListener('ready', onReady);
      client.removeListener('error', onError);
    };
    const onReady = (): void => {
      if (settled) return;
      settled = true;
      cleanup();
      if (callbacks?.onClose) {
        client.on('close', callbacks.onClose);
      }
      if (callbacks?.onError) {
        client.on('error', callbacks.onError);
      }
      resolve();
    };
    const onError = (err: Error): void => {
      if (settled) return;
      settled = true;
      cleanup();
      try {
        client.end();
      } catch {
        /* ignore */
      }
      reject(new Error(t('SSH connection failed ({0}@{1}:{2}): {3}', cfg.username, cfg.host, cfg.port, err.message)));
    };
    client.once('ready', onReady);
    client.once('error', onError);
    try {
      client.connect(connectConfig);
    } catch (err) {
      onError(err instanceof Error ? err : new Error(String(err)));
      return;
    }
  });

  return client;
}

/**
 * Thin promise wrapper around an `ssh2` Client/SFTP session.
 * The connection is opened lazily and re-opened transparently after a drop.
 */
export class RemoteClient {
  private client?: Client;
  private sftp?: SFTPWrapper;
  private connecting?: Promise<void>;
  private root?: string;
  private disposed = false;
  private readonly knownDirs = new Set<string>();

  constructor(
    private readonly config: ConnectionConfig,
    private readonly log: Logger
  ) {}

  get isConnected(): boolean {
    return this.sftp !== undefined;
  }

  private async doConnect(): Promise<void> {
    if (this.disposed) {
      throw new Error(t('SSH client is closed'));
    }
    const cfg = this.config;
    const client = await connectSshClient(cfg, this.log, {
      onClose: () => {
        this.sftp = undefined;
        this.client = undefined;
        this.root = undefined;
        this.knownDirs.clear();
        if (!this.disposed) {
          this.log.warn(t('SSH connection closed'));
        }
      },
      onError: (err) => {
        if (!this.disposed) {
          this.log.error(t('SSH connection error'), err);
        }
      },
    });

    if (this.disposed) {
      try {
        client.end();
      } catch {
        /* ignore */
      }
      throw new Error(t('SSH client is closed'));
    }

    this.client = client;
    const sftp = await new Promise<SFTPWrapper>((resolve, reject) => {
      client.sftp((err, session) => {
        if (err) {
          reject(new Error(t('Failed to open SFTP session: {0}', err.message)));
        } else {
          resolve(session);
        }
      });
    });
    if (this.disposed) {
      try {
        sftp.end();
        client.end();
      } catch {
        /* ignore */
      }
      throw new Error(t('SSH client is closed'));
    }
    this.sftp = sftp;
    this.log.info(t('Connected to {0}@{1}:{2}', cfg.username, cfg.host, cfg.port));
  }

  async ensureConnected(): Promise<SFTPWrapper> {
    if (this.sftp) {
      return this.sftp;
    }
    if (!this.connecting) {
      this.connecting = this.doConnect().finally(() => {
        this.connecting = undefined;
      });
    }
    await this.connecting;
    if (!this.sftp) {
      throw new Error(t('SSH connection not ready'));
    }
    return this.sftp;
  }

  dispose(): void {
    this.disposed = true;
    const client = this.client;
    this.sftp = undefined;
    this.client = undefined;
    this.root = undefined;
    this.knownDirs.clear();
    try {
      client?.end();
    } catch {
      /* ignore */
    }
  }

  private async call<T>(
    description: string,
    fn: (sftp: SFTPWrapper, done: (err: Error | null | undefined, result?: T) => void) => void
  ): Promise<T> {
    const sftp = await this.ensureConnected();
    const promise = new Promise<T>((resolve, reject) => {
      fn(sftp, (err, result) => {
        if (err) {
          reject(err);
        } else {
          resolve(result as T);
        }
      });
    });
    return await withTimeout(promise, OPERATION_TIMEOUT_MS, description);
  }

  async stat(remotePath: string): Promise<RemoteFileMeta | undefined> {
    try {
      const stats = await this.call<Stats>(`stat ${remotePath}`, (sftp, done) => {
        sftp.stat(remotePath, (err, value) => done(err, value));
      });
      return toMeta(stats);
    } catch (err) {
      if (isNotFound(err)) {
        return undefined;
      }
      throw err;
    }
  }

  async readdir(remotePath: string): Promise<RemoteDirEntry[]> {
    const list = await this.call<FileEntryWithStats[]>(`readdir ${remotePath}`, (sftp, done) => {
      sftp.readdir(remotePath, (err, value) => done(err, value));
    });
    return list.map((entry) => ({ name: entry.filename, meta: toMeta(entry.attrs) }));
  }

  async realpath(remotePath: string): Promise<string> {
    return await this.call<string>(`realpath ${remotePath}`, (sftp, done) => {
      sftp.realpath(remotePath, (err, value) => done(err, value));
    });
  }

  async utimes(remotePath: string, mtimeMs: number): Promise<void> {
    try {
      await this.call<void>(`utimes ${remotePath}`, (sftp, done) => {
        sftp.utimes(remotePath, new Date(mtimeMs), new Date(mtimeMs), (err) => done(err));
      });
    } catch (err) {
      // Preserving mtime is a best-effort optimization; uploading already succeeded.
      this.log.warn(t('Failed to set remote mtime for {0}: {1}', remotePath, err instanceof Error ? err.message : String(err)));
    }
  }

  /** Resolves and caches the effective remote root (absolute or '.'-relative). */
  async resolveRoot(configured: string, token?: CancellationToken): Promise<string> {
    if (this.root !== undefined) {
      return this.root;
    }
    throwIfCancelled(token);
    const raw = configured.trim();
    let resolved: string;
    if (!raw || raw === '~') {
      resolved = await this.realpath('.');
    } else if (raw.startsWith('~/') || raw.startsWith('~\\')) {
      const home = await this.realpath('.');
      resolved = posix.join(home, raw.slice(2));
    } else if (raw.startsWith('/')) {
      resolved = posix.normalize(raw);
    } else {
      try {
        resolved = await this.realpath(raw);
      } catch {
        resolved = posix.normalize(raw);
      }
    }
    this.root = resolved || '/';
    return this.root;
  }

  async mkdirp(remotePath: string, token?: CancellationToken): Promise<void> {
    const normalized = posix.normalize(remotePath);
    if (this.knownDirs.has(normalized)) {
      return;
    }
    const isAbsolute = normalized.startsWith('/');
    const parts = normalized.split('/').filter((part) => part && part !== '.');
    let current = isAbsolute ? '/' : '';
    for (const part of parts) {
      throwIfCancelled(token);
      current = current === '/' ? `/${part}` : current ? `${current}/${part}` : part;
      if (this.knownDirs.has(current)) {
        continue;
      }
      try {
        await this.call<void>(`mkdir ${current}`, (sftp, done) => {
          sftp.mkdir(current, (err) => done(err));
        });
        this.knownDirs.add(current);
      } catch (err) {
        // The directory may already exist (or a concurrent operation created it).
        const existing = await this.stat(current).catch(() => undefined);
        if (!existing?.isDirectory) {
          throw err;
        }
        this.knownDirs.add(current);
      }
    }
    this.knownDirs.add(normalized);
  }

  /** Deletes a remote file. A missing file is treated as already deleted. */
  async deleteFile(remotePath: string, token?: CancellationToken): Promise<void> {
    throwIfCancelled(token);
    try {
      await this.call<void>(`unlink ${remotePath}`, (sftp, done) => {
        sftp.unlink(remotePath, (err) => done(err));
      });
    } catch (err) {
      if (isNotFound(err)) {
        return;
      }
      throw err;
    }
  }

  async writeFile(
    remotePath: string,
    data: Buffer,
    token?: CancellationToken
  ): Promise<void> {
    const parent = posix.dirname(remotePath);
    if (parent && parent !== '.' && parent !== '/') {
      await this.mkdirp(parent, token);
    }
    const sftp = await this.ensureConnected();
    throwIfCancelled(token);
    const handle = await withTimeout(
      new Promise<Buffer>((resolve, reject) => {
        sftp.open(remotePath, 'w', (err, value) => (err ? reject(err) : resolve(value)));
      }),
      OPERATION_TIMEOUT_MS,
      `open ${remotePath}`
    );
    try {
      let position = 0;
      while (position < data.length) {
        throwIfCancelled(token);
        const chunk = data.subarray(position, Math.min(position + WRITE_CHUNK_SIZE, data.length));
        await withTimeout(
          new Promise<void>((resolve, reject) => {
            sftp.write(handle, chunk, 0, chunk.length, position, (err) => (err ? reject(err) : resolve()));
          }),
          OPERATION_TIMEOUT_MS,
          `write ${remotePath}`
        );
        position += chunk.length;
      }
    } finally {
      await new Promise<void>((resolve) => {
        sftp.close(handle, () => resolve());
      });
    }
  }

  private async withReadHandle<T>(
    remotePath: string,
    token: CancellationToken | undefined,
    fn: (handle: Buffer, sftp: SFTPWrapper) => Promise<T>
  ): Promise<T> {
    const sftp = await this.ensureConnected();
    throwIfCancelled(token);
    const handle = await withTimeout(
      new Promise<Buffer>((resolve, reject) => {
        sftp.open(remotePath, 'r', (err, value) => (err ? reject(err) : resolve(value)));
      }),
      OPERATION_TIMEOUT_MS,
      `open ${remotePath}`
    );
    try {
      return await fn(handle, sftp);
    } finally {
      await new Promise<void>((resolve) => {
        sftp.close(handle, () => resolve());
      });
    }
  }

  private async readChunks(
    remotePath: string,
    token: CancellationToken | undefined,
    onChunk: (chunk: Buffer) => void
  ): Promise<number> {
    return await this.withReadHandle(remotePath, token, async (handle, sftp) => {
      const buffer = Buffer.allocUnsafe(READ_CHUNK_SIZE);
      let position = 0;
      while (true) {
        throwIfCancelled(token);
        const bytesRead = await withTimeout(
          new Promise<number>((resolve, reject) => {
            sftp.read(handle, buffer, 0, buffer.length, position, (err, bytes) =>
              err ? reject(err) : resolve(bytes)
            );
          }),
          OPERATION_TIMEOUT_MS,
          `read ${remotePath}`
        );
        if (bytesRead <= 0) {
          break;
        }
        onChunk(buffer.subarray(0, bytesRead));
        position += bytesRead;
      }
      return position;
    });
  }

  async readFileBuffer(
    remotePath: string,
    token?: CancellationToken
  ): Promise<Buffer> {
    const chunks: Buffer[] = [];
    let total = 0;
    await this.readChunks(remotePath, token, (chunk) => {
      chunks.push(Buffer.from(chunk));
      total += chunk.length;
    });
    return Buffer.concat(chunks, total);
  }

  async hashFile(
    remotePath: string,
    ignoreLineEndings: boolean,
    token?: CancellationToken
  ): Promise<{ hash: string; size: number }> {
    const hash = crypto.createHash('sha256');
    let normalizeEol = ignoreLineEndings;
    let firstChunk = true;
    const size = await this.readChunks(remotePath, token, (chunk) => {
      if (firstChunk) {
        firstChunk = false;
        if (looksBinary(chunk)) {
          normalizeEol = false;
        }
      }
      hash.update(normalizeEol ? stripCrBytes(chunk) : chunk);
    });
    return { hash: hash.digest('hex'), size };
  }
}

function withTimeout<T>(promise: Promise<T>, ms: number, description: string): Promise<T> {
  return new Promise<T>((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error(t('{0} timed out ({1}s)', description, ms / 1000))), ms);
    promise.then(
      (value) => {
        clearTimeout(timer);
        resolve(value);
      },
      (err) => {
        clearTimeout(timer);
        reject(err);
      }
    );
  });
}
