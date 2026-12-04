import * as vscode from 'vscode';
import { posix } from 'path';
import { ConnectionManager } from '../../services/connectionManager';
import { ConnectionPool } from '../../services/connectionPool';
import { ConnectionConfig, ConnectionStatus } from '../../types/connection';
import { ExecStreamOptions, RemoteAdapter, isConnectionLostError } from '../../adapters/adapter';
import { esc } from '../../utils/shellCommands';

/** Result of {@link BaseTool._execBounded}. */
export interface BoundedExecResult {
    stdout: string;
    stderr: string;
    /** Exit code, or null when the command was terminated (timeout, cancellation, output cap). */
    exitCode: number | null;
    /** True when stdout/stderr was cut at the output cap (the command was terminated). */
    truncated: boolean;
    /** True when the command was terminated because the timeout elapsed. */
    timedOut: boolean;
}

/**
 * Base class for Language Model Tools that operate on remote connections.
 *
 * Provides shared helpers for resolving connection names/IDs and common
 * constructor parameters so subclasses don't have to duplicate them.
 */
export abstract class BaseTool {
    constructor(
        protected readonly _connectionManager: ConnectionManager,
        protected readonly _pool: ConnectionPool
    ) {}

    /**
     * Find the connection an explicitly supplied id/name refers to:
     * exact id, exact name, then a fuzzy (host/name substring) match that is
     * accepted only when it is unambiguous.
     */
    private _findExplicit(idOrName: string): ConnectionConfig | undefined {
        const exact =
            this._connectionManager.getConnection(idOrName) ||
            this._connectionManager.findConnectionByName(idOrName);
        if (exact) {
            return exact;
        }
        const lower = idOrName.toLowerCase();
        const candidates = this._connectionManager.getConnections().filter((c) => {
            const host = c.host.toLowerCase();
            const name = c.name.toLowerCase();
            return lower.includes(host) || host.includes(lower) ||
                name.includes(lower) || lower.includes(name);
        });
        return candidates.length === 1 ? candidates[0] : undefined;
    }

    /**
     * Resolve a connection by ID, display name, or auto-select.
     *
     * When `idOrName` is provided: exact match → unique fuzzy match, otherwise
     * an error (it never falls back to a different connection).
     * When omitted: auto-selects when exactly one connection is connected,
     * or exactly one connection is configured.
     */
    protected _resolveConnection(idOrName?: string): ConnectionConfig {
        idOrName = idOrName?.trim();
        if (idOrName) {
            const conn = this._findExplicit(idOrName);
            if (conn) {
                return conn;
            }
        }

        const all = this._connectionManager.getConnections();
        const available = all.map((c) => `"${c.name}"`).join(', ');
        const hint = available
            ? vscode.l10n.t('Available connections: {0}', available)
            : vscode.l10n.t('No connections configured.');
        if (idOrName) {
            throw new Error(vscode.l10n.t('Connection "{0}" not found. {1}', idOrName, hint));
        }

        // Auto-select: try single connected, then single configured
        const connected = all.filter(
            (c) => this._pool.getStatus(c.id) === ConnectionStatus.Connected
        );
        if (connected.length === 1) {
            return connected[0];
        }
        if (all.length === 1) {
            return all[0];
        }
        throw new Error(vscode.l10n.t('Multiple connections available — specify connectionName. {0}', hint));
    }

    /**
     * Resolve a connection display name from an ID or name.
     * Falls back to auto-select or the raw input.
     */
    protected _resolveConnectionName(idOrName?: string): string {
        idOrName = idOrName?.trim();
        if (idOrName) {
            const conn = this._findExplicit(idOrName);
            if (conn) {
                return conn.name;
            }
            return idOrName;
        }
        // Auto-select for display purposes
        const all = this._connectionManager.getConnections();
        const connected = all.filter(
            (c) => this._pool.getStatus(c.id) === ConnectionStatus.Connected
        );
        if (connected.length === 1) {
            return connected[0].name;
        }
        if (all.length === 1) {
            return all[0].name;
        }
        return 'unknown';
    }

    /**
     * Returns a short note about the connection mode (Full SSH Access) to include
     * in tool results so the language model knows which commands are allowed.
     */
    protected _modeNote(config: ConnectionConfig): string {
        return config.fullSshAccess
            ? '\n[Connection mode: Full SSH Access — shell read/write/edit commands via remoteRun are allowed on this connection]'
            : '';
    }

