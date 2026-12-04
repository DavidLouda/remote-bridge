import * as vscode from 'vscode';
import { Client as FTPClient, FileInfo, FileType as FTPFileType } from 'basic-ftp';
import {
    connectForPassiveTransfer,
    enterPassiveModeIPv6,
    parseEpsvResponse,
    parsePasvResponse,
} from 'basic-ftp/dist/transfer';
import { upgradeSocket } from 'basic-ftp/dist/netUtils';
import type { FTPContext, FTPResponse } from 'basic-ftp/dist/FtpContext';
import { Writable, Readable } from 'stream';
import type { Socket } from 'net';
import { TLSSocket, connect as tlsConnect } from 'tls';
import {
    RemoteAdapter,
    RemoteOperationOptions,
    RemoteOperationSource,
    RemoteConnectionLostError,
    looksLikeConnectionLost,
} from './adapter';
import {
    RemoteFileInfo,
    RemoteFileStat,
    ExecResult,
    ConnectionConfig,
} from '../types/connection';
import { TransferTracker } from '../services/transferTracker';
import { PerfLogger } from '../services/perfLogger';
import { createProxySocket } from '../utils/proxyTunnel';

type QueuePriority = 'high' | 'normal' | 'low';

interface QueuedOperation {
    operation: string;
    client: FTPClient;
    queuedAt: number;
    priority: QueuePriority;
    source?: RemoteOperationSource;
    run: (client: FTPClient) => Promise<unknown>;
    resolve: (value: unknown) => void;
    reject: (reason?: unknown) => void;
}

type TransferStrategy = (ftp: FTPContext) => Promise<FTPResponse>;

/** FTP control characters (CR/LF in particular) must never reach the control channel. */
const CONTROL_CHARS = /[\x00-\x1f\x7f]/;

/** Port that conventionally serves implicit-TLS FTPS. */
const IMPLICIT_FTPS_PORT = 990;

/**
 * readFileRange: once this many bytes beyond the requested range have been
 * received, the remainder of the transfer is aborted instead of drained.
 */
const RANGE_ABORT_EXCESS_BYTES = 1024 * 1024;

const LOW_PRIORITY_PROBE_BASENAMES = new Set([
    'pom.xml',
    'build.gradle',
    'pyproject.toml',
    'setup.cfg',
    'tox.ini',
    '.pep8',
    '.pylintrc',
    'pylintrc',
    '.mypy.ini',
    '.flake8',
]);

const LOW_PRIORITY_PROBE_PREFIXES = [
    '/.vscode',
    '/.github',
    '/.claude',
    '/.devcontainer',
    '/.agents',
    '/.git',
    '/node_modules',
];

/**
 * FTP/FTPS adapter using the basic-ftp library.
 * Provides file system access but no command execution or shell.
 *
 * basic-ftp does NOT support concurrent operations on a single client.
 * All FTP commands are serialized through a mutex (_enqueue).
 */
export class FtpAdapter implements RemoteAdapter {
    private _client: FTPClient | null = null;
    private _connected = false;

    /** Priority queues for serialized FTP operations */
    private readonly _highPriorityQueue: QueuedOperation[] = [];
    private readonly _normalPriorityQueue: QueuedOperation[] = [];
    private readonly _lowPriorityQueue: QueuedOperation[] = [];
    private _queueRunning = false;
    private _queueDrainScheduled = false;
    private _keepaliveTimer: ReturnType<typeof setInterval> | null = null;
    private _keepalivePending = false;
    private _lastActivityAt = 0;
    private _preferredTransferStrategy: TransferStrategy | null = null;
    private _proxyPassword: string | undefined;

    private readonly _onDidDisconnect = new vscode.EventEmitter<void>();
    readonly onDidDisconnect = this._onDidDisconnect.event;

    readonly supportsExec = false;
    readonly supportsShell = false;

    private _tracker?: TransferTracker;
    private readonly _prepareTransfer: TransferStrategy = async (ftp) => {
        if (this._preferredTransferStrategy) {
            return this._preferredTransferStrategy(ftp);
        }

        const strategies: Array<{ name: string; run: TransferStrategy }> = [
            { name: 'EPSV', run: (context) => this._enterExtendedPassiveMode(context) },
            { name: 'PASV', run: (context) => this._enterPassiveMode(context) },
        ];

        let lastError: unknown;
        for (const strategy of strategies) {
            try {
                const response = await strategy.run(ftp);
                this._preferredTransferStrategy = strategy.run;
                this._logPerf(`prepareTransfer -> selected ${strategy.name}`);
                return response;
            } catch (err) {
                lastError = err;
                this._logPerf(`prepareTransfer -> ${strategy.name} failed: ${this._perf?.formatError(err) ?? String(err)}`);
            }
        }

        throw new Error(`None of the available transfer strategies work. Last error response was '${lastError}'.`);
    };

    constructor(
        private readonly _config: ConnectionConfig,
        private readonly _getPassword: () => Promise<string | undefined>,
        private readonly _getProxyPassword: () => Promise<string | undefined>,
        tracker?: TransferTracker,
        private readonly _perf?: PerfLogger,
        private readonly _debug: boolean = false
    ) {
        this._tracker = tracker;
    }

    // ─── Connection ──────────────────────────────────────────────

