import * as fs from 'fs';
import * as path from 'path';
import * as vscode from 'vscode';
import { ConfigError, resolveConfig, resolveConfigPathForEditing, sftpJsonTemplate } from './config';
import { OverwriteConfirmation, type OverwriteDirection } from './confirm';
import { RemoteContentProvider } from './contentProvider';
import { RemoteDiffScanner } from './scanner';
import { RemoteClient } from './ssh/remoteClient';
import { entriesUnderFolder } from './treeModel';
import {
  DiffTreeDataProvider,
  FileItem,
  FolderItem,
  MessageItem,
  statusLabel,
  type DiffTreeNode,
} from './tree';
import type { DiffEntry, ResolvedConfig, ScanResult } from './types';
import {
  errorMessage,
  formatBytes,
  isCancelledError,
  joinRemote,
  looksBinary,
  mapLimit,
  readFirstBytes,
  type Logger,
} from './util';

const LARGE_REMOTE_FILE = 50 * 1024 * 1024;
const REMOTE_TEXT_CACHE_BYTES = 64 * 1024 * 1024;
const UPLOAD_ACTION = '上传本地覆盖远端';
const DOWNLOAD_ACTION = '下载远端覆盖本地';

/**
 * Owns the remote session, the scan lifecycle and the tree/editor commands.
 */
export class RemoteDiffController implements vscode.Disposable {
  private config?: ResolvedConfig;
  private client?: RemoteClient;
  private clientKey = '';
  private remoteRoot?: string;
  private entries: DiffEntry[] = [];
  private lastSummary = '';
  private scanSeq = 0;
  private scanSource?: vscode.CancellationTokenSource;
  private readonly remoteTextCache = new Map<string, string>();
  private invalidateRemoteDocument?: (relPath: string) => void;
  private disposed = false;
  /** Per-window overwrite confirmation policy; not persisted across windows. */
  private readonly overwriteConfirmation = new OverwriteConfirmation();

  constructor(
    private readonly treeView: vscode.TreeView<DiffTreeNode>,
    private readonly tree: DiffTreeDataProvider,
    private readonly statusBar: vscode.StatusBarItem,
    private readonly logger: Logger
  ) {
    this.treeView.description = '远端视角';
  }

  get isDisposed(): boolean {
    return this.disposed;
  }

  /** Lets the controller refresh open virtual documents after a remote write. */
  setRemoteDocumentInvalidator(invalidate: (relPath: string) => void): void {
    this.invalidateRemoteDocument = invalidate;
  }

  /** Runs a full local/remote scan. `interactive` controls error notifications. */
  async refresh(interactive = true): Promise<void> {
    if (this.disposed) {
      return;
    }
    const seq = ++this.scanSeq;
    this.scanSource?.cancel();
    const source = new vscode.CancellationTokenSource();
    this.scanSource = source;

    this.setStatus('$(sync~spin) Remote Diff', '正在扫描远端差异…');
    this.treeView.message = '正在扫描本地与远端…';

    try {
      const config = await resolveConfig();
      if (seq !== this.scanSeq) {
        return;
      }
      this.applyConfig(config);
      const client = this.requireClient();

      await vscode.window.withProgress(
        {
          location: vscode.ProgressLocation.Notification,
          title: 'Remote Diff：比较本地与远端',
          cancellable: true,
        },
        async (progress, progressToken) => {
          const linked = new vscode.CancellationTokenSource();
          const listeners = [
            progressToken.onCancellationRequested(() => linked.cancel()),
            source.token.onCancellationRequested(() => linked.cancel()),
          ];
          try {
            const result = await new RemoteDiffScanner(config, client, this.logger).scan(
              linked.token,
              progress
            );
            if (seq === this.scanSeq) {
              this.applyResult(result);
            }
          } finally {
            for (const listener of listeners) {
              listener.dispose();
            }
            linked.dispose();
          }
        }
      );
    } catch (err) {
      if (seq !== this.scanSeq) {
        return;
      }
      if (isCancelledError(err) || source.token.isCancellationRequested) {
        this.logger.info('扫描已取消');
        this.treeView.message = undefined;
        if (this.entries.length === 0) {
          this.tree.setMessage(
            new MessageItem(
              '扫描已取消',
              '点击刷新重新扫描',
              'circle-slash',
              '本次扫描已被取消。',
              'visualRemoteDiff.refresh'
            )
          );
        }
        this.setStatus('$(circle-slash) Remote Diff', '扫描已取消，点击刷新');
        return;
      }
      this.handleScanError(err, interactive);
    } finally {
      source.dispose();
      if (seq === this.scanSeq && this.scanSource === source) {
        this.scanSource = undefined;
      }
    }
  }