    /**
     * Validate that a value supplied by the language model is a positive integer.
     * Throws a localized error if it isn't — these values are interpolated into
     * shell commands (sed line ranges, head/tail counts) and must never reach
     * the wire as `NaN`, negative numbers, or floats.
     */
    protected _validatePositiveInt(value: number | undefined, fieldName: string, max: number = 10_000_000): number | undefined {
        if (value === undefined) {
            return undefined;
        }
        if (!Number.isFinite(value) || !Number.isInteger(value) || value < 1 || value > max) {
            throw new Error(
                vscode.l10n.t('Invalid {0}: must be an integer between 1 and {1}', fieldName, String(max))
            );
        }
        return value;
    }

    /**
     * Default timeout (ms) for chat-tool exec calls.
     * `_withTimeout` only abandons the promise (the remote process may keep
     * running); use `_execBounded` where the command must really be stopped.
     */
    protected static readonly DEFAULT_EXEC_TIMEOUT_MS = 60_000;

    /** Default cap (bytes) for stdout collected by `_execBounded`. */
    protected static readonly DEFAULT_EXEC_MAX_OUTPUT_BYTES = 100 * 1024;

    /**
     * Race a tool-initiated promise against a timeout so a runaway shell
     * command (e.g. an LLM-supplied catastrophic-backtracking grep) cannot
     * stall the chat indefinitely.
     */
    protected _withTimeout<T>(promise: Promise<T>, ms: number = BaseTool.DEFAULT_EXEC_TIMEOUT_MS, label: string = 'operation'): Promise<T> {
        return new Promise<T>((resolve, reject) => {
            const timer = setTimeout(() => {
                reject(new Error(vscode.l10n.t('{0} timed out after {1} ms', label, String(ms))));
            }, ms);
            promise.then(
                (value) => { clearTimeout(timer); resolve(value); },
                (err) => { clearTimeout(timer); reject(err); }
            );
        });
    }

    /**
     * Run a command with a timeout, cancellation and an output cap.
     *
     * Uses `execStream` where available, so a timeout, the user pressing Stop
     * or hitting the output cap stops the remote command (stdin EOF, then the
     * channel is closed; a command that ignores both may keep running).
     * stdin is closed right away, like `exec`, so commands reading stdin get EOF. Adapters without `execStream` fall back to
     * `exec` raced against the timeout (the process is abandoned, not killed).
     *
     * @throws vscode.CancellationError when `token` is cancelled.
     */
    protected async _execBounded(
        adapter: RemoteAdapter,
        command: string,
        options: { token?: vscode.CancellationToken; timeoutMs?: number; maxOutputBytes?: number } = {}
    ): Promise<BoundedExecResult> {
        const timeoutMs = options.timeoutMs ?? BaseTool.DEFAULT_EXEC_TIMEOUT_MS;
        const maxBytes = options.maxOutputBytes ?? BaseTool.DEFAULT_EXEC_MAX_OUTPUT_BYTES;
        const parent = options.token;
        if (parent?.isCancellationRequested) {
            throw new vscode.CancellationError();
        }

        if (!adapter.execStream) {
            if (!adapter.exec) {
                throw new Error('Command execution is not supported by this connection.');
            }
            let timer: ReturnType<typeof setTimeout> | undefined;
            const timeoutSentinel = Symbol('timeout');
            let result;
            try {
                result = await Promise.race([
                    adapter.exec(command),
                    new Promise<typeof timeoutSentinel>((resolve) => {
                        timer = setTimeout(() => resolve(timeoutSentinel), timeoutMs);
                    }),
                ]);
            } finally {
                clearTimeout(timer);
            }
            if (parent?.isCancellationRequested) {
                throw new vscode.CancellationError();
            }
            if (result === timeoutSentinel) {
                return { stdout: '', stderr: '', exitCode: null, truncated: false, timedOut: true };
            }
            const out = BaseTool._capText(result.stdout, maxBytes);
            const errText = BaseTool._capText(result.stderr, maxBytes);
            return {
                stdout: out.text,
                stderr: errText.text,
                exitCode: result.exitCode,
                truncated: out.truncated || errText.truncated,
                timedOut: false,
            };
        }

        const cts = new vscode.CancellationTokenSource();
        const parentListener = parent?.onCancellationRequested(() => cts.cancel());
        let timedOut = false;
        let truncated = false;
        const timer = setTimeout(() => {
            timedOut = true;
            cts.cancel();
        }, timeoutMs);
        const chunks: Buffer[] = [];
        let bytes = 0;
        try {
            const result = await adapter.execStream(
                command,
                (chunk) => {
                    if (truncated) {
                        return;
                    }
                    const room = maxBytes - bytes;
                    if (chunk.length > room) {
                        if (room > 0) {
                            chunks.push(chunk.subarray(0, room));
                            bytes += room;
                        }
                        truncated = true;
                        cts.cancel();
                        return;
                    }
                    chunks.push(chunk);
                    bytes += chunk.length;
                },
                { token: cts.token, maxStderrBytes: maxBytes, closeStdin: true }
            );
            if (parent?.isCancellationRequested) {
                throw new vscode.CancellationError();
            }
            const stderrCap = BaseTool._capText(result.stderr, maxBytes);
            return {
                stdout: Buffer.concat(chunks).toString('utf8'),
                stderr: stderrCap.text,
                exitCode: result.cancelled ? null : result.exitCode,
                truncated: truncated || stderrCap.truncated,
                timedOut,
            };
        } finally {
            clearTimeout(timer);
            parentListener?.dispose();
            cts.dispose();
        }
    }