    async connect(): Promise<void> {
        if (this._connected) {
            return;
        }

        const start = Date.now();
        this._logPerf('connect start');

        // Pass timeout (ms) to the constructor — this sets the timeout on
        // the actual connected socket, not on a premature dummy socket.
        const timeoutMs = 30000;
        const client = new FTPClient(timeoutMs);
        client.ftp.verbose = this._debug;
        client.prepareTransfer = this._prepareTransfer;

        try {
            const password = await this._getPassword();

            const isSecure = !!(this._config.secure || this._config.protocol === 'ftps');
            // basic-ftp distinguishes explicit (AUTH TLS) from implicit TLS. Port 990
            // is the implicit-TLS port; everything else uses explicit TLS.
            const implicitTls = isSecure && this._config.port === IMPLICIT_FTPS_PORT;
            const secureOptions = { rejectUnauthorized: !this._config.allowSelfSigned };
            // An empty username means anonymous login (basic-ftp only defaults when undefined).
            const user = this._config.username || 'anonymous';
            const pass = password || (this._config.username ? '' : 'anonymous@');

            if (this._config.proxy) {
                // Pre-connect through the tunnel and drive the FTP handshake manually:
                // client.access() would reset the context and dial the server directly,
                // silently bypassing the proxy. Data connections are tunnelled as well
                // (see _openPassiveDataSocket).
                this._proxyPassword = await this._getProxyPassword();
                const sock = await createProxySocket(
                    this._config.proxy,
                    this._proxyPassword,
                    this._config.host,
                    this._config.port
                );
                const tlsOptions = { ...secureOptions, host: this._config.host };
                let controlSocket: Socket = sock;
                try {
                    if (implicitTls) {
                        controlSocket = await upgradeSocket(sock, tlsOptions);
                    }
                } catch (tlsErr) {
                    sock.destroy();
                    throw tlsErr;
                }
                client.ftp.socket = controlSocket;
                if (implicitTls) {
                    client.ftp.tlsOptions = tlsOptions;
                }
                await (client as unknown as { _handleConnectResponse(): Promise<FTPResponse> })._handleConnectResponse();
                if (isSecure && !implicitTls) {
                    await client.useTLS(tlsOptions);
                }
                await client.sendIgnoringError('OPTS UTF8 ON');
                await client.login(user, pass);
                await client.useDefaultSettings();
            } else {
                await client.access({
                    host: this._config.host,
                    port: this._config.port,
                    user,
                    password: pass,
                    secure: isSecure ? (implicitTls ? 'implicit' : true) : false,
                    // Include the host: basic-ftp only fills it in for explicit TLS, so with
                    // implicit TLS the data connections would verify the cert against 'localhost'.
                    ...(isSecure ? { secureOptions: { ...secureOptions, host: this._config.host } } : {}),
                });
            }

            this._client = client;
            this._connected = true;
            this._touchActivity();
            this._startKeepalive();
            this._logPerf(`connect complete (${Date.now() - start}ms)`);

            // Monitor connection state on the CONNECTED socket
            const socket = client.ftp.socket;
            // Both handlers go through _handleConnectionLost(), which is idempotent,
            // so the pool is notified exactly once per lost connection.
            socket.on('close', () => this._handleConnectionLost());
            socket.on('error', () => this._handleConnectionLost());
        } catch (err) {
            this._stopKeepalive();
            this._logPerf(`connect failed after ${Date.now() - start}ms: ${this._perf?.formatError(err) ?? String(err)}`);
            client.close();
            throw err;
        }
    }

    async disconnect(): Promise<void> {
        const wasConnected = this._connected;
        this._connected = false;
        this._stopKeepalive();
        // Drain pending queued operations with a clear error so callers don't
        // hang waiting for an FTP response we can no longer deliver.
        this._rejectQueuedOperations(new Error(vscode.l10n.t('FTP connection closed')));
        if (this._client) {
            try {
                this._client.close();
            } catch (err) {
                this._logPerf(`disconnect close failed: ${this._perf?.formatError(err) ?? String(err)}`);
            }
            this._client = null;
        }
        if (wasConnected) {
            this._onDidDisconnect.fire();
        }
    }

    isConnected(): boolean {
        return this._connected && this._client !== null;
    }

    /** Drop everything still waiting in the FTP queues with an explicit reason. */
    private _rejectQueuedOperations(reason: Error): void {
        const drain = (queue: QueuedOperation[]): void => {
            while (queue.length > 0) {
                const task = queue.shift();
                if (task) {
                    try {
                        task.reject(reason);
                    } catch {
                        // Receiver already settled — ignore.
                    }
                }
            }
        };
        drain(this._highPriorityQueue);
        drain(this._normalPriorityQueue);
        drain(this._lowPriorityQueue);
    }

    // ─── File System Operations ──────────────────────────────────

    /**
     * Enqueue an FTP operation so that only one runs at a time.
     * basic-ftp throws "Client is closed because User launched a task
     * while another one is still running" when operations overlap.
     */
    private _enqueue<T>(operation: string, fn: (client: FTPClient) => Promise<T>, options?: RemoteOperationOptions): Promise<T> {
        const client = this._requireClient();
        // Preflight: if the underlying socket is already torn down (e.g. server
        // sent FIN while we were idle), fail fast with a typed error so the
        // FileSystemProvider can transparently reconnect and retry instead of
        // propagating an opaque "Client is closed" save failure to VS Code.
        if (!this._connected || this._isClientClosed(client)) {
            this._handleConnectionLost();
            return Promise.reject(new RemoteConnectionLostError(
                vscode.l10n.t('FTP connection lost')
            ));
        }
        const priority = this._inferQueuePriority(operation, options?.source);

        return new Promise<T>((resolve, reject) => {
            this._pushQueuedOperation({
                operation,
                client,
                queuedAt: Date.now(),
                priority,
                source: options?.source,
                run: (activeClient) => fn(activeClient),
                resolve: resolve as (value: unknown) => void,
                reject,
            });
            this._scheduleQueueDrain();
        });
    }

    private _isClientClosed(client: FTPClient): boolean {
        try {
            if ((client as unknown as { closed?: boolean }).closed === true) {
                return true;
            }
            const socket = client.ftp?.socket;
            if (socket && (socket.destroyed || socket.readyState === 'closed')) {
                return true;
            }
        } catch {
            // Defensive: any access failure means we should treat it as closed.
            return true;
        }
        return false;
    }

