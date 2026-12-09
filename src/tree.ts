import { posix } from 'path';
import * as vscode from 'vscode';
import { t } from './i18n';
import { buildTreeModel, emptyTreeModel, type FolderModel, type TreeModel } from './treeModel';
import type { DiffEntry, DiffStatus } from './types';
import { formatBytes, formatTimestamp } from './util';

/** Resource URIs used only to inherit file/folder icons from the active icon theme. */
export const FILE_ICON_SCHEME = 'vrd-file';
export const FOLDER_ICON_SCHEME = 'vrd-folder';

function iconUri(scheme: string, relPath: string): vscode.Uri {
  return vscode.Uri.from({ scheme, path: `/${relPath}` });
}

export function statusLabel(status: DiffStatus): string {
  switch (status) {
    case 'modified':
      return t('Modified');
    case 'localOnly':
      return t('Local Only');
    case 'remoteOnly':
      return t('Remote Only');
  }
}

function statusColor(status: DiffStatus): string {
  if (status === 'modified') {
    return 'gitDecoration.modifiedResourceForeground';
  }
  // Remote is always on the left of the diff editor: local-only content is
  // "added" on the right (green), remote-only content is "deleted" (red).
  return status === 'localOnly'
    ? 'gitDecoration.addedResourceForeground'
    : 'gitDecoration.deletedResourceForeground';
}

/**
 * Bumped when the default expansion behavior changes. A new prefix makes VS
 * Code forget expansion state stored by older versions, so folders start
 * collapsed once after upgrading; later refreshes keep the user's state.
 */
const FOLDER_ID_PREFIX = 'folder:v2:';

export class FolderItem {
  readonly kind = 'folder';

  constructor(
    readonly model: FolderModel,
    /** The project root node is expanded on first render. */
    readonly expanded = false
  ) {}

  toTreeItem(): vscode.TreeItem {
    const stats = this.model.stats;

    const state = this.expanded
      ? vscode.TreeItemCollapsibleState.Expanded
      : vscode.TreeItemCollapsibleState.Collapsed;
    const item = new vscode.TreeItem(this.model.name, state);
    item.id = `${this.expanded ? 'root:' : ''}${FOLDER_ID_PREFIX}${this.model.relPath}`;
    item.contextValue = 'diffFolder';
    item.resourceUri = iconUri(FOLDER_ICON_SCHEME, this.model.relPath);

    const tooltip = new vscode.MarkdownString();
    const label = this.model.relPath ? `${this.model.relPath}/` : `${this.model.name}/`;
    tooltip.appendMarkdown(`**${label}**\n\n`);
    tooltip.appendMarkdown(t('Diff files: {0}', stats.total));
    const details: string[] = [];
    if (stats.modified > 0) {
      details.push(t('Modified {0}', stats.modified));
    }
    if (stats.localOnly > 0) {
      details.push(t('Local Only {0}', stats.localOnly));
    }
    if (stats.remoteOnly > 0) {
      details.push(t('Remote Only {0}', stats.remoteOnly));
    }
    if (details.length > 0) {
      tooltip.appendMarkdown(`\n\n${details.join(' · ')}`);
    }
    item.tooltip = tooltip;
    return item;
  }
}

export class FileItem {
  readonly kind = 'file';

  constructor(readonly entry: DiffEntry) {}

  toTreeItem(): vscode.TreeItem {
    const entry = this.entry;
    const name = posix.basename(entry.relPath);

    const item = new vscode.TreeItem(name, vscode.TreeItemCollapsibleState.None);
    item.id = `file:${entry.relPath}`;
    item.contextValue = `diffFile.${entry.status}`;
    item.resourceUri = iconUri(FILE_ICON_SCHEME, entry.relPath);
    item.command = {
      command: 'visualRemoteDiff.openDiff',
      title: t('Open Diff'),
      arguments: [this],
    };
    item.tooltip = buildFileTooltip(entry);
    item.accessibilityInformation = {
      label: `${name}, ${statusLabel(entry.status)}, ${entry.relPath}`,
    };
    return item;
  }
}

function buildFileTooltip(entry: DiffEntry): vscode.MarkdownString {
  const tooltip = new vscode.MarkdownString();
  tooltip.appendMarkdown(`**${entry.relPath}**\n\n`);
  tooltip.appendMarkdown(t('Status: {0}', statusLabel(entry.status)));
  tooltip.appendMarkdown('\n\n');
  tooltip.appendMarkdown(
    entry.localSize === undefined
      ? t('Local: Missing')
      : t('Local: {0} · {1}', formatBytes(entry.localSize), formatTimestamp(entry.localMtime))
  );
  tooltip.appendMarkdown('\n\n');
  tooltip.appendMarkdown(
    entry.remoteSize === undefined
      ? t('Remote: Missing')
      : t('Remote: {0} · {1}', formatBytes(entry.remoteSize), formatTimestamp(entry.remoteMtime))
  );
  return tooltip;
}