  cancel(): void {
    this.scanSource?.cancel();
  }

  private applyConfig(config: ResolvedConfig): void {
    const key = JSON.stringify(config.connection);
    if (!this.client || key !== this.clientKey) {
      this.client?.dispose();
      this.client = new RemoteClient(config.connection, this.logger);
      this.clientKey = key;
      this.remoteRoot = undefined;
      this.remoteTextCache.clear();
    }
    this.config = config;
  }

  private applyResult(result: ScanResult): void {
    this.entries = result.entries;
    this.remoteRoot = result.remoteRoot;
    this.remoteTextCache.clear();
    this.lastSummary = [
      `本地 ${result.localFiles} 个文件`,
      `远端 ${result.remoteFiles} 个文件`,
      `内容比对 ${result.contentChecks} 次`,
      `用时 ${(result.durationMs / 1000).toFixed(1)}s`,
    ].join(' · ');
    this.tree.setProjectName(this.config?.workspaceFolder.name ?? '');
    this.tree.setResult(result.entries, this.lastSummary);
    this.treeView.message = undefined;
    this.updateStatusForEntries();
    this.logger.info(
      `扫描完成：${result.entries.length} 个差异（本地 ${result.localFiles}，远端 ${result.remoteFiles}，比对 ${result.contentChecks} 个文件，耗时 ${result.durationMs}ms，远端根目录 ${result.remoteRoot}）`
    );
  }

  private handleScanError(err: unknown, interactive: boolean): void {
    const message = errorMessage(err);
    const isConfig = err instanceof ConfigError;
    const hint = err instanceof ConfigError ? err.hint : undefined;
    this.logger.error('扫描失败', err);
    this.treeView.message = undefined;
    this.tree.setMessage(
      new MessageItem(
        isConfig ? '尚未完成远端配置' : '扫描远端失败',
        message,
        isConfig ? 'plug' : 'error',
        hint ? `${message}\n\n${hint}` : message,
        isConfig ? 'visualRemoteDiff.openConfig' : 'visualRemoteDiff.showOutput'
      )
    );
    this.setStatus(isConfig ? '$(plug) Remote Diff' : '$(alert) Remote Diff', message);
    if (!interactive) {
      return;
    }
    const action = isConfig ? '打开配置' : '显示日志';
    void vscode.window.showErrorMessage(`Remote Diff：${message}`, action).then((choice) => {
      if (choice === '打开配置') {
        void this.openConfig();
      } else if (choice === '显示日志') {
        this.logger.show();
      }
    });
  }

  private setStatus(text: string, tooltip: string): void {
    if (this.disposed) {
      return;
    }
    this.statusBar.text = text;
    this.statusBar.tooltip = tooltip;
  }

  private updateStatusForEntries(): void {
    const count = this.entries.length;
    if (count === 0) {
      this.setStatus('$(check) Remote Diff', `本地与远端一致。\n${this.lastSummary}`);
    } else {
      const modified = this.entries.filter((entry) => entry.status === 'modified').length;
      const localOnly = this.entries.filter((entry) => entry.status === 'localOnly').length;
      const remoteOnly = this.entries.filter((entry) => entry.status === 'remoteOnly').length;
      this.setStatus(
        `$(diff) Remote Diff: ${count}`,
        `${count} 个差异文件（已修改 ${modified}，仅本地 ${localOnly}，仅远端 ${remoteOnly}）\n${this.lastSummary}`
      );
    }
  }

  private requireConfig(): ResolvedConfig {
    if (!this.config) {
      throw new ConfigError('尚未完成扫描，请先刷新差异。');
    }
    return this.config;
  }

  private requireClient(): RemoteClient {
    if (!this.client) {
      throw new ConfigError('尚未连接远端，请先刷新差异。');
    }
    return this.client;
  }