    /**
     * Mark the adapter as disconnected and notify the pool. Idempotent — safe
     * to call multiple times for the same underlying connection loss.
     */
    private _handleConnectionLost(): void {
        const wasConnected = this._connected;
        this._connected = false;
        this._stopKeepalive();
        if (wasConnected) {
            this._onDidDisconnect.fire();
        }
    }

    private _pushQueuedOperation(task: QueuedOperation): void {
        switch (task.priority) {
            case 'high':
                this._highPriorityQueue.push(task);
                break;
            case 'low':
                this._lowPriorityQueue.push(task);
                break;
            case 'normal':
            default:
                this._normalPriorityQueue.push(task);
                break;
        }
    }

    private _scheduleQueueDrain(): void {
        if (this._queueRunning || this._queueDrainScheduled) {
            return;
        }

        this._queueDrainScheduled = true;
        queueMicrotask(() => {
            this._queueDrainScheduled = false;
            void this._drainQueue();
        });
    }

    private async _drainQueue(): Promise<void> {
        if (this._queueRunning) {
            return;
        }

        this._queueRunning = true;

        try {
            for (;;) {
                const task = this._shiftQueuedOperation();
                if (!task) {
                    return;
                }

                try {
                    const result = await this._executeQueuedOperation(
                        task.operation,
                        task.client,
                        task.queuedAt,
                        task.priority,
                        task.run
                    );
                    task.resolve(result);
                } catch (err) {
                    task.reject(err);
                }
            }
        } finally {
            this._queueRunning = false;
            if (this._hasQueuedOperations()) {
                this._scheduleQueueDrain();
            }
        }
    }

    private _shiftQueuedOperation(): QueuedOperation | undefined {
        return this._highPriorityQueue.shift()
            ?? this._normalPriorityQueue.shift()
            ?? this._lowPriorityQueue.shift();
    }

    private _hasQueuedOperations(): boolean {
        return this._highPriorityQueue.length > 0
            || this._normalPriorityQueue.length > 0
            || this._lowPriorityQueue.length > 0;
    }

    private async _executeQueuedOperation<T>(
        operation: string,
        client: FTPClient,
        queuedAt: number,
        priority: QueuePriority,
        fn: (client: FTPClient) => Promise<T>
    ): Promise<T> {
        const waitMs = Date.now() - queuedAt;
        const start = Date.now();

        try {
            const result = await fn(client);
            this._logPerf(`${operation} -> priority ${priority}, queue ${waitMs}ms, run ${Date.now() - start}ms`);
            return result;
        } catch (err) {
            this._logPerf(`${operation} -> priority ${priority}, queue ${waitMs}ms, failed after ${Date.now() - start}ms: ${this._perf?.formatError(err) ?? String(err)}`);
            // Translate transport-level failures (server FIN, RST, broken pipe,
            // basic-ftp's "Client is closed ...") into a typed error and mark the
            // adapter disconnected so the pool reconnects on the next access.
            if (looksLikeConnectionLost(err)) {
                this._handleConnectionLost();
                throw err instanceof RemoteConnectionLostError
                    ? err
                    : new RemoteConnectionLostError(
                        err instanceof Error ? err.message : String(err),
                        err
                    );
            }
            throw err;
        } finally {
            if (this._connected) {
                this._touchActivity();
            }
        }
    }

    private _inferQueuePriority(operation: string, source?: RemoteOperationSource): QueuePriority {
        if (
            operation.startsWith('writeFile ')
            || operation.startsWith('delete ')
            || operation.startsWith('rename ')
            || operation.startsWith('mkdir ')
            || operation.startsWith('chmod ')
        ) {
            return 'high';
        }

        if (source === 'user') {
            return 'high';
        }

        if (source === 'probe' || source === 'watch' || source === 'keepalive') {
            return 'low';
        }

        if (
            operation.startsWith('readDirectory ')
        ) {
            return 'high';
        }

        const remotePath = this._extractOperationPath(operation);
        if (
            remotePath
            && this._isLowPriorityProbePath(remotePath)
            && (
                operation.startsWith('stat ')
                || operation.startsWith('readFile ')
                || operation.startsWith('readFileRange ')
                || operation.startsWith('exists ')
            )
        ) {
            return 'low';
        }

        return 'normal';
    }

    private _extractOperationPath(operation: string): string | undefined {
        if (operation.startsWith('rename ')) {
            const separator = operation.indexOf(' -> ');
            return separator >= 0 ? operation.slice(separator + 4) : undefined;
        }

        const firstSpace = operation.indexOf(' ');
        return firstSpace >= 0 ? operation.slice(firstSpace + 1) : undefined;
    }

    private _isLowPriorityProbePath(remotePath: string): boolean {
        const normalizedPath = remotePath.toLowerCase();

        for (const prefix of LOW_PRIORITY_PROBE_PREFIXES) {
            if (normalizedPath === prefix || normalizedPath.startsWith(`${prefix}/`)) {
                return true;
            }
        }

        const baseName = normalizedPath.substring(normalizedPath.lastIndexOf('/') + 1);
        return LOW_PRIORITY_PROBE_BASENAMES.has(baseName);
    }

    /** Reject control characters (CR/LF would inject extra commands on the control channel). */
    private _assertSafePath(...paths: string[]): void {
        for (const p of paths) {
            if (CONTROL_CHARS.test(p)) {
                throw new Error(vscode.l10n.t('Invalid remote path: control characters are not allowed'));
            }
        }
    }

