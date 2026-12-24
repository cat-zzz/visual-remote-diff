import { StringDecoder } from 'string_decoder';
import type { Client, ClientChannel } from 'ssh2';
import * as vscode from 'vscode';
import { t } from '../i18n';
import type { ConnectionConfig } from '../types';
import { errorMessage, type Logger } from '../util';
import { connectSshClient } from './remoteClient';

export interface RemoteTerminalOptions {
  config: ConnectionConfig;
  remoteRoot?: string;
  logger: Logger;
  connect?: typeof connectSshClient;
  onClosed?: () => void;
}

/** Escapes a string as a single-quoted POSIX shell argument. */
export function shellQuote(value: string): string {
  return `'${value.replace(/'/g, `'\\''`)}'`;
}

/** Returns the initial `cd` command for the remote root, or `undefined` to stay in `$HOME`. */
export function buildCdCommand(remoteRoot?: string): string | undefined {
  const trimmed = remoteRoot?.trim();
  if (!trimmed || trimmed === '.' || trimmed === '~') {
    return undefined;
  }
  return `cd ${shellQuote(trimmed)}\n`;
}

/** Interactive SSH shell backed by a `vscode.Pseudoterminal`. */
export class RemoteTerminal implements vscode.Pseudoterminal {
  private readonly writeEmitter = new vscode.EventEmitter<string>();
  private readonly closeEmitter = new vscode.EventEmitter<void | number>();
  private readonly stdoutDecoder = new StringDecoder('utf8');
  private readonly stderrDecoder = new StringDecoder('utf8');
  private client?: Client;
  private stream?: ClientChannel;
  private dimensions: vscode.TerminalDimensions = { columns: 80, rows: 24 };
  private awaitingCloseKey = false;
  private closed = false;
  private closeFired = false;

  readonly onDidWrite = this.writeEmitter.event;
  readonly onDidClose = this.closeEmitter.event;

  constructor(private readonly options: RemoteTerminalOptions) {}

  open(initialDimensions?: vscode.TerminalDimensions): void {
    if (initialDimensions) {
      this.dimensions = initialDimensions;
    }
    void this.start();
  }

  private async start(): Promise<void> {
    const { config, remoteRoot, logger } = this.options;
    const connect = this.options.connect ?? connectSshClient;
    const initialCols = this.dimensions.columns;
    const initialRows = this.dimensions.rows;

    this.write(t('Connecting to {0}@{1}:{2}…', config.username, config.host, config.port) + '\r\n');

    let client: Client;
    try {
      client = await connect(config, logger, {
        onClose: () => {
          if (!this.closed) {
            logger.warn(t('Remote terminal connection closed'));
            this.flushDecoders();
            this.fireClose(0);
          }
        },
        onError: (err) => {
          if (!this.closed) {
            logger.error(t('Remote terminal SSH error'), err);
            this.write(`\r\n\x1b[31m${errorMessage(err)}\x1b[0m\r\n`);
          }
        },
      });
    } catch (err) {
      if (this.closed) {
        return;
      }
      this.showFatalError(t('Failed to open remote terminal'), err);
      return;
    }

    if (this.closed) {
      this.safeEndClient(client);
      return;
    }
    this.client = client;

    let stream: ClientChannel;
    try {
      stream = await new Promise<ClientChannel>((resolve, reject) => {
        client.shell(
          { term: 'xterm-256color', cols: initialCols, rows: initialRows },
          (err, channel) => {
            if (err) {
              reject(err);
            } else {
              resolve(channel);
            }
          }
        );
      });
    } catch (err) {
      if (this.closed) {
        return;
      }
      this.safeEndClient(client);
      this.client = undefined;
      this.showFatalError(t('Failed to start remote shell'), err);
      return;
    }

    if (this.closed) {
      this.safeCloseStream(stream);
      this.safeEndClient(client);
      return;
    }
    this.stream = stream;

    stream.on('data', (chunk: Buffer | string) => {
      if (this.closed) {
        return;
      }
      this.write(typeof chunk === 'string' ? chunk : this.stdoutDecoder.write(chunk));
    });
    stream.stderr?.on('data', (chunk: Buffer | string) => {
      if (this.closed) {
        return;
      }
      this.write(typeof chunk === 'string' ? chunk : this.stderrDecoder.write(chunk));
    });
    stream.on('close', () => {
      if (this.closed) {
        return;
      }
      this.flushDecoders();
      this.stream = undefined;
      const activeClient = this.client;
      this.client = undefined;
      this.safeEndClient(activeClient);
      this.fireClose(0);
    });

    if (this.dimensions.columns !== initialCols || this.dimensions.rows !== initialRows) {
      stream.setWindow(this.dimensions.rows, this.dimensions.columns, 0, 0);
    }

    const cdCommand = buildCdCommand(remoteRoot);
    if (cdCommand) {
      stream.write(cdCommand);
    }
  }

  handleInput(data: string): void {
    if (this.closed) {
      return;
    }
    if (this.awaitingCloseKey) {
      this.fireClose(1);
      return;
    }
    this.stream?.write(data);
  }

  setDimensions(dimensions: vscode.TerminalDimensions): void {
    this.dimensions = dimensions;
    this.stream?.setWindow(dimensions.rows, dimensions.columns, 0, 0);
  }

  close(): void {
    if (this.closed) {
      return;
    }
    this.closed = true;
    const stream = this.stream;
    const client = this.client;
    this.stream = undefined;
    this.client = undefined;
    this.safeCloseStream(stream);
    this.safeEndClient(client);
    this.writeEmitter.dispose();
    this.closeEmitter.dispose();
    this.options.onClosed?.();
  }

  private showFatalError(prefix: string, err: unknown): void {
    const message = `${prefix}: ${errorMessage(err)}`;
    this.options.logger.error(prefix, err);
    this.awaitingCloseKey = true;
    this.write(`\r\n\x1b[31m${message}\x1b[0m\r\n`);
    this.write(`\r\n${t('Press any key to close this terminal.')}\r\n`);
  }

  private flushDecoders(): void {
    const stdoutTail = this.stdoutDecoder.end();
    if (stdoutTail) {
      this.write(stdoutTail);
    }
    const stderrTail = this.stderrDecoder.end();
    if (stderrTail) {
      this.write(stderrTail);
    }
  }

  private write(text: string): void {
    if (!this.closed) {
      this.writeEmitter.fire(text);
    }
  }

  private fireClose(exitCode: number): void {
    if (this.closed || this.closeFired) {
      return;
    }
    this.closeFired = true;
    this.closeEmitter.fire(exitCode);
    this.close();
  }

  private safeCloseStream(stream?: ClientChannel): void {
    if (!stream) {
      return;
    }
    try {
      stream.end();
    } catch {
      /* ignore */
    }
  }

  private safeEndClient(client?: Client): void {
    if (!client) {
      return;
    }
    try {
      client.end();
    } catch {
      /* ignore */
    }
  }
}