  private async ensureRemoteRoot(): Promise<string> {
    const config = this.requireConfig();
    if (!this.remoteRoot) {
      this.remoteRoot = await this.requireClient().resolveRoot(config.connection.remotePath);
    }
    return this.remoteRoot;
  }

  private localPath(config: ResolvedConfig, relPath: string): string {
    return path.join(config.workspaceFolder.uri.fsPath, ...relPath.split('/'));
  }

  /** Loader used by the virtual document provider. */
  async getRemoteText(relPath: string): Promise<string> {
    const cached = this.remoteTextCache.get(relPath);
    if (cached !== undefined) {
      return cached;
    }
    try {
      const root = await this.ensureRemoteRoot();
      const buffer = await this.requireClient().readFileBuffer(joinRemote(root, relPath));
      const text = buffer.toString('utf8');
      this.storeRemoteText(relPath, text);
      return text;
    } catch (err) {
      this.logger.error(`读取远端文件失败：${relPath}`, err);
      throw new Error(`无法读取远端文件 ${relPath}：${errorMessage(err)}`);
    }
  }

  private storeRemoteText(relPath: string, text: string): void {
    this.remoteTextCache.delete(relPath);
    this.remoteTextCache.set(relPath, text);
    let totalBytes = 0;
    for (const value of this.remoteTextCache.values()) {
      totalBytes += value.length * 2;
    }
    while (totalBytes > REMOTE_TEXT_CACHE_BYTES && this.remoteTextCache.size > 1) {
      const oldest = this.remoteTextCache.keys().next().value as string | undefined;
      if (oldest === undefined) {
        break;
      }
      const removed = this.remoteTextCache.get(oldest);
      this.remoteTextCache.delete(oldest);
      totalBytes -= (removed?.length ?? 0) * 2;
    }
  }

  async openDiff(item: FileItem): Promise<void> {
    const entry = item.entry;
    try {
      const config = this.requireConfig();
      const needsRemote = entry.status !== 'localOnly';
      const needsLocal = entry.status !== 'remoteOnly';

      if (needsRemote) {
        if ((entry.remoteSize ?? 0) > LARGE_REMOTE_FILE) {
          await this.offerLargeRemoteFile(item);
          return;
        }
        const root = await this.ensureRemoteRoot();
        const remoteAbsolute = joinRemote(root, entry.relPath);
        const buffer = await this.requireClient().readFileBuffer(remoteAbsolute);
        if (looksBinary(buffer)) {
          await this.offerBinaryActions(item);
          return;
        }
        this.storeRemoteText(entry.relPath, buffer.toString('utf8'));
      }

      if (needsLocal) {
        const head = await readFirstBytes(this.localPath(config, entry.relPath), 8192);
        if (head && looksBinary(head)) {
          await this.offerBinaryActions(item);
          return;
        }
      }

      const localUri = needsLocal
        ? vscode.Uri.joinPath(config.workspaceFolder.uri, ...entry.relPath.split('/'))
        : RemoteContentProvider.emptyUri(entry.relPath);
      const remoteUri = needsRemote
        ? RemoteContentProvider.remoteUri(entry.relPath)
        : RemoteContentProvider.emptyUri(entry.relPath);
      const title = `${entry.relPath}（${statusLabel(entry.status)}）— 远端 ↔ 本地`;
      await vscode.commands.executeCommand('vscode.diff', remoteUri, localUri, title, {
        preview: true,
      });
    } catch (err) {
      this.reportActionError('打开差异失败', err);
    }
  }

  private async offerLargeRemoteFile(item: FileItem): Promise<void> {
    const entry = item.entry;
    const actions = entry.status === 'localOnly' ? [] : [DOWNLOAD_ACTION];
    const choice = await vscode.window.showWarningMessage(
      `「${entry.relPath}」的远端文件较大（${formatBytes(entry.remoteSize)}），无法读取到编辑器中比较。`,
      ...actions
    );
    if (choice === DOWNLOAD_ACTION) {
      await this.download(item);
    }
  }