    private static _capText(text: string, maxBytes: number): { text: string; truncated: boolean } {
        const buf = Buffer.from(text, 'utf8');
        if (buf.length <= maxBytes) {
            return { text, truncated: false };
        }
        return { text: buf.subarray(0, maxBytes).toString('utf8'), truncated: true };
    }

    /**
     * Normalise a path for the connection's server OS. For Windows servers
     * backslashes become '/', and a drive path (`C:\x`, `C:/x`) is expressed
     * in the SFTP form `/C:/x`; '..' can never climb above the drive.
     */
    private static _normalizeForOs(p: string, isWin: boolean): string {
        if (!isWin) {
            return posix.normalize(p);
        }
        const s = p.replace(/\\/g, '/');
        const m = /^\/?([A-Za-z]:)(\/.*)?$/.exec(s);
        if (m) {
            const rest = posix.normalize(m[2] || '/');
            return '/' + m[1] + rest;
        }
        return posix.normalize(s);
    }

    /**
     * Validates that a remote path is within the connection's workspace root (remotePath).
     *
     * Uses posix.normalize() to resolve '..', '.', and duplicate slashes before checking,
     * which prevents path traversal attacks (e.g. /workspace/../../../etc/passwd).
     * For Windows servers, backslashes are treated as separators and drive
     * paths are accepted (returned in the SFTP form `/C:/dir`); the comparison
     * is case-insensitive.
     *
     * When config.remotePath is '/' or empty, no restriction is applied (whole server is workspace).
     * The check is lexical: use `_resolveSymlinks` afterwards to also catch
     * symlinks that point outside the workspace.
     *
     * @throws Error if the path is outside the workspace root.
     * @returns The normalized, validated path.
     */
    protected _ensureWithinWorkspace(inputPath: string, config: ConnectionConfig): string {
        const isWin = config.os === 'windows';
        // .trim() — guard against invisible Unicode chars (e.g. NBSP, ZWSP) from user input.
        const trimmedInput = inputPath.trim();

        // Reject local file:// URIs, local drive paths on non-Windows servers and UNC paths —
        // this tool is for remote servers only.
        if (
            /^file:\/\/\//i.test(trimmedInput) ||
            (!isWin && /^[A-Za-z]:[\\]/.test(trimmedInput)) ||
            /^[\\/]{2}[^\\/]/.test(trimmedInput)
        ) {
            throw new Error(
                `Path "${inputPath}" is a local file path. This tool only works with remote server paths. Use VS Code native tools for local files.`
            );
        }

        // Strip remote-bridge://UUID prefix if the agent included it — extract the bare
        // (percent-decoded) server path.
        let cleanPath = trimmedInput;
        if (cleanPath.startsWith('remote-bridge://')) {
            try {
                cleanPath = vscode.Uri.parse(cleanPath).path || '/';
            } catch {
                const afterScheme = cleanPath.substring('remote-bridge://'.length);
                const slashIndex = afterScheme.indexOf('/');
                cleanPath = slashIndex >= 0 ? afterScheme.substring(slashIndex) : '/';
            }
        }

        if (isWin) {
            cleanPath = cleanPath.replace(/\\/g, '/');
            if (/^[A-Za-z]:(\/|$)/.test(cleanPath)) {
                cleanPath = '/' + cleanPath;
            }
        }

        let rootPath = (config.remotePath || '/').trim();
        if (isWin) {
            rootPath = rootPath.replace(/\\/g, '/');
            if (/^[A-Za-z]:(\/|$)/.test(rootPath)) {
                rootPath = '/' + rootPath;
            }
        }

        // Resolve relative paths against the root (including root '/').
        if (!cleanPath.startsWith('/')) {
            cleanPath = rootPath.replace(/\/+$/, '') + '/' + cleanPath;
        }

        // Always normalize — prevents path traversal via /../
        const normalized = BaseTool._normalizeForOs(cleanPath, isWin);

        // No restriction for the whole-server root or with full SSH access.
        if (rootPath === '/' || config.fullSshAccess) {
            return normalized;
        }

        const normalizedRoot = BaseTool._normalizeForOs(rootPath, isWin).replace(/\/+$/, '');
        const a = isWin ? normalized.toLowerCase() : normalized;
        const r = isWin ? normalizedRoot.toLowerCase() : normalizedRoot;
        if (a === r || a.startsWith(r + '/')) {
            return normalized;
        }
        throw new Error(
            vscode.l10n.t(
                'Path "{0}" is outside the workspace root "{1}". Use paths within the workspace, or enable Full SSH Access in the connection\'s Advanced settings to access any path on the server.',
                inputPath,
                config.remotePath || '/'
            )
        );
    }

