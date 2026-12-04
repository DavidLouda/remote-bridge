import * as vscode from 'vscode';
import { StringDecoder } from 'string_decoder';
import { ConnectionPool } from '../services/connectionPool';
import { ConnectionConfig } from '../types/connection';

/**
 * Provides an integrated VS Code terminal backed by an SSH shell session.
 * Implements the Pseudoterminal interface for full terminal integration.
 */
export class SshTerminalProvider implements vscode.Pseudoterminal {
    private readonly _onDidWrite = new vscode.EventEmitter<string>();
    readonly onDidWrite = this._onDidWrite.event;

    private readonly _onDidClose = new vscode.EventEmitter<number | void>();
    readonly onDidClose = this._onDidClose.event;

    private readonly _onDidChangeName = new vscode.EventEmitter<string>();
    readonly onDidChangeName = this._onDidChangeName.event;

    private _shellStream: NodeJS.ReadWriteStream | null = null;
    private _closed = false;
    private _lastTouch = 0;
    private _dimensions: { columns: number; rows: number } = { columns: 120, rows: 30 };

    constructor(
        private readonly _config: ConnectionConfig,
        private readonly _pool: ConnectionPool
    ) {}

    /**
     * Open the terminal (called by VS Code when the terminal is created).
     */
    async open(initialDimensions: vscode.TerminalDimensions | undefined): Promise<void> {
        if (initialDimensions) {
            this._dimensions = {
                columns: initialDimensions.columns,
                rows: initialDimensions.rows,
            };
        }

        this._onDidWrite.fire(
            vscode.l10n.t('Connecting to {0}@{1}:{2}...\r\n', this._config.username, this._config.host, String(this._config.port))
        );

        try {
            const adapter = await this._pool.getAdapter(this._config);
            if (this._closed) {
                return;
            }

            if (!adapter.supportsShell || !adapter.shell) {
                // Leave the terminal open so the message stays readable;
                // firing onDidClose would dispose it immediately.
                this._onDidWrite.fire(
                    vscode.l10n.t('This connection does not support interactive shell.\r\n')
                );
                return;
            }

            const stream = await adapter.shell();
            if (this._closed) {
                // Closed while connecting: do not leak the shell channel.
                stream.on('error', () => undefined);
                try { stream.end(); } catch { /* ignore */ }
                try { (stream as unknown as { destroy?: () => void }).destroy?.(); } catch { /* ignore */ }
                return;
            }
            this._shellStream = stream;
            // The shell was opened at a default size; apply the real one.
            this.setDimensions({ columns: this._dimensions.columns, rows: this._dimensions.rows });

            this._onDidChangeName.fire(`SSH: ${this._config.name}`);

            // Pipe remote output to terminal
            // One decoder per terminal: a multi-byte character can be split
            // across data chunks.
            const decoder = new StringDecoder('utf8');
            stream.on('data', (data: Buffer | string) => {
                this._touchPool();
                const text = typeof data === 'string' ? data : decoder.write(data);
                if (text) {
                    this._onDidWrite.fire(text);
                }
            });

            stream.on('close', () => {
                this._onDidClose.fire(0);
            });

            stream.on('error', (err: Error) => {
                this._onDidWrite.fire(
                    `\r\n${vscode.l10n.t('Connection error: {0}', err.message)}\r\n`
                );
                this._shellStream = null;
            });
        } catch (err) {
            const message = err instanceof Error ? err.message : String(err);
            this._onDidWrite.fire(
                `\r\n${vscode.l10n.t('Failed to connect: {0}', message)}\r\n`
            );
            // Keep the terminal open so the reason stays visible; closing it
            // here would dispose it together with the message.
        }
    }

    /**
     * Handle user input (keystrokes) — forward to remote shell.
     */
    handleInput(data: string): void {
        if (this._shellStream) {
            this._touchPool();
            this._shellStream.write(data);
        }
    }

    /**
     * Report activity to the pool (throttled) so its idle monitor does not
     * disconnect a connection that is only used by this interactive shell.
     */
    private _touchPool(): void {
        const now = Date.now();
        if (now - this._lastTouch < 30_000) {
            return;
        }
        this._lastTouch = now;
        this._pool.touch(this._config.id);
    }

    /**
     * Handle terminal resize.
     */
    setDimensions(dimensions: vscode.TerminalDimensions): void {
        this._dimensions = {
            columns: dimensions.columns,
            rows: dimensions.rows,
        };
        // ssh2 ClientChannel supports setWindow; guard against streams that
        // expose the property as a non-function (broken adapters or tests).
        if (this._shellStream && typeof (this._shellStream as { setWindow?: unknown }).setWindow === 'function') {
            try {
                (this._shellStream as unknown as { setWindow: (rows: number, cols: number, height: number, width: number) => void })
                    .setWindow(dimensions.rows, dimensions.columns, 0, 0);
            } catch {
                // Resize failures are non-fatal — keep the terminal open.
            }
        }
    }

    /**
     * Close the terminal.
     */
    close(): void {
        this._closed = true;
        if (this._shellStream) {
            // Detach listeners before ending so a late 'data'/'error'/'close'
            // event from the remote side cannot fire into a disposed emitter,
            // but keep a no-op 'error' listener: an unhandled one would throw.
            try { this._shellStream.removeAllListeners(); } catch { /* ignore */ }
            try { this._shellStream.on('error', () => undefined); } catch { /* ignore */ }
            try { this._shellStream.end(); } catch { /* ignore */ }
            this._shellStream = null;
        }
        this._onDidWrite.dispose();
        this._onDidClose.dispose();
        this._onDidChangeName.dispose();
    }
}

/**
 * Create and open an SSH terminal for a connection.
 */
export function openSshTerminal(
    config: ConnectionConfig,
    pool: ConnectionPool
): vscode.Terminal {
    const pty = new SshTerminalProvider(config, pool);
    const terminal = vscode.window.createTerminal({
        name: `SSH: ${config.name}`,
        pty,
        iconPath: new vscode.ThemeIcon('terminal'),
    });
    terminal.show();
    return terminal;
}
