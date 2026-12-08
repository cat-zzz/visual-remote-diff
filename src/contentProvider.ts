import * as vscode from 'vscode';

export interface RemoteTextLoader {
  getRemoteText(relPath: string): Promise<string>;
}

/**
 * Read-only virtual documents for the remote side of `vscode.diff`.
 * URIs are stable: `vrd-remote:/<relative path>`.
 */
export class RemoteContentProvider implements vscode.TextDocumentContentProvider, vscode.Disposable {
  static readonly scheme = 'vrd-remote';
  private static readonly EMPTY_PATH = '/__vrd_empty__';

  private readonly emitter = new vscode.EventEmitter<vscode.Uri>();
  readonly onDidChange = this.emitter.event;

  constructor(private readonly loader: RemoteTextLoader) {}

  async provideTextDocumentContent(uri: vscode.Uri): Promise<string> {
    if (uri.query.includes('empty=1') || uri.path === RemoteContentProvider.EMPTY_PATH) {
      return '';
    }
    const relPath = uri.path.replace(/^\/+/, '');
    if (!relPath) {
      return '';
    }
    return await this.loader.getRemoteText(relPath);
  }

  static remoteUri(relPath: string): vscode.Uri {
    return vscode.Uri.from({ scheme: RemoteContentProvider.scheme, path: `/${relPath}` });
  }

  static emptyUri(relPath?: string): vscode.Uri {
    const uriPath = relPath ? `/${relPath}` : RemoteContentProvider.EMPTY_PATH;
    return vscode.Uri.from({
      scheme: RemoteContentProvider.scheme,
      path: uriPath,
      query: 'empty=1',
    });
  }

  invalidate(relPath: string): void {
    this.emitter.fire(RemoteContentProvider.remoteUri(relPath));
  }

  dispose(): void {
    this.emitter.dispose();
  }
}