    /**
     * Second half of the workspace check: resolve symlinks on the server
     * (`realpath`) and make sure the real target is still inside the real
     * workspace root. Only applies to restricted connections (a workspace root
     * other than '/', no Full SSH access) on exec-capable POSIX servers; in all
     * other cases, or when the path cannot be resolved (e.g. it does not
     * exist yet), the lexical path is returned unchanged. Limitation: on servers
     * without `realpath`/`readlink -f` (e.g. BusyBox) the symlink guard is skipped.
     *
     * @param lexicalPath A path returned by `_ensureWithinWorkspace`.
     * @throws Error if the resolved target is outside the workspace root.
     */
    protected async _resolveSymlinks(lexicalPath: string, config: ConnectionConfig, adapter: RemoteAdapter): Promise<string> {
        const root = (config.remotePath || '/').trim();
        if (
            config.fullSshAccess || root === '/' || config.os === 'windows' ||
            !adapter.supportsExec || !adapter.exec
        ) {
            return lexicalPath;
        }
        const exec = adapter.exec.bind(adapter);
        const probe = async (p: string): Promise<string | undefined> => {
            const q = esc(p, config.os ?? 'linux');
            try {
                const res = await this._withTimeout(
                    exec(`realpath -- ${q} 2>/dev/null || readlink -f -- ${q} 2>/dev/null`),
                    10_000,
                    'realpath'
                );
                const first = res.exitCode === 0 ? res.stdout.split('\n')[0].trim() : '';
                return first.startsWith('/') ? first : undefined;
            } catch (err) {
                // SFTP-only accounts refuse exec, or the probe timed out: fall back to the
                // lexical path. Connection loss is still reported.
                if (err instanceof vscode.CancellationError || isConnectionLostError(err)) {
                    throw err;
                }
                return undefined;
            }
        };
        const realTarget = await probe(lexicalPath);
        if (!realTarget) {
            return lexicalPath;
        }
        const lexicalRoot = posix.normalize(root).replace(/\/+$/, '');
        const realRoot = ((await probe(lexicalRoot)) ?? lexicalRoot).replace(/\/+$/, '');
        if (realTarget === realRoot || realTarget.startsWith(realRoot + '/')) {
            return lexicalPath;
        }
        throw new Error(
            vscode.l10n.t(
                'Path "{0}" is outside the workspace root "{1}". Use paths within the workspace, or enable Full SSH Access in the connection\'s Advanced settings to access any path on the server.',
                lexicalPath,
                config.remotePath || '/'
            )
        );
    }
}