  private async offerBinaryActions(item: FileItem): Promise<void> {
    const entry = item.entry;
    const actions: string[] = [];
    if (entry.status !== 'remoteOnly') {
      actions.push(UPLOAD_ACTION);
    }
    if (entry.status !== 'localOnly') {
      actions.push(DOWNLOAD_ACTION);
    }
    const choice = await vscode.window.showWarningMessage(
      `「${entry.relPath}」看起来是二进制文件，无法以文本方式对比。`,
      ...actions
    );
    if (choice === UPLOAD_ACTION) {
      await this.upload(item);
    } else if (choice === DOWNLOAD_ACTION) {
      await this.download(item);
    }
  }

  async upload(item: FileItem | FolderItem): Promise<void> {
    if (item instanceof FolderItem) {
      await this.uploadFolder(item);
      return;
    }
    const entry = item.entry;
    try {
      const config = this.requireConfig();
      if (entry.status === 'remoteOnly') {
        void vscode.window.showInformationMessage('本地不存在该文件，无法上传。请改用“下载远端覆盖本地”。');
        return;
      }
      const localAbsolute = this.localPath(config, entry.relPath);
      const root = await this.ensureRemoteRoot();
      const remoteAbsolute = joinRemote(root, entry.relPath);
      const confirmed = await this.confirmOverwrite(
        'upload',
        `用本地文件覆盖远端文件？\n\n${entry.relPath}\n→ ${remoteAbsolute}`,
        '覆盖远端'
      );
      if (!confirmed) {
        return;
      }
      const localStat = await fs.promises.stat(localAbsolute);
      const client = this.requireClient();
      await vscode.window.withProgress(
        {
          location: vscode.ProgressLocation.Notification,
          title: `Remote Diff：上传 ${entry.relPath}`,
          cancellable: false,
        },
        async () => {
          const data = await fs.promises.readFile(localAbsolute);
          await client.writeFile(remoteAbsolute, data);
          await client.utimes(remoteAbsolute, localStat.mtimeMs);
        }
      );
      this.remoteTextCache.delete(entry.relPath);
      this.invalidateRemoteDocument?.(entry.relPath);
      this.removeEntry(entry.relPath);
      this.logger.info(`已上传 ${entry.relPath} → ${remoteAbsolute}`);
      void vscode.window.setStatusBarMessage(`已上传：${entry.relPath}`, 3000);
    } catch (err) {
      this.reportActionError('上传失败', err);
    }
  }

  async download(item: FileItem | FolderItem): Promise<void> {
    if (item instanceof FolderItem) {
      await this.downloadFolder(item);
      return;
    }
    const entry = item.entry;
    try {
      const config = this.requireConfig();
      if (entry.status === 'localOnly') {
        void vscode.window.showInformationMessage('远端不存在该文件，无法下载。请改用“上传本地覆盖远端”。');
        return;
      }
      const localAbsolute = this.localPath(config, entry.relPath);
      const root = await this.ensureRemoteRoot();
      const remoteAbsolute = joinRemote(root, entry.relPath);
      const confirmed = await this.confirmOverwrite(
        'download',
        `用远端文件覆盖本地文件？\n\n${remoteAbsolute}\n→ ${entry.relPath}`,
        '覆盖本地'
      );
      if (!confirmed) {
        return;
      }
      let cancelled = false;
      await vscode.window.withProgress(
        {
          location: vscode.ProgressLocation.Notification,
          title: `Remote Diff：下载 ${entry.relPath}`,
          cancellable: true,
        },
        async (progress, token) => {
          const client = this.requireClient();
          const buffer = await client.readFileBuffer(remoteAbsolute, token);
          if (token.isCancellationRequested) {
            cancelled = true;
            return;
          }
          progress.report({ message: '正在写入本地文件…' });
          await fs.promises.mkdir(path.dirname(localAbsolute), { recursive: true });
          await fs.promises.writeFile(localAbsolute, buffer);
          if (entry.remoteMtime !== undefined) {
            try {
              await fs.promises.utimes(localAbsolute, new Date(), new Date(entry.remoteMtime));
            } catch {
              /* best effort */
            }
          }
        }
      );
      if (cancelled) {
        this.logger.info(`下载已取消：${entry.relPath}`);
        return;
      }
      this.remoteTextCache.delete(entry.relPath);
      this.removeEntry(entry.relPath);
      this.logger.info(`已下载 ${remoteAbsolute} → ${entry.relPath}`);
      void vscode.window.setStatusBarMessage(`已下载：${entry.relPath}`, 3000);
    } catch (err) {
      if (isCancelledError(err)) {
        this.logger.info('下载已取消');
        return;
      }
      this.reportActionError('下载失败', err);
    }
  }