    async stat(remotePath: string, options?: RemoteOperationOptions): Promise<RemoteFileStat> {
        this._assertSafePath(remotePath);
        if (remotePath === '/' || remotePath === '') {
            return {
                type: vscode.FileType.Directory,
                ctime: 0,
                mtime: 0,
                size: 0,
            };
        }

        return this._enqueue(`stat ${remotePath}`, (client) => this._statRaw(client, remotePath), options);
    }

    async readDirectory(remotePath: string, options?: RemoteOperationOptions): Promise<RemoteFileInfo[]> {
        this._assertSafePath(remotePath);
        return this._enqueue(`readDirectory ${remotePath}`, async (client) => {
            let list: FileInfo[];
            try {
                list = await client.list(remotePath);
            } catch (err) {
                throw this._mapFtpFsError(err, remotePath);
            } finally {
                try {
                    await client.cd('/');
                } catch {
                    // Ignore CWD reset error
                }
            }

            const result: RemoteFileInfo[] = [];
            for (const item of list) {
                if (item.name === '.' || item.name === '..') {
                    continue;
                }
                result.push({
                    name: item.name,
                    type: await this._resolveListedType(client, remotePath, item),
                    size: item.size,
                    mtime: item.modifiedAt ? item.modifiedAt.getTime() : 0,
                    ctime: 0,
                    mode: item.permissions ? (item.permissions.user << 6) | (item.permissions.group << 3) | item.permissions.world : undefined,
                });
            }
            return result;
        }, options);
    }

