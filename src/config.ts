import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import * as vscode from 'vscode';
import { t } from './i18n';
import { parseJsonc } from './jsonc';
import type { ConnectionConfig, ResolvedConfig } from './types';

export const DEFAULT_IGNORE_PATTERNS: readonly string[] = [
  '.git',
  '.svn',
  '.hg',
  '.vs',
  '.idea',
  '.vscode',
  '.claude',
  '.codex',
  '.cursor',
  'node_modules',
  'bower_components',
  '__pycache__',
  '.pytest_cache',
  '.mypy_cache',
  '.ruff_cache',
  '.cache',
  'build',
  'dist',
  'out',
  'debug',
  'release',
  'install',
  'third_party',
  'third-party',
  '3rdparty',
  '3rd_party',
  'vendor',
  'target',
  '.DS_Store',
];

const CONFIG_CANDIDATES = [
  '.vscode/sftp.json',
  'sftp.json',
  '.sftp.json',
  '.vscode/sftp.jsonc',
  'sftp.jsonc',
];

const DEFAULT_SFTP_JSON = '.vscode/sftp.json';

export class ConfigError extends Error {
  constructor(
    message: string,
    readonly hint?: string
  ) {
    super(message);
    this.name = 'ConfigError';
  }
}

type JsonObject = Record<string, unknown>;