  /**
   * Asks for overwrite confirmation unless the user chose "覆盖并本窗口内不再提示".
   * The suppression is per direction and stored on this controller instance, so
   * it only lasts for the current VS Code window; new windows prompt again.
   */
  private async confirmOverwrite(
    direction: OverwriteDirection,
    message: string,
    confirmLabel: string
  ): Promise<boolean> {
    const wasSuppressed = this.overwriteConfirmation.suppressedFor(direction);
    const confirmed = await this.overwriteConfirmation.confirm(
      direction,
      message,
      confirmLabel,
      (text, okLabel, skipLabel) =>
        Promise.resolve(
          vscode.window.showWarningMessage(text, { modal: true }, okLabel, skipLabel)
        )
    );
    const isSuppressed = this.overwriteConfirmation.suppressedFor(direction);
    const action = direction === 'upload' ? '上传' : '下载';
    if (!wasSuppressed && isSuppressed) {
      this.logger.info(`本窗口内不再提示${action}覆盖确认。`);
    } else if (wasSuppressed) {
      this.logger.info(`本窗口已跳过${action}覆盖确认。`);
    }
    return confirmed;
  }

  private folderLabel(folder: FolderItem): string {
    return folder.model.relPath ? `${folder.model.relPath}/` : `${folder.model.name}/`;
  }

  /** Uploads every local-only / modified file below a folder (including itself). */
  private async uploadFolder(folder: FolderItem): Promise<void> {
    const label = this.folderLabel(folder);
    const candidates = entriesUnderFolder(this.entries, folder.model.relPath).filter(
      (entry) => entry.status !== 'remoteOnly'
    );
    if (candidates.length === 0) {
      void vscode.window.showInformationMessage(`「${label}」中没有可上传的本地文件。`);
      return;
    }
    try {
      const config = this.requireConfig();
      const root = await this.ensureRemoteRoot();
      const confirmed = await this.confirmOverwrite(
        'upload',
        '用本地文件覆盖远端？' + '\n\n' + `${label} 及其子目录中的 ${candidates.length} 个差异文件将被上传。`,
        '覆盖远端'
      );
      if (!confirmed) {
        return;
      }
      const failures: string[] = [];
      const uploadedPaths: string[] = [];
      let uploaded = 0;
      let cancelled = false;
      await vscode.window.withProgress(
        {
          location: vscode.ProgressLocation.Notification,
          title: `Remote Diff：上传 ${label}`,
          cancellable: true,
        },
        async (progress, token) => {
          const client = this.requireClient();
          try {
            await mapLimit(
              candidates,
              4,
              async (entry) => {
                try {
                  const localAbsolute = this.localPath(config, entry.relPath);
                  const remoteAbsolute = joinRemote(root, entry.relPath);
                  const stat = await fs.promises.stat(localAbsolute);
                  const data = await fs.promises.readFile(localAbsolute);
                  await client.writeFile(remoteAbsolute, data, token);
                  try {
                    await client.utimes(remoteAbsolute, stat.mtimeMs);
                  } catch {
                    /* best effort */
                  }
                  uploaded++;
                  uploadedPaths.push(entry.relPath);
                  this.remoteTextCache.delete(entry.relPath);
                  this.invalidateRemoteDocument?.(entry.relPath);
                  progress.report({
                    message: `${uploaded}/${candidates.length} ${entry.relPath}`,
                  });
                } catch (err) {
                  if (isCancelledError(err)) {
                    throw err;
                  }
                  failures.push(`${entry.relPath}：${errorMessage(err)}`);
                }
              },
              token
            );
          } catch (err) {
            if (isCancelledError(err)) {
              cancelled = true;
              return;
            }
            throw err;
          }
        }
      );
      this.logger.info(`目录上传：${label}，成功 ${uploaded}/${candidates.length}`);
      void vscode.window.setStatusBarMessage(
        `${cancelled ? '上传已取消' : '上传完成'}：${uploaded} 个文件`,
        4000
      );
      if (failures.length > 0) {
        this.reportFolderFailures('上传', failures);
      }
      this.removeEntries(uploadedPaths);
    } catch (err) {
      this.reportActionError('上传目录失败', err);
    }
  }