    async readFile(remotePath: string, options?: RemoteOperationOptions): Promise<Uint8Array> {
        this._assertSafePath(remotePath);
        return this._enqueue(`readFile ${remotePath}`, async (client) => {
            const chunks: Buffer[] = [];

            const writable = new Writable({
                write(chunk, _encoding, callback) {
                    chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk));
                    callback();
                },
            });

            try {
                await client.downloadTo(writable, remotePath);
            } catch (err) {
                throw this._mapFtpFsError(err, remotePath);
            }
            const result = Buffer.concat(chunks);
            this._tracker?.recordDownload(result.length);
            return result;
        }, options);
    }

    async readFileRange(remotePath: string, start: number, end: number, options?: RemoteOperationOptions): Promise<Uint8Array> {
        this._assertSafePath(remotePath);
        return this._enqueue(`readFileRange ${remotePath}`, async (client) => {
            const chunks: Buffer[] = [];
            let bytesReceived = 0;
            let aborted = false;
            const bytesToRead = end - start + 1;

            const writable = new Writable({
                write(chunk, _encoding, callback) {
                    const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
                    const before = bytesReceived;
                    bytesReceived += buf.length;

                    // Keep only the bytes inside the requested range; drop the rest.
                    if (before < bytesToRead) {
                        chunks.push(bytesReceived <= bytesToRead ? buf : buf.subarray(0, bytesToRead - before));
                    }

                    if (!aborted && bytesReceived - bytesToRead > RANGE_ABORT_EXCESS_BYTES) {
                        // FTP has no ranged RETR end: stop a (potentially huge) transfer
                        // instead of buffering/streaming the whole remainder of the file.
                        aborted = true;
                        callback(new Error('readFileRange: enough data received, aborting transfer'));
                        return;
                    }
                    callback();
                },
            });

            try {
                await client.downloadTo(writable, remotePath, start);
            } catch (err) {
                if (aborted) {
                    // The server still owes us a transfer-complete reply on the control
                    // channel; drop the connection so it cannot be mistaken for the reply
                    // to the next command. The pool reconnects on the next access.
                    client.close();
                    this._handleConnectionLost();
                } else if (bytesReceived < bytesToRead) {
                    // Only ignore the error if we actually received sufficient data
                    throw this._mapFtpFsError(err, remotePath);
                }
            }

            const result = Buffer.concat(chunks).subarray(0, bytesToRead);
            this._tracker?.recordDownload(result.length);
            return result;
        }, options);
    }

    async writeFile(
        remotePath: string,
        content: Uint8Array,
        options: { create: boolean; overwrite: boolean }
    ): Promise<void> {
        this._assertSafePath(remotePath);
        return this._enqueue(`writeFile ${remotePath}`, async (client) => {
            let exists: boolean | undefined;
            if (!options.overwrite || !options.create) {
                exists = await this._existsRaw(client, remotePath);
                if (exists && !options.overwrite) {
                    throw vscode.FileSystemError.FileExists(remotePath);
                }
                if (!exists && !options.create) {
                    throw vscode.FileSystemError.FileNotFound(remotePath);
                }
            }

            // Preserve original permissions when overwriting an existing file.
            // uploadFrom() resets permissions to server defaults; restore them
            // via SITE CHMOD after the upload if the server supports it.
            const originalMode = await this._getUnixModeRaw(client, remotePath);

            // The configured default mode applies to NEW files only. An unknown mode
            // (DOS-style listing, failed listing) does not mean the file is new.
            let applyNewFileMode = false;
            if (originalMode === undefined && this._config.newFileMode !== undefined) {
                if (exists === undefined) {
                    try {
                        exists = await this._existsRaw(client, remotePath);
                    } catch (existsErr) {
                        if (looksLikeConnectionLost(existsErr)) {
                            throw existsErr;
                        }
                        // Unknown: be conservative and leave the permissions alone.
                    }
                }
                applyNewFileMode = exists === false;
            }

            // Temporary write permission: if the file is read-only and the setting
            // is enabled, temporarily add the owner-write bit before uploading, then
            // restore the original mode in a finally block.
            const needsTemporaryWrite =
                originalMode !== undefined &&
                (originalMode & 0o200) === 0 &&
                vscode.workspace.getConfiguration('remoteBridge.files').get<boolean>('temporaryWritePermission', false);

            let temporaryChmodApplied = false;
            if (needsTemporaryWrite) {
                const tmpModeStr = (originalMode! | 0o200).toString(8).padStart(3, '0');
                // Use send() so that an unsupported SITE CHMOD produces a clear error.
                try {
                    await client.send(`SITE CHMOD ${tmpModeStr} ${remotePath}`);
                    temporaryChmodApplied = true;
                } catch {
                    throw new Error(
                        vscode.l10n.t(
                            'File is read-only and the server does not support changing permissions (SITE CHMOD): {0}',
                            remotePath
                        )
                    );
                }
            }

            let uploadStarted = false;
            try {
                // Auto-create parent directories (FTP doesn't do this implicitly).
                // basic-ftp's ensureDir() walks the tree by changing CWD; if any step
                // fails we MUST reset CWD back to root, otherwise the next queued op
                // inherits an unpredictable working directory and breaks relative paths.
                const parentDir = remotePath.substring(0, remotePath.lastIndexOf('/')) || '/';
                if (parentDir !== '/') {
                    try {
                        await client.ensureDir(parentDir);
                    } finally {
                        try {
                            await client.cd('/');
                        } catch (cdErr) {
                            this._logPerf(`writeFile ${remotePath} -> failed to reset CWD to /: ${this._perf?.formatError(cdErr) ?? String(cdErr)}`);
                        }
                    }
                }

                uploadStarted = true;
                const readable = Readable.from(Buffer.from(content));
                await client.uploadFrom(readable, remotePath);
                this._tracker?.recordUpload(content.length);
            } finally {
                // Restore the original mode (best-effort), also when a step after the
                // temporary chmod failed, so a read-only file is never left writable.
                if (originalMode !== undefined) {
                    if (temporaryChmodApplied || uploadStarted) {
                        const modeStr = originalMode.toString(8).padStart(3, '0');
                        await client.sendIgnoringError(`SITE CHMOD ${modeStr} ${remotePath}`);
                    }
                } else if (applyNewFileMode && uploadStarted) {
                    // New file: apply the configured default permissions.
                    const modeStr = this._config.newFileMode!.toString(8).padStart(3, '0');
                    await client.sendIgnoringError(`SITE CHMOD ${modeStr} ${remotePath}`);
                }
            }
        });
    }

    async delete(remotePath: string, options: { recursive: boolean }): Promise<void> {
        this._assertSafePath(remotePath);
        return this._enqueue(`delete ${remotePath}`, async (client) => {
            const listedStat = await this._tryStatFromParentListingRaw(client, remotePath);
            const stats = listedStat ?? await this._statRaw(client, remotePath);

            if (stats.type === vscode.FileType.Directory) {
                await this._deleteDirectoryRaw(client, remotePath, options);
                return;
            }

            try {
                await client.remove(remotePath);
            } catch (err) {
                const retryStat = listedStat ?? await this._tryStatFromParentListingRaw(client, remotePath);
                if (retryStat?.type === vscode.FileType.Directory && this._isDirectoryLikeDeleteError(err)) {
                    this._logPerf(`delete ${remotePath} -> retrying as directory after file delete error`);
                    await this._deleteDirectoryRaw(client, remotePath, options);
                    return;
                }
                throw this._mapFtpFsError(err, remotePath);
            }
        });
    }

    async rename(oldPath: string, newPath: string, options: { overwrite: boolean }): Promise<void> {
        this._assertSafePath(oldPath, newPath);
        return this._enqueue(`rename ${oldPath} -> ${newPath}`, async (client) => {
            if (!options.overwrite) {
                const exists = await this._existsRaw(client, newPath);
                if (exists) {
                    throw vscode.FileSystemError.FileExists(newPath);
                }
            }

            try {
                await client.rename(oldPath, newPath);
            } catch (err) {
                // If the rename collides on the target, surface the target path.
                if (this._isExistingPathError(err)) {
                    throw vscode.FileSystemError.FileExists(newPath);
                }
                throw this._mapFtpFsError(err, oldPath);
            }
        });
    }

    async mkdir(remotePath: string): Promise<void> {
        this._assertSafePath(remotePath);
        return this._enqueue(`mkdir ${remotePath}`, async (client) => {
            // Create parent directories as needed (mkdir -p semantics).
            // FTP MKD does not create intermediate directories — many servers
            // simply return 550 if a parent is missing. Walk the path and MKD
            // each segment, ignoring "already exists" responses (550/521).
            const segments = remotePath.split('/').filter(Boolean);
            if (segments.length === 0) {
                return;
            }

            let current = '';
            for (const segment of segments) {
                current += '/' + segment;
                let createdNow = false;
                try {
                    await client.send('MKD ' + current);
                    createdNow = true;
                } catch (err) {
                    if (this._isExistingPathError(err)) {
                        // Directory (or file) already exists at this segment — keep walking.
                        continue;
                    }
                    if (looksLikeConnectionLost(err)) {
                        throw err;
                    }
                    // Some servers (e.g. vsftpd) answer a bare "550 Create directory
                    // operation failed." for an existing directory. Verify the state.
                    if (await this._isDirectoryRaw(client, current)) {
                        continue;
                    }
                    const existing = await this._statRaw(client, current).catch((statErr: unknown) => {
                        if (looksLikeConnectionLost(statErr)) {
                            throw statErr;
                        }
                        return undefined;
                    });
                    if (existing) {
                        throw vscode.FileSystemError.FileExists(current);
                    }
                    // The segment does not exist, so this is not "not found": most
                    // likely the server denies creating it.
                    if (this._extractFtpResponseCode(err) === 550) {
                        throw vscode.FileSystemError.NoPermissions(err instanceof Error ? err.message : String(err));
                    }
                    throw this._mapFtpFsError(err, current);
                }

                if (createdNow && this._config.newDirectoryMode !== undefined) {
                    const modeStr = this._config.newDirectoryMode.toString(8).padStart(3, '0');
                    await client.sendIgnoringError(`SITE CHMOD ${modeStr} ${current}`);
                }
            }
        });
    }

    // ─── Not Supported ──────────────────────────────────────────

    async getUnixMode(remotePath: string): Promise<number | undefined> {
        this._assertSafePath(remotePath);
        return this._enqueue(`getUnixMode ${remotePath}`, (client) => this._getUnixModeRaw(client, remotePath));
    }

    async chmod(remotePath: string, mode: number): Promise<void> {
        this._assertSafePath(remotePath);
        return this._enqueue(`chmod ${remotePath}`, async (client) => {
            const modeStr = mode.toString(8).padStart(3, '0');
            try {
                await client.send(`SITE CHMOD ${modeStr} ${remotePath}`);
            } catch (err) {
                if (looksLikeConnectionLost(err)) {
                    throw err;
                }
                throw new Error(
                    vscode.l10n.t(
                        'The server rejected the permission change (SITE CHMOD) for {0}: {1}',
                        remotePath,
                        err instanceof Error ? err.message : String(err)
                    )
                );
            }
        });
    }

    /** Best-effort chmod used while copying: servers without SITE CHMOD must not fail the copy. */
    private async _chmodBestEffort(remotePath: string, mode: number): Promise<void> {
        return this._enqueue(`chmod ${remotePath}`, async (client) => {
            const modeStr = mode.toString(8).padStart(3, '0');
            await client.sendIgnoringError(`SITE CHMOD ${modeStr} ${remotePath}`);
        });
    }

    async copy(src: string, dst: string, options: { overwrite: boolean }): Promise<void> {
        this._assertSafePath(src, dst);
        const srcStat = await this.stat(src);

        if (srcStat.type === vscode.FileType.Directory) {
            const destinationExists = await this._enqueue(`exists ${dst}`, (client) => this._existsRaw(client, dst));
            if (destinationExists) {
                if (!options.overwrite) {
                    throw vscode.FileSystemError.FileExists(dst);
                }
                await this.delete(dst, { recursive: true });
            }

            await this.mkdir(dst);
            const dirMode = await this.getUnixMode(src);

            const entries = await this.readDirectory(src);
            for (const entry of entries) {
                const childSrc = `${src === '/' ? '' : src}/${entry.name}`;
                const childDst = `${dst === '/' ? '' : dst}/${entry.name}`;
                await this.copy(childSrc, childDst, { overwrite: false });
            }
            // Apply the source mode last: a read-only source directory would
            // otherwise make the copy fail while uploading its children.
            if (dirMode !== undefined) {
                await this._chmodBestEffort(dst, dirMode);
            }
            return;
        }

        const [content, srcMode] = await Promise.all([
            this.readFile(src),
            this.getUnixMode(src),
        ]);
        await this.writeFile(dst, content, { create: true, overwrite: options.overwrite });
        if (srcMode !== undefined) {
            await this._chmodBestEffort(dst, srcMode);
        }
    }

    async exec(_command: string): Promise<ExecResult> {
        throw new Error(vscode.l10n.t('Command execution is not supported over FTP'));
    }

    async shell(): Promise<NodeJS.ReadWriteStream> {
        throw new Error(vscode.l10n.t('Interactive shell is not supported over FTP'));
    }

    // ─── Private Helpers ─────────────────────────────────────────

    private _requireClient(): FTPClient {
        if (!this._client || !this._connected) {
            throw new Error(vscode.l10n.t('Not connected'));
        }
        return this._client;
    }

    /** EPSV: data connection goes to the control host (through the proxy, if any). */
    private async _enterExtendedPassiveMode(ftp: FTPContext): Promise<FTPResponse> {
        if (!this._config.proxy) {
            return enterPassiveModeIPv6(ftp);
        }
        const response = await ftp.request('EPSV');
        await this._openPassiveDataSocket(ftp, parseEpsvResponse(response.message));
        return response;
    }

    /**
     * PASV: only the port of the reply is used; the data connection always goes to
     * the control host. Trusting the server-supplied address would allow FTP bounce
     * (data redirection to arbitrary hosts), and ignoring it keeps servers behind NAT
     * working when they report their private address. (basic-ftp 6's
     * enterPassiveModeIPv4_forceControlHostIP rejects such replies instead.)
     */
    private async _enterPassiveMode(ftp: FTPContext): Promise<FTPResponse> {
        const response = await ftp.request('PASV');
        await this._openPassiveDataSocket(ftp, parsePasvResponse(response.message).port);
        return response;
    }

    /** Open a passive data connection to the control host (through the configured proxy, if any). */
    private async _openPassiveDataSocket(ftp: FTPContext, port: number): Promise<void> {
        const proxy = this._config.proxy;
        if (!proxy) {
            const controlHost = ftp.socket.remoteAddress;
            if (controlHost === undefined) {
                throw new Error('Control socket is disconnected, can\'t get remote address.');
            }
            await connectForPassiveTransfer(controlHost, port, ftp);
            return;
        }
        let socket: Socket = await createProxySocket(proxy, this._proxyPassword, this._config.host, port);
        if (ftp.socket instanceof TLSSocket) {
            // Resume the most recent TLS session, as basic-ftp does for direct data
            // connections, and keep the ticket the server issues for this connection:
            // TLS 1.3 session tickets are single-use on some servers.
            const tlsSocket = tlsConnect({ ...ftp.tlsOptions, socket, session: ftp.tlsSessionStore ?? ftp.socket.getSession() });
            tlsSocket.on('session', (session: Buffer) => { ftp.tlsSessionStore = session; });
            socket = tlsSocket;
        }
        ftp.dataSocket = socket;
    }

    private _getKeepaliveIntervalMs(): number {
        return this._config.keepaliveInterval && this._config.keepaliveInterval > 0
            ? this._config.keepaliveInterval * 1000
            : 0;
    }

    private _startKeepalive(): void {
        const intervalMs = this._getKeepaliveIntervalMs();
        if (intervalMs <= 0 || this._keepaliveTimer) {
            return;
        }

        // Tick more often than the interval so the NOOP goes out close to
        // `intervalMs` after the last activity (not up to 2x later).
        const tickMs = Math.max(1000, Math.floor(intervalMs / 4));
        this._keepaliveTimer = setInterval(() => {
            void this._maybeSendKeepalive();
        }, tickMs);
    }

    private _stopKeepalive(): void {
        if (this._keepaliveTimer) {
            clearInterval(this._keepaliveTimer);
            this._keepaliveTimer = null;
        }
        this._keepalivePending = false;
    }

    private _touchActivity(): void {
        this._lastActivityAt = Date.now();
    }

    private async _maybeSendKeepalive(): Promise<void> {
        const intervalMs = this._getKeepaliveIntervalMs();
        if (
            intervalMs <= 0
            || !this._connected
            || this._keepalivePending
            || this._queueRunning
            || this._hasQueuedOperations()
            || Date.now() - this._lastActivityAt < intervalMs
        ) {
            return;
        }

        this._keepalivePending = true;
        try {
            await this._enqueue('noop keepalive', async (client) => {
                await client.sendIgnoringError('NOOP');
            }, { source: 'keepalive' });
        } catch (err) {
            this._logPerf(`keepalive noop failed: ${this._perf?.formatError(err) ?? String(err)}`);
        } finally {
            this._keepalivePending = false;
        }
    }

    private async _deleteDirectoryRaw(client: FTPClient, remotePath: string, options: { recursive: boolean }): Promise<void> {
        if (!options.recursive) {
            // basic-ftp removeDir is always recursive, so we check if empty first.
            let entries: FileInfo[];
            try {
                entries = await client.list(remotePath);
            } catch (err) {
                throw this._mapFtpFsError(err, remotePath);
            } finally {
                try {
                    await client.cd('/');
                } catch {
                    // Ignore CWD reset error
                }
            }
            const filtered = entries.filter((entry) => entry.name !== '.' && entry.name !== '..');
            if (filtered.length > 0) {
                throw vscode.FileSystemError.NoPermissions(
                    vscode.l10n.t('Directory is not empty')
                );
            }
        }

        // basic-ftp's removeDir uses _exitAtCurrentDirectory which
        // saves the current CWD and tries to cd back to it in finally.
        // If CWD is the directory being deleted, that cd fails with 550.
        // Move to root first so _exitAtCurrentDirectory restores to '/'.
        try {
            await client.cd('/');
            await client.removeDir(remotePath);
        } catch (err) {
            throw this._mapFtpFsError(err, remotePath);
        }
    }

    private async _tryStatFromParentListingRaw(client: FTPClient, remotePath: string): Promise<RemoteFileStat | undefined> {
        if (remotePath === '/' || remotePath === '') {
            return { type: vscode.FileType.Directory, ctime: 0, mtime: 0, size: 0 };
        }

        const parentDir = remotePath.substring(0, remotePath.lastIndexOf('/')) || '/';
        const baseName = remotePath.substring(remotePath.lastIndexOf('/') + 1);

        try {
            const entries = await client.list(parentDir);
            const entry = entries.find((item) => item.name === baseName);
            if (!entry) {
                return undefined;
            }

            const mode = entry.permissions ? (entry.permissions.user << 6) | (entry.permissions.group << 3) | entry.permissions.world : undefined;
            return {
                type: await this._resolveListedType(client, parentDir, entry),
                ctime: 0,
                mtime: entry.modifiedAt ? entry.modifiedAt.getTime() : 0,
                size: entry.size,
                mode,
            };
        } catch {
            return undefined;
        } finally {
            try {
                await client.cd('/');
            } catch {
                // Ignore CWD reset error
            }
        }
    }

    private _isDirectoryLikeDeleteError(error: unknown): boolean {
        const message = (error instanceof Error ? error.message : String(error)).toLowerCase();

        return message.includes('is a directory')
            || (message.includes('remove file') && message.includes('directory'));
    }

    /**
     * Raw stat without going through the queue (for use inside _enqueue callbacks).
     * Uses SIZE for files and falls back to listing the parent directory for
     * directory detection — never changes CWD.
     */
    private async _statRaw(client: FTPClient, remotePath: string): Promise<RemoteFileStat> {
        if (remotePath === '/' || remotePath === '') {
            return { type: vscode.FileType.Directory, ctime: 0, mtime: 0, size: 0 };
        }
        try {
            const size = await client.size(remotePath);
            const lastMod = await client.lastMod(remotePath).catch(() => new Date(0));
            return {
                type: vscode.FileType.File,
                ctime: lastMod.getTime(),
                mtime: lastMod.getTime(),
                size,
            };
        } catch {
            // SIZE failed — check the parent listing to distinguish
            // "directory" from "does not exist" without changing CWD.
            const parentDir = remotePath.substring(0, remotePath.lastIndexOf('/')) || '/';
            const baseName = remotePath.substring(remotePath.lastIndexOf('/') + 1);
            let entries: FileInfo[];
            try {
                entries = await client.list(parentDir);
            } catch (err) {
                throw this._mapFtpFsError(err, remotePath);
            } finally {
                try {
                    await client.cd('/');
                } catch {
                    // Ignore CWD reset error
                }
            }
            const entry = entries.find(e => e.name === baseName);
            if (!entry) {
                throw vscode.FileSystemError.FileNotFound(remotePath);
            }
            const mode = entry.permissions ? (entry.permissions.user << 6) | (entry.permissions.group << 3) | entry.permissions.world : undefined;
            return {
                type: await this._resolveListedType(client, parentDir, entry),
                ctime: 0,
                mtime: entry.modifiedAt ? entry.modifiedAt.getTime() : 0,
                size: entry.size,
                mode,
            };
        }
    }

    /** Raw exists check without going through the queue */
    private async _existsRaw(client: FTPClient, remotePath: string): Promise<boolean> {
        try {
            await this._statRaw(client, remotePath);
            return true;
        } catch (err) {
            // Only "not found" means absent; connection loss, timeouts and denied
            // listings must surface instead of being read as "does not exist".
            if (err instanceof vscode.FileSystemError && err.code === 'FileNotFound') {
                return false;
            }
            throw err;
        }
    }

    /** True if `remotePath` can be entered with CWD (i.e. it is, or links to, a directory). CWD is reset to '/'. */
    private async _isDirectoryRaw(client: FTPClient, remotePath: string): Promise<boolean> {
        try {
            await client.cd(remotePath);
        } catch (err) {
            if (looksLikeConnectionLost(err)) {
                throw err;
            }
            return false;
        }
        try {
            await client.cd('/');
        } catch {
            // Ignore CWD reset error
        }
        return true;
    }

    /** Map a listing entry's type; symlinks are resolved to SymbolicLink | Directory/File like the SSH adapter. */
    private async _resolveListedType(client: FTPClient, parentDir: string, info: FileInfo): Promise<vscode.FileType> {
        const type = this._mapFtpFileType(info);
        if (type !== vscode.FileType.SymbolicLink) {
            return type;
        }
        const target = `${parentDir.replace(/\/+$/, '')}/${info.name}`;
        const isDirectory = await this._isDirectoryRaw(client, target);
        return vscode.FileType.SymbolicLink | (isDirectory ? vscode.FileType.Directory : vscode.FileType.File);
    }

    /** Get Unix mode bits from a directory listing, without going through the queue. */
    private async _getUnixModeRaw(client: FTPClient, remotePath: string): Promise<number | undefined> {
        try {
            const parentDir = remotePath.substring(0, remotePath.lastIndexOf('/')) || '/';
            const fileName = remotePath.substring(remotePath.lastIndexOf('/') + 1);
            const entries = await client.list(parentDir);
            const entry = entries.find(e => e.name === fileName);
            if (!entry?.permissions) {
                return undefined;
            }
            const { user, group, world } = entry.permissions;
            return (user << 6) | (group << 3) | world;
        } catch {
            return undefined;
        } finally {
            try {
                await client.cd('/');
            } catch {
                // Ignore CWD reset error
            }
        }
    }

    private _mapFtpFileType(info: FileInfo): vscode.FileType {
        switch (info.type) {
            case FTPFileType.Directory:
                return vscode.FileType.Directory;
            case FTPFileType.SymbolicLink:
                return vscode.FileType.SymbolicLink;
            case FTPFileType.File:
            default:
                return vscode.FileType.File;
        }
    }

    private _mapFtpFsError(error: unknown, remotePath: string): Error {
        // FTP uses 550 for permission and "not empty" failures too: do not report them as
        // "not found" (the provider would cache the path as nonexistent).
        const code = this._extractFtpResponseCode(error);
        if (code !== undefined && code >= 400) {
            const lower = (error instanceof Error ? error.message : String(error)).toLowerCase();
            if (
                lower.includes('permission denied')
                || lower.includes('access denied')
                || lower.includes('not permitted')
                || lower.includes('not empty')
                || lower.includes('read-only')
            ) {
                return vscode.FileSystemError.NoPermissions(error instanceof Error ? error.message : String(error));
            }
        }

        if (this._isMissingPathError(error)) {
            return vscode.FileSystemError.FileNotFound(remotePath);
        }

        return error instanceof Error ? error : new Error(String(error));
    }

    private _isMissingPathError(error: unknown): boolean {
        const code = this._extractFtpResponseCode(error);
        if (code === 550) {
            return true;
        }
        // Some servers return 451/452 for inaccessible paths — keep substring fallback.
        const message = (error instanceof Error ? error.message : String(error)).toLowerCase();
        return message.includes('no such file or directory')
            || message.includes("can't open")
            || message.includes('cannot open')
            || message.includes("can't check for file existence")
            || message.includes('550 file not found')
            || message.includes('550 not found')
            || message.includes('file not found')
            || message.includes('directory not found');
    }

    private _isExistingPathError(error: unknown): boolean {
        const code = this._extractFtpResponseCode(error);
        // 521: "Pathname already exists" (RFC 1123 / many servers).
        // Some implementations use 550 with a clear message instead.
        if (code === 521) {
            return true;
        }
        const message = (error instanceof Error ? error.message : String(error)).toLowerCase();
        return message.includes('already exists')
            || message.includes('file exists')
            || message.includes('directory exists');
    }

    /** Extract the numeric FTP response code from a basic-ftp error if available. */
    private _extractFtpResponseCode(error: unknown): number | undefined {
        if (error && typeof error === 'object') {
            const codeProp = (error as { code?: unknown }).code;
            if (typeof codeProp === 'number') {
                return codeProp;
            }
            if (typeof codeProp === 'string') {
                const parsed = parseInt(codeProp, 10);
                if (!Number.isNaN(parsed)) {
                    return parsed;
                }
            }
        }
        const message = error instanceof Error ? error.message : String(error);
        const match = message.match(/^\s*(\d{3})[\s-]/);
        return match ? parseInt(match[1], 10) : undefined;
    }

    private _logPerf(message: string): void {
        if (!this._perf) {
            return;
        }
        this._perf.log(`${this._config.protocol.toUpperCase()} ${this._config.name}@${this._config.host}`, message);
    }

    dispose(): void {
        this.disconnect().catch(() => { /* ignore */ });
        this._onDidDisconnect.dispose();
    }
}
