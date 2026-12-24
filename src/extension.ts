import * as vscode from 'vscode';
import { RemoteContentProvider } from './contentProvider';
import { RemoteDiffController } from './controller';
import { t } from './i18n';
import {
  DiffTreeDataProvider,
  FileItem,
  FolderItem,
  MessageItem,
  type DiffTreeNode,
} from './tree';
import { Logger } from './util';

export function activate(context: vscode.ExtensionContext): void {
  const output = vscode.window.createOutputChannel('Remote Diff');
  const logger = new Logger(output);

  const statusBar = vscode.window.createStatusBarItem(vscode.StatusBarAlignment.Right, 100);
  statusBar.name = 'Remote Diff';
  statusBar.text = '$(cloud) Remote Diff';
  statusBar.tooltip = t('Click to refresh remote diff');
  statusBar.command = 'visualRemoteDiff.refresh';
  statusBar.show();

  const treeProvider = new DiffTreeDataProvider();
  const treeView = vscode.window.createTreeView<DiffTreeNode>('visualRemoteDiff.view', {
    treeDataProvider: treeProvider,
    showCollapseAll: true,
  });
  const fileDecorationProvider = vscode.window.registerFileDecorationProvider(treeProvider);

  const controller = new RemoteDiffController(treeView, treeProvider, statusBar, logger);
  const contentProvider = new RemoteContentProvider({
    getRemoteText: (relPath) => controller.getRemoteText(relPath),
  });
  controller.setRemoteDocumentInvalidator((relPath) => contentProvider.invalidate(relPath));

  const fileCommand = (handler: (item: FileItem) => unknown) => (arg: unknown) => {
    if (arg instanceof FileItem) {
      return handler(arg);
    }
    return undefined;
  };

  const diffItemCommand = (handler: (item: FileItem | FolderItem) => unknown) => (arg: unknown) => {
    if (arg instanceof FileItem || arg instanceof FolderItem) {
      return handler(arg);
    }
    return undefined;
  };

  context.subscriptions.push(
    output,
    statusBar,
    treeView,
    treeProvider,
    fileDecorationProvider,
    contentProvider,
    controller,
    vscode.workspace.registerTextDocumentContentProvider(RemoteContentProvider.scheme, contentProvider),
    vscode.commands.registerCommand('visualRemoteDiff.refresh', () => controller.refresh(true)),
    vscode.commands.registerCommand('visualRemoteDiff.cancel', () => controller.cancel()),
    vscode.commands.registerCommand('visualRemoteDiff.openConfig', () => controller.openConfig()),
    vscode.commands.registerCommand('visualRemoteDiff.openRemoteTerminal', () =>
      controller.openRemoteTerminal()
    ),
    vscode.commands.registerCommand('visualRemoteDiff.showOutput', () => logger.show()),
    vscode.commands.registerCommand(
      'visualRemoteDiff.openDiff',
      fileCommand((item) => controller.openDiff(item))
    ),
    vscode.commands.registerCommand(
      'visualRemoteDiff.upload',
      diffItemCommand((item) => controller.upload(item))
    ),
    vscode.commands.registerCommand(
      'visualRemoteDiff.download',
      diffItemCommand((item) => controller.download(item))
    ),
    vscode.commands.registerCommand(
      'visualRemoteDiff.deleteRemote',
      fileCommand((item) => controller.deleteRemote(item))
    ),
    vscode.commands.registerCommand(
      'visualRemoteDiff.copyRemotePath',
      fileCommand((item) => controller.copyRemotePath(item))
    ),
    vscode.commands.registerCommand(
      'visualRemoteDiff.openLocalFile',
      fileCommand((item) => controller.openLocalFile(item))
    )
  );

  const configWatcher = vscode.workspace.createFileSystemWatcher('**/{sftp.json,sftp.jsonc}');
  configWatcher.onDidChange(() => controller.onConfigChanged());
  configWatcher.onDidCreate(() => controller.onConfigChanged());
  configWatcher.onDidDelete(() => controller.onConfigChanged());

  context.subscriptions.push(
    configWatcher,
    vscode.workspace.onDidChangeConfiguration((event) => {
      if (event.affectsConfiguration('visualRemoteDiff')) {
        controller.onConfigChanged();
      }
    })
  );

  const autoRefresh = vscode.workspace
    .getConfiguration('visualRemoteDiff')
    .get<boolean>('autoRefresh', true);
  if (autoRefresh) {
    setTimeout(() => {
      if (!controller.isDisposed) {
        void controller.refresh(false);
      }
    }, 300);
  } else {
    treeProvider.setMessage(
      new MessageItem(
        t('Not Scanned'),
        t('Click refresh to compare'),
        'info',
        t('Click refresh or this item to start scanning.'),
        'visualRemoteDiff.refresh'
      )
    );
  }
}

export function deactivate(): void {
  // Everything is disposed through context.subscriptions.
}