  /** Downloads every remote-only / modified file below a folder (including itself). */
  private async downloadFolder(folder: FolderItem): Promise<void> {
    const label = this.folderLabel(folder);
    const candidates = entriesUnderFolder(this.entries, folder.model.relPath).filter(
      (entry) => entry.status !== 'localOnly'
    );
    if (candidates.length === 0) {
      void vscode.window.showInformationMessage(`「${label}」中没有可下载的远端文件。`);
      return;
    }
    try {
      const config = this.requireConfig();
      const root = await this.ensureRemoteRoot();
      const confirmed = await this.confirmOverwrite(
        'download',
        '用远端文件覆盖本地？' + '\n\n' + `${label} 及其子目录中的 ${candidates.length} 个差异文件将被下载。`,
        '覆盖本地'
      );
      if (!confirmed) {
        return;
      }
      const failures: string[] = [];
      const downloadedPaths: string[] = [];
      let downloaded = 0;
      let cancelled = false;
      await vscode.window.withProgress(
        {
          location: vscode.ProgressLocation.Notification,
          title: `Remote Diff：下载 ${label}`,
          cancellable: true,
        },
        async (progress, token) => {
          const client = this.requireClient();
          try {
            await mapLimit(
              candidates,
              4,
              async (entry) => {
                try {
                  const localAbsolute = this.localPath(config, entry.relPath);
                  const remoteAbsolute = joinRemote(root, entry.relPath);
                  const buffer = await client.readFileBuffer(remoteAbsolute, token);
                  await fs.promises.mkdir(path.dirname(localAbsolute), { recursive: true });
                  await fs.promises.writeFile(localAbsolute, buffer);
                  if (entry.remoteMtime !== undefined) {
                    try {
                      await fs.promises.utimes(
                        localAbsolute,
                        new Date(),
                        new Date(entry.remoteMtime)
                      );
                    } catch {
                      /* best effort */
                    }
                  }
                  downloaded++;
                  downloadedPaths.push(entry.relPath);
                  this.remoteTextCache.delete(entry.relPath);
                  progress.report({
                    message: `${downloaded}/${candidates.length} ${entry.relPath}`,
                  });
                } catch (err) {
                  if (isCancelledError(err)) {
                    throw err;
                  }
                  failures.push(`${entry.relPath}：${errorMessage(err)}`);
                }
              },
              token
            );
          } catch (err) {
            if (isCancelledError(err)) {
              cancelled = true;
              return;
            }
            throw err;
          }
        }
      );
      this.logger.info(`目录下载：${label}，成功 ${downloaded}/${candidates.length}`);
      void vscode.window.setStatusBarMessage(
        `${cancelled ? '下载已取消' : '下载完成'}：${downloaded} 个文件`,
        4000
      );
      if (failures.length > 0) {
        this.reportFolderFailures('下载', failures);
      }
      this.removeEntries(downloadedPaths);
    } catch (err) {
      this.reportActionError('下载目录失败', err);
    }
  }

  private reportFolderFailures(action: string, failures: readonly string[]): void {
    const sample = failures
      .slice(0, 5)
      .map((item) => `· ${item}`)
      .join('\n');
    const more = failures.length > 5 ? `\n…另有 ${failures.length - 5} 个文件失败` : '';
    this.logger.warn(`${action}目录时有 ${failures.length} 个文件失败：` + '\n' + failures.join('\n'));
    void vscode.window
      .showWarningMessage(
        `Remote Diff：${action}目录时有 ${failures.length} 个文件失败。` + '\n' + sample + more,
        '显示日志'
      )
      .then((choice) => {
        if (choice === '显示日志') {
          this.logger.show();
        }
      });
  }