function isObject(value: unknown): value is JsonObject {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function expandHome(value: string): string {
  if (value === '~') {
    return os.homedir();
  }
  if (value.startsWith('~/') || value.startsWith('~\\')) {
    return path.join(os.homedir(), value.slice(2));
  }
  return value;
}

async function fileExists(filePath: string): Promise<boolean> {
  try {
    await fs.promises.access(filePath, fs.constants.F_OK);
    return true;
  } catch {
    return false;
  }
}

function fileExistsSync(filePath: string): boolean {
  try {
    return fs.existsSync(filePath);
  } catch {
    return false;
  }
}

function pickWorkspaceFolder(): vscode.WorkspaceFolder {
  const folders = vscode.workspace.workspaceFolders;
  if (!folders || folders.length === 0) {
    throw new ConfigError(t('Open a folder first to use Remote Diff.'));
  }

  const wanted = vscode.workspace.getConfiguration('visualRemoteDiff').get<string>('workspaceFolder', '').trim();
  if (wanted) {
    const found = folders.find(
      (folder) =>
        folder.name === wanted ||
        folder.uri.fsPath === wanted ||
        folder.uri.fsPath === path.resolve(wanted) ||
        folder.uri.path.endsWith(`/${wanted}`)
    );
    if (!found) {
      throw new ConfigError(t('Workspace folder not found: {0}', wanted));
    }
    return found;
  }

  if (folders.length > 1) {
    for (const folder of folders) {
      for (const candidate of CONFIG_CANDIDATES) {
        if (fileExistsSync(path.join(folder.uri.fsPath, ...candidate.split('/')))) {
          return folder;
        }
      }
    }
  }
  return folders[0];
}

async function findConfigFile(folder: vscode.WorkspaceFolder, explicitPath: string): Promise<string | undefined> {
  if (explicitPath) {
    const expanded = expandHome(explicitPath);
    const resolved = path.isAbsolute(expanded) ? expanded : path.join(folder.uri.fsPath, expanded);
    if (!(await fileExists(resolved))) {
      throw new ConfigError(
        t('Config file not found: {0}', resolved),
        t('Check the visualRemoteDiff.sftpJsonPath setting.')
      );
    }
    return resolved;
  }
  for (const candidate of CONFIG_CANDIDATES) {
    const resolved = path.join(folder.uri.fsPath, ...candidate.split('/'));
    if (await fileExists(resolved)) {
      return resolved;
    }
  }
  return undefined;
}

async function readConfigFile(configPath: string, profile: string): Promise<JsonObject> {
  let text: string;
  try {
    text = await fs.promises.readFile(configPath, 'utf8');
  } catch (err) {
    throw new ConfigError(t('Cannot read config file: {0}', configPath), String(err));
  }

  let data: unknown;
  try {
    data = parseJsonc(text);
  } catch (err) {
    throw new ConfigError(
      t('Invalid JSON in config file: {0}', configPath),
      err instanceof Error ? err.message : String(err)
    );
  }
  if (!isObject(data)) {
    throw new ConfigError(t('Config file must contain a JSON object: {0}', configPath));
  }

  const profiles = data.profiles;
  if (isObject(profiles)) {
    const names = Object.keys(profiles).filter((name) => isObject(profiles[name]));
    if (names.length === 0) {
      throw new ConfigError(t('No profiles found in sftp.json: {0}', configPath));
    }
    const requested = profile.trim();
    let chosen = requested || (typeof data.defaultProfile === 'string' ? data.defaultProfile : '') || names[0];
    if (!names.includes(chosen)) {
      if (requested) {
        throw new ConfigError(
          t('Profile "{0}" not found in sftp.json', requested),
          t('Available profiles: {0}', names.join(', '))
        );
      }
      chosen = names[0];
    }
    const merged: JsonObject = { ...data, ...(profiles[chosen] as JsonObject) };
    delete merged.profiles;
    return merged;
  }

  return data;
}

function resolvePrivateKeyPath(
  rawPath: string,
  workspaceRoot: string,
  configPath: string | undefined
): string | undefined {
  if (!rawPath) {
    return undefined;
  }
  const expanded = expandHome(rawPath);
  if (path.isAbsolute(expanded)) {
    return expanded;
  }
  const workspaceRelative = path.join(workspaceRoot, expanded);
  if (fileExistsSync(workspaceRelative)) {
    return workspaceRelative;
  }
  if (configPath) {
    const configRelative = path.join(path.dirname(configPath), expanded);
    if (fileExistsSync(configRelative)) {
      return configRelative;
    }
  }
  return workspaceRelative;
}

function toNumber(value: unknown, fallback: number): number {
  const num = typeof value === 'number' ? value : typeof value === 'string' ? Number(value) : NaN;
  return Number.isFinite(num) ? num : fallback;
}

function toString(value: unknown): string {
  return typeof value === 'string' ? value : '';
}

function clampInt(value: number, min: number, max: number, fallback: number): number {
  if (!Number.isFinite(value)) {
    return fallback;
  }
  return Math.min(max, Math.max(min, Math.floor(value)));
}

/** Resolves the effective connection + comparison configuration. */
export async function resolveConfig(): Promise<ResolvedConfig> {
  const folder = pickWorkspaceFolder();
  const settings = vscode.workspace.getConfiguration('visualRemoteDiff', folder.uri);
  const explicitPath = settings.get<string>('sftpJsonPath', '').trim();
  const configPath = await findConfigFile(folder, explicitPath);
  const fileData = configPath
    ? await readConfigFile(configPath, settings.get<string>('profile', ''))
    : undefined;
  const workspaceRoot = folder.uri.fsPath;

  const pickString = (fileKey: string, settingKey: string, fallback = ''): string => {
    if (fileData) {
      const value = toString(fileData[fileKey]).trim();
      if (value) {
        return value;
      }
    }
    const settingValue = settings.get<string>(settingKey, '').trim();
    return settingValue || fallback;
  };

  const host = pickString('host', 'connection.host');
  if (!host) {
    throw new ConfigError(
      configPath ? t('Missing host in sftp.json: {0}', configPath) : t('Remote connection is not configured.'),
      t('Set host, username, and remotePath in .vscode/sftp.json, or configure visualRemoteDiff.connection.* in Settings.')
    );
  }
  const username = pickString('username', 'connection.username');
  if (!username) {
    throw new ConfigError(
      configPath ? t('Missing username in sftp.json: {0}', configPath) : t('Remote username is not configured.'),
      t('Set username in .vscode/sftp.json, or configure visualRemoteDiff.connection.username.')
    );
  }

  const filePort = fileData ? toNumber(fileData.port, 0) : 0;
  const settingPort = settings.get<number>('connection.port', 22);
  const port = clampInt(filePort || settingPort || 22, 1, 65535, 22);

  const password = pickString('password', 'connection.password') || undefined;
  const passphrase = pickString('passphrase', 'connection.passphrase') || undefined;
  const remotePath = pickString('remotePath', 'connection.remotePath');
  const privateKeyRaw = pickString('privateKeyPath', 'connection.privateKeyPath');
  const privateKeyPath = resolvePrivateKeyPath(privateKeyRaw, workspaceRoot, configPath);
  const hostFingerprint = pickString('hostFingerprint', 'hostFingerprint') || undefined;

  const agentSetting = pickString('agent', 'connection.agent');
  const agent = agentSetting || (password || privateKeyPath ? '' : process.env.SSH_AUTH_SOCK) || undefined;

  const connection: ConnectionConfig = {
    host,
    port,
    username,
    password,
    privateKeyPath,
    passphrase,
    agent,
    remotePath,
    hostFingerprint,
    connectTimeoutMs: clampInt(settings.get<number>('connectTimeoutMs', 15000), 1000, 600000, 15000),
  };

  const ignoreFromFile = Array.isArray(fileData?.ignore)
    ? (fileData?.ignore as unknown[]).filter((value): value is string => typeof value === 'string')
    : [];
  const ignoreFromSettings = settings.get<string[]>('ignore', []);
  const useDefaults = settings.get<boolean>('useDefaultIgnores', true);
  const ignorePatterns = [
    ...(useDefaults ? DEFAULT_IGNORE_PATTERNS : []),
    ...ignoreFromFile,
    ...(Array.isArray(ignoreFromSettings) ? ignoreFromSettings : []),
  ];

  return {
    workspaceFolder: folder,
    source: configPath ?? t('VS Code Settings (visualRemoteDiff.connection.*)'),
    connection,
    ignorePatterns,
    concurrency: clampInt(settings.get<number>('concurrency', 6), 1, 32, 6),
    compareConcurrency: clampInt(settings.get<number>('compareConcurrency', 4), 1, 32, 4),
    ignoreLineEndings: settings.get<boolean>('ignoreLineEndings', true),
    fastFilter: settings.get<boolean>('fastFilter', true),
    maxCompareFileSize: Math.max(0, settings.get<number>('maxCompareFileSizeMB', 16)) * 1024 * 1024,
    followDirectorySymlinks: settings.get<boolean>('followDirectorySymlinks', false),
    watchEnabled: settings.get<boolean>('watch.enabled', true),
    watchDebounceMs: clampInt(settings.get<number>('watch.debounceMs', 300), 50, 10000, 300),
    watchFocusRevalidate: settings.get<boolean>('watch.focusRevalidate', true),
    remoteSweepEnabled: settings.get<boolean>('watch.remoteSweep.enabled', false),
    remoteSweepMode:
      settings.get<string>('watch.remoteSweep.mode', 'metadata') === 'structure'
        ? 'structure'
        : 'metadata',
    remoteSweepIntervalMs: clampInt(
      settings.get<number>('watch.remoteSweep.intervalMs', 600000),
      30000,
      86400000,
      600000
    ),
    remoteSweepMaxIndexEntries: clampInt(
      settings.get<number>('watch.remoteSweep.maxIndexEntries', 200000),
      1000,
      10000000,
      200000
    ),
  };
}

/** Path that "Open connection settings" should focus. */
export async function resolveConfigPathForEditing(): Promise<{ path: string; exists: boolean }> {
  const folders = vscode.workspace.workspaceFolders;
  if (!folders || folders.length === 0) {
    throw new ConfigError(t('Open a folder first to configure Remote Diff.'));
  }
  const folder = pickWorkspaceFolder();
  const settings = vscode.workspace.getConfiguration('visualRemoteDiff', folder.uri);
  const explicitPath = settings.get<string>('sftpJsonPath', '').trim();
  if (explicitPath) {
    const expanded = expandHome(explicitPath);
    const resolved = path.isAbsolute(expanded) ? expanded : path.join(folder.uri.fsPath, expanded);
    return { path: resolved, exists: await fileExists(resolved) };
  }
  const existing = await findConfigFile(folder, '');
  if (existing) {
    return { path: existing, exists: true };
  }
  return { path: path.join(folder.uri.fsPath, ...DEFAULT_SFTP_JSON.split('/')), exists: false };
}

export function sftpJsonTemplate(): string {
  return `${JSON.stringify(
    {
      name: 'remote',
      host: 'example.com',
      port: 22,
      username: 'user',
      privateKeyPath: '~/.ssh/id_rsa',
      remotePath: '/home/user/project',
      ignore: ['**/.git/**', '**/node_modules/**'],
    },
    null,
    2
  )}\n`;
}