export class MessageItem {
  readonly kind = 'message';

  constructor(
    readonly label: string,
    readonly description: string,
    readonly icon: string,
    readonly tooltip: string,
    readonly commandId?: string,
    readonly commandArgs: unknown[] = [],
    readonly iconColor?: string
  ) {}

  toTreeItem(): vscode.TreeItem {
    const item = new vscode.TreeItem(this.label, vscode.TreeItemCollapsibleState.None);
    item.description = this.description;
    item.tooltip = this.tooltip;
    item.iconPath = this.iconColor
      ? new vscode.ThemeIcon(this.icon, new vscode.ThemeColor(this.iconColor))
      : new vscode.ThemeIcon(this.icon);
    item.contextValue = 'diffMessage';
    if (this.commandId) {
      item.command = {
        command: this.commandId,
        title: this.label,
        arguments: this.commandArgs,
      };
    }
    return item;
  }
}

export type DiffTreeNode = FolderItem | FileItem | MessageItem;

export class DiffTreeDataProvider
  implements vscode.TreeDataProvider<DiffTreeNode>, vscode.FileDecorationProvider, vscode.Disposable
{
  private readonly emitter = new vscode.EventEmitter<DiffTreeNode | undefined | void>();
  private readonly decorationEmitter = new vscode.EventEmitter<
    vscode.Uri | vscode.Uri[] | undefined
  >();
  private readonly statusByPath = new Map<string, DiffStatus>();
  private projectName = '';
  private model: TreeModel = emptyTreeModel();
  private message?: MessageItem;

  readonly onDidChangeTreeData = this.emitter.event;
  readonly onDidChangeFileDecorations = this.decorationEmitter.event;

  /** Replaces the diff tree. An empty result shows a "no differences" node. */
  setResult(entries: readonly DiffEntry[], summary?: string): void {
    this.model = buildTreeModel(entries);
    this.statusByPath.clear();
    for (const entry of entries) {
      this.statusByPath.set(entry.relPath, entry.status);
    }
    this.message =
      entries.length === 0
        ? new MessageItem(
            t('No Differences'),
            summary ?? '',
            'check',
            summary ? t('Local and remote match.\n\n{0}', summary) : t('Local and remote match.'),
            'visualRemoteDiff.refresh'
          )
        : undefined;
    this.fire();
  }

  /** Shows a single status / error node instead of the tree. */
  setMessage(message?: MessageItem): void {
    this.model = emptyTreeModel();
    this.statusByPath.clear();
    this.message = message;
    this.fire();
    this.decorationEmitter.fire(undefined);
  }

  /** Name shown on the project root node. */
  setProjectName(name: string): void {
    if (name === this.projectName) {
      return;
    }
    this.projectName = name;
    this.fire();
  }

  /** Colors the file label like Git decorations, while keeping the theme's file icon. */
  provideFileDecoration(uri: vscode.Uri): vscode.FileDecoration | undefined {
    if (uri.scheme !== FILE_ICON_SCHEME) {
      return undefined;
    }
    const relPath = uri.path.startsWith('/') ? uri.path.slice(1) : uri.path;
    const status = this.statusByPath.get(relPath);
    if (!status) {
      return undefined;
    }
    return new vscode.FileDecoration(
      undefined,
      statusLabel(status),
      new vscode.ThemeColor(statusColor(status))
    );
  }

  getChildren(element?: DiffTreeNode): DiffTreeNode[] {
    if (!element) {
      if (this.message) {
        return [this.message];
      }
      const root: FolderModel = {
        kind: 'folder',
        name: this.projectName || t('Project Root'),
        relPath: '',
        folders: this.model.folders,
        files: this.model.files,
        stats: this.model.stats,
      };
      return [new FolderItem(root, true)];
    }
    if (element instanceof FolderItem) {
      const folders = element.model.folders.map((folder) => new FolderItem(folder));
      const files = element.model.files.map((entry) => new FileItem(entry));
      return [...folders, ...files];
    }
    return [];
  }

  getTreeItem(element: DiffTreeNode): vscode.TreeItem {
    return element.toTreeItem();
  }

  refresh(): void {
    this.fire();
  }

  private fire(): void {
    this.emitter.fire();
    this.decorationEmitter.fire(undefined);
  }

  dispose(): void {
    this.emitter.dispose();
    this.decorationEmitter.dispose();
  }
}