  async copyRemotePath(item: FileItem): Promise<void> {
    try {
      if (item.entry.status === 'localOnly') {
        void vscode.window.showInformationMessage('该文件只存在于本地，没有远端路径。');
        return;
      }
      const root = await this.ensureRemoteRoot();
      const remotePath = joinRemote(root, item.entry.relPath);
      await vscode.env.clipboard.writeText(remotePath);
      void vscode.window.setStatusBarMessage(`已复制远端路径：${remotePath}`, 3000);
    } catch (err) {
      this.reportActionError('复制远端路径失败', err);
    }
  }

  async openLocalFile(item: FileItem): Promise<void> {
    try {
      const config = this.requireConfig();
      if (item.entry.status === 'remoteOnly') {
        void vscode.window.showInformationMessage('本地不存在该文件。请先下载远端文件。');
        return;
      }
      const uri = vscode.Uri.file(this.localPath(config, item.entry.relPath));
      await vscode.window.showTextDocument(uri, { preview: true });
    } catch (err) {
      this.reportActionError('打开本地文件失败', err);
    }
  }

  async openConfig(): Promise<void> {
    try {
      if (!vscode.workspace.workspaceFolders || vscode.workspace.workspaceFolders.length === 0) {
        const choice = await vscode.window.showWarningMessage(
          'Remote Diff 需要先打开一个项目文件夹，才能创建 .vscode/sftp.json。',
          '打开文件夹',
          '打开设置'
        );
        if (choice === '打开文件夹') {
          await vscode.commands.executeCommand('vscode.openFolder');
        } else if (choice === '打开设置') {
          await vscode.commands.executeCommand(
            'workbench.action.openSettings',
            'visualRemoteDiff.connection'
          );
        }
        return;
      }
      const target = await resolveConfigPathForEditing();
      const uri = vscode.Uri.file(target.path);
      if (!target.exists) {
        await vscode.workspace.fs.createDirectory(vscode.Uri.file(path.dirname(target.path)));
        await vscode.workspace.fs.writeFile(uri, Buffer.from(sftpJsonTemplate(), 'utf8'));
      }
      const document = await vscode.workspace.openTextDocument(uri);
      await vscode.window.showTextDocument(document, { preview: false });
      if (!target.exists) {
        void vscode.window.showInformationMessage(
          '已创建 sftp.json 模板。填写 host、username、remotePath 等字段后，点击“刷新差异”。'
        );
      }
    } catch (err) {
      this.reportActionError('打开配置失败', err);
    }
  }

  onConfigChanged(): void {
    // Invalidate any in-flight scan so its result (computed with the old
    // configuration) is never applied.
    this.scanSeq++;
    this.scanSource?.cancel();
    this.scanSource = undefined;
    this.client?.dispose();
    this.client = undefined;
    this.clientKey = '';
    this.remoteRoot = undefined;
    this.remoteTextCache.clear();
    if (this.disposed) {
      return;
    }
    if (this.entries.length === 0) {
      this.tree.setMessage(
        new MessageItem(
          '配置已变更',
          '请刷新差异',
          'refresh',
          'Remote Diff 配置已变更，点击刷新重新扫描。',
          'visualRemoteDiff.refresh'
        )
      );
    }
    this.setStatus('$(refresh) Remote Diff', '配置已变更，请刷新差异');
    if (this.entries.length > 0) {
      this.treeView.message = '配置已变更，请刷新差异';
    }
  }

  /** Removes freshly synced files locally instead of re-scanning the whole tree. */
  private removeEntries(relPaths: readonly string[]): void {
    if (relPaths.length === 0) {
      return;
    }
    const removed = new Set(relPaths);
    this.entries = this.entries.filter((entry) => !removed.has(entry.relPath));
    this.tree.setResult(this.entries, this.lastSummary);
    this.updateStatusForEntries();
  }

  private removeEntry(relPath: string): void {
    this.removeEntries([relPath]);
  }

  private reportActionError(prefix: string, err: unknown): void {
    const message = `${prefix}：${errorMessage(err)}`;
    this.logger.error(prefix, err);
    void vscode.window.showErrorMessage(`Remote Diff：${message}`, '显示日志').then((choice) => {
      if (choice === '显示日志') {
        this.logger.show();
      }
    });
  }

  dispose(): void {
    this.disposed = true;
    this.scanSource?.cancel();
    this.scanSource?.dispose();
    this.client?.dispose();
    this.client = undefined;
    this.remoteTextCache.clear();
  }
}
