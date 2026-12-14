import * as vscode from 'vscode';
import * as os from 'os';
import * as path from 'path';
import { initHostKeyStore, onDidTrustHostKey } from './services/hostKeyStore';
import { EncryptionService } from './services/encryptionService';
import { CacheService } from './services/cacheService';
import { ConnectionManager } from './services/connectionManager';
import { ConnectionPool } from './services/connectionPool';
import { RemoteBridgeFileSystemProvider } from './providers/fileSystemProvider';
import { RemoteBridgeFileDecorationProvider, modeToRwx } from './providers/fileDecorationProvider';
import { ConnectionTreeProvider } from './providers/connectionTreeProvider';
import { ActiveSessionsProvider } from './providers/activeSessionsProvider';
import { SshConfigImporter } from './importers/sshConfigImporter';
import { WinSCPImporter } from './importers/winscpImporter';
import { SshFsImporter } from './importers/sshFsImporter';
import { FileZillaImporter } from './importers/fileZillaImporter';
import { PuTTYImporter } from './importers/puttyImporter';
import { TotalCmdImporter } from './importers/totalCmdImporter';
import { JsonImporter } from './importers/jsonImporter';
import { JsonExporter } from './exporters/jsonExporter';
import { SshConfigExporter } from './exporters/sshConfigExporter';
import { openSshTerminal } from './terminal/sshTerminalProvider';
import { registerChatParticipant } from './chat/chatParticipant';
import { ReadFileTool } from './chat/tools/readFileTool';
import { SearchFilesTool } from './chat/tools/searchFilesTool';
import { RunCommandTool } from './chat/tools/runCommandTool';
import { StatusBarService } from './statusBar/statusBarService';
import { registerRemoteSearch } from './commands/remoteSearchCommands';
import { TransferTracker } from './services/transferTracker';
import { BackupService } from './services/backupService';
import { SyncService } from './services/syncService';
import { RecentConnectionsService } from './services/recentConnectionsService';
import { PerfLogger } from './services/perfLogger';
import { buildRemoteUri, parseRemoteUri } from './utils/uriParser';
import { findConnectionForLink, parseOpenLink, resolveLinkPath } from './utils/openLink';
import {
    createWorkspaceFile,
    isOurWorkspaceFile,
    openWorkspaceFile,
    deleteWorkspaceFileForConnection,
    workspaceFolderName,
} from './utils/workspaceFileManager';
import { ConnectionFormPanel } from './webview/connectionFormPanel';
import { ImportPreviewPanel } from './webview/importPreviewPanel';
import {
    ConnectionConfig,
    DEFAULT_PORTS,
    secretKeyForPassword,
    secretKeyForPassphrase,
    ImportResult,
} from './types/connection';

let encryptionService: EncryptionService;
let cacheService: CacheService;
let connectionManager: ConnectionManager;
let connectionPool: ConnectionPool;
let transferTracker: TransferTracker;
let backupService: BackupService;
let syncService: SyncService;
let recentConnections: RecentConnectionsService;
let extensionUri: vscode.Uri;
let applySyncRegistration: () => void;

type TreeConnectionNode = { type: 'connection'; connection: ConnectionConfig };
type TreeFolderNode = { type: 'folder'; folder: { id: string; name: string; parentId?: string } };
type TreeNode = TreeConnectionNode | TreeFolderNode;

function getSelectedConnections(node: TreeNode | undefined, selectedNodes?: readonly TreeNode[]): TreeConnectionNode[] {
    const candidates = selectedNodes && selectedNodes.length > 0
        ? [...selectedNodes]
        : (node ? [node] : []);

    if (node && node.type === 'connection') {
        candidates.push(node);
    }

    const seen = new Set<string>();
    const result: TreeConnectionNode[] = [];
    for (const candidate of candidates) {
        if (!candidate || candidate.type !== 'connection') {
            continue;
        }
        if (seen.has(candidate.connection.id)) {
            continue;
        }
        seen.add(candidate.connection.id);
        result.push(candidate);
    }
    return result;
}

/**
 * Append workspace folders for the given connections in a single
 * updateWorkspaceFolders call (the API does not support a second call before
 * the first one has fired onDidChangeWorkspaceFolders). Adding the first
 * folder of a window restarts the extension host, so callers must finish any
 * state writes before calling this and must not rely on code running after it.
 */
function addRemoteWorkspaceFolders(connections: readonly ConnectionConfig[]): boolean {
    if (connections.length === 0) {
        return true;
    }
    return vscode.workspace.updateWorkspaceFolders(
        vscode.workspace.workspaceFolders?.length ?? 0,
        null,
        ...connections.map(conn => ({
            uri: buildRemoteUri(conn.id, conn.remotePath),
            name: workspaceFolderName(conn),
        }))
    );
}

function buildFolderPath(folderId: string, foldersById: Map<string, { id: string; name: string; parentId?: string }>): string {
    const parts: string[] = [];
    let current = foldersById.get(folderId);

    while (current) {
        parts.unshift(current.name);
        current = current.parentId ? foldersById.get(current.parentId) : undefined;
    }

    return parts.join(' / ');
}

function getImportSourceLabel(source: ImportResult['source']): string {
    switch (source) {
        case 'ssh-config':
            return vscode.l10n.t('SSH Config');
        case 'winscp':
            return vscode.l10n.t('WinSCP');
        case 'sshfs':
            return vscode.l10n.t('SSH FS');
        case 'filezilla':
            return vscode.l10n.t('FileZilla');
        case 'putty':
            return vscode.l10n.t('PuTTY');
        case 'totalcmd':
            return vscode.l10n.t('Total Commander');
        case 'json':
            return vscode.l10n.t('Remote Bridge JSON');
        default:
            return source;
    }
}

const MANUAL_DISCONNECT_IDS_KEY = 'remote-bridge.manualDisconnectIds';
const WORKSPACE_FOLDER_CHANGE_TIMEOUT_MS = 5000;

function isRemoteBridgeWorkspaceFolder(folder: vscode.WorkspaceFolder, connectionId: string): boolean {
    return folder.uri.scheme === 'remote-bridge' && folder.uri.authority === connectionId;
}

async function persistManualDisconnectIds(
    context: vscode.ExtensionContext,
    manualDisconnectIds: Set<string>
): Promise<void> {
    const ids = Array.from(manualDisconnectIds).sort();
    await context.workspaceState.update(
        MANUAL_DISCONNECT_IDS_KEY,
        ids.length > 0 ? ids : undefined
    );
}

async function pruneManualDisconnectIds(
    context: vscode.ExtensionContext,
    manualDisconnectIds: Set<string>,
    validConnectionIds: ReadonlySet<string>
): Promise<void> {
    let changed = false;

    for (const connectionId of Array.from(manualDisconnectIds)) {
        if (!validConnectionIds.has(connectionId)) {
            manualDisconnectIds.delete(connectionId);
            changed = true;
        }
    }

    if (changed) {
        await persistManualDisconnectIds(context, manualDisconnectIds);
    }
}

/**
 * Remove every workspace folder of a connection. A leftover folder would make
 * the next window load treat the connection as reconnected on purpose.
 * Folders are removed from the highest index down: removing the first folder
 * restarts the extension host, so that happens last.
 */
async function removeRemoteWorkspaceFolder(connectionId: string): Promise<void> {
    const folders = (vscode.workspace.workspaceFolders ?? [])
        .filter((workspaceFolder) => isRemoteBridgeWorkspaceFolder(workspaceFolder, connectionId))
        .sort((a, b) => b.index - a.index);
    for (const folder of folders) {
        await removeWorkspaceFolder(folder);
    }
}

/**
 * Remove the workspace folders of several connections in one ordered pass
 * (highest index first, so a removal of the first folder - which restarts the
 * extension host - happens last). Returns a warning message per connection
 * whose folder could not be removed.
 */
async function removeRemoteWorkspaceFoldersFor(connectionIds: readonly string[]): Promise<Map<string, string>> {
    const ids = new Set(connectionIds);
    const failures = new Map<string, string>();
    const folders = (vscode.workspace.workspaceFolders ?? [])
        .filter((workspaceFolder) => workspaceFolder.uri.scheme === 'remote-bridge' && ids.has(workspaceFolder.uri.authority))
        .sort((a, b) => b.index - a.index);
    for (const folder of folders) {
        try {
            await removeWorkspaceFolder(folder);
        } catch (err) {
            failures.set(folder.uri.authority, err instanceof Error ? err.message : String(err));
        }
    }
    return failures;
}

/**
 * Reconnect the connections whose remote-bridge:// folders are open in this
 * window and warm up their root listing. Safe to call again later (e.g. after
 * unlocking the encrypted store, when the connection list was still empty on
 * startup).
 */
async function reconnectOpenRemoteFolders(
    fsProvider: RemoteBridgeFileSystemProvider,
    manualDisconnectIds: ReadonlySet<string>
): Promise<void> {
    const remoteFolders = (vscode.workspace.workspaceFolders ?? [])
        .filter(wf => wf.uri.scheme === 'remote-bridge');
    const pending: Promise<unknown>[] = [];
    let connections: ReturnType<typeof connectionManager.getConnections>;
    try {
        connections = connectionManager.getConnections();
    } catch {
        return; // Connection store is locked - retried after unlock
    }
    for (const wf of remoteFolders) {
        const connId = wf.uri.authority;
        if (manualDisconnectIds.has(connId)) {
            continue;
        }
        const conn = connections.find(c => c.id === connId);
        if (!conn) { continue; }
        pending.push(connectionPool.getAdapter(conn).then(
            () => {
                recentConnections?.touch(conn.id);
                return fsProvider.readDirectory(wf.uri).catch(() => {
                    // Cache warm-up failed silently - FileSystemProvider will surface errors on access
                });
            },
            () => {
                // Reconnect failed silently - FileSystemProvider will surface errors on access
            }
        ));
    }
    await Promise.all(pending);
}

async function removeWorkspaceFolder(folder: vscode.WorkspaceFolder): Promise<void> {
    const connectionId = folder.uri.authority;
    const isFolder = (workspaceFolder: vscode.WorkspaceFolder): boolean =>
        workspaceFolder.uri.toString() === folder.uri.toString();
    const hasFolder = (): boolean =>
        (vscode.workspace.workspaceFolders ?? []).some(isFolder);
    const index = (vscode.workspace.workspaceFolders ?? []).findIndex(isFolder);
    if (index < 0) {
        return;
    }

    await new Promise<void>((resolve, reject) => {
        let settled = false;

        const finish = (callback: () => void): void => {
            if (settled) {
                return;
            }
            settled = true;
            clearTimeout(timeoutHandle);
            changeDisposable.dispose();
            callback();
        };

        const changeDisposable = vscode.workspace.onDidChangeWorkspaceFolders((event) => {
            if (event.removed.some(isFolder) || !hasFolder()) {
                finish(resolve);
            }
        });

        const timeoutHandle = setTimeout(() => {
            if (!hasFolder()) {
                finish(resolve);
                return;
            }

            finish(() => {
                reject(
                    new Error(
                        vscode.l10n.t(
                            'Timed out waiting for the workspace folder to be removed for connection {0}',
                            connectionId
                        )
                    )
                );
            });
        }, WORKSPACE_FOLDER_CHANGE_TIMEOUT_MS);

        const started = vscode.workspace.updateWorkspaceFolders(index, 1);
        if (!started) {
            finish(() => {
                reject(
                    new Error(
                        vscode.l10n.t(
                            'Could not start removing the workspace folder for connection {0}',
                            connectionId
                        )
                    )
                );
            });
            return;
        }

        if (!hasFolder()) {
            finish(resolve);
        }
    });
}

export async function activate(context: vscode.ExtensionContext): Promise<void> {
    extensionUri = context.extensionUri;
    // Must be ready before any connection can be made.
    initHostKeyStore(context.globalState);
    // ─── Initialize Services ────────────────────────────────────
    encryptionService = new EncryptionService(context.globalState);
    context.subscriptions.push({ dispose: () => encryptionService.dispose() });

    // Keep VS Code context keys in sync with encryption state
    await setEncryptionContextKeysAsync(encryptionService);
    context.subscriptions.push(
        encryptionService.onDidLock(() => {
            setEncryptionContextKeys(encryptionService);
            // Locking must also cut off live sessions, otherwise they stay usable
            // from the status bar, file system and tools without the password.
            if (connectionPool) {
                void connectionPool.disconnectAll().catch(() => { /* ignore */ });
            }
            cacheService?.clearAll();
        }),
        encryptionService.onDidUnlock(() => setEncryptionContextKeys(encryptionService))
    );

    // Notify user when the master password changed on another device via sync
    context.subscriptions.push(
        encryptionService.onDidDetectRemotePasswordChange(async () => {
            const action = await vscode.window.showWarningMessage(
                vscode.l10n.t('Remote Bridge: The master password was changed on another device. Please enter the new password to unlock connections.'),
                vscode.l10n.t('Unlock')
            );
            if (action) {
                const unlocked = await promptMasterPassword(encryptionService);
                if (unlocked) {
                    await connectionManager.load();
                    // Key rotation: the new encrypted blob may arrive with a delay — schedule retries.
                    syncService?.scheduleRetry();
                }
            }
        })
    );

    // The master password prompt is shown at the end of activate(), after the
    // file system provider and commands are registered, so it cannot block them.

    // ─── Sync Registration ──────────────────────────────────────
    // Register encrypted store keys for VS Code Settings Sync when the user
    // has both master password AND syncConnections enabled. The unencrypted
    // store is intentionally never registered for sync.
    applySyncRegistration = (): void => {
        const secCfg = vscode.workspace.getConfiguration('remoteBridge.security');
        const syncWanted = !!secCfg.get<boolean>('syncConnections');
        if (syncWanted && !encryptionService.isEnabled()) {
            vscode.window.showWarningMessage(
                vscode.l10n.t('Remote Bridge: Connection sync requires a master password. Please enable master password encryption first.')
            );
        }
        encryptionService.setSyncEnabled(syncWanted && encryptionService.isEnabled());
    };

    applySyncRegistration();

    const config = vscode.workspace.getConfiguration('remoteBridge');
    cacheService = new CacheService(
        config.get<number>('cache.ttl', 30),
        10,
        config.get<number>('cache.maxSize', 10)
    );
    cacheService.setDebug(config.get<boolean>('debug', false));
    context.subscriptions.push({ dispose: () => cacheService.dispose() });

    transferTracker = new TransferTracker();
    context.subscriptions.push(transferTracker);

    // ─── Output Channel ──────────────────────────────────────────
    const outputChannel = vscode.window.createOutputChannel('Remote Bridge');
    context.subscriptions.push(outputChannel);
    const perfLogger = new PerfLogger(outputChannel);

    const debugEnabled = config.get<boolean>('debug', false);
    perfLogger.setEnabled(debugEnabled);

    connectionPool = new ConnectionPool(
        context.secrets,
        (id, type) =>
            type === 'password' ? secretKeyForPassword(id) : secretKeyForPassphrase(id),
        transferTracker,
        perfLogger,
        debugEnabled
    );
    context.subscriptions.push(connectionPool);
    // A trusted host key must not be answered from the pool's failure cooldown.
    context.subscriptions.push(onDidTrustHostKey(() => connectionPool.clearConnectFailures()));

    backupService = new BackupService(context.globalStorageUri);
    connectionManager = new ConnectionManager(encryptionService, context.secrets, backupService);
    context.subscriptions.push(connectionManager);

    recentConnections = new RecentConnectionsService(context.globalState);
    context.subscriptions.push(recentConnections);

    await connectionManager.load();

    // ─── SyncService ─────────────────────────────────────────────
    syncService = new SyncService(connectionManager, encryptionService, outputChannel);
    syncService.setDebug(debugEnabled);
    context.subscriptions.push(syncService);
    syncService.startPeriodicSync();
    // Schedule retry if sync is active — Settings Sync may deliver data after activation.
    if (encryptionService.isEnabled() && encryptionService.isUnlocked()) {
        const secCfg = vscode.workspace.getConfiguration('remoteBridge.security');
        if (secCfg.get<boolean>('syncConnections')) {
            syncService.scheduleRetry();
        }
    }

    // React to syncConnections setting changes.
    context.subscriptions.push(
        vscode.workspace.onDidChangeConfiguration(async (e) => {
            if (e.affectsConfiguration('remoteBridge.security.syncConnections')) {
                applySyncRegistration();
                // If sync was just enabled and the store is already unlocked,
                // schedule a retry to load any connections delivered via Settings Sync.
                if (encryptionService.isEnabled() && encryptionService.isUnlocked()) {
                    const cfg = vscode.workspace.getConfiguration('remoteBridge.security');
                    if (cfg.get<boolean>('syncConnections')) {
                        syncService.scheduleRetry();
                    } else {
                        syncService.cancelRetry();
                    }
                }
            }
        })
    );

    // ─── FileSystemProvider ─────────────────────────────────────
    const fsProvider = new RemoteBridgeFileSystemProvider(
        connectionPool,
        connectionManager,
        cacheService,
        perfLogger
    );
    context.subscriptions.push(
        vscode.workspace.registerFileSystemProvider('remote-bridge', fsProvider, {
            isCaseSensitive: true,
        })
    );
    context.subscriptions.push(fsProvider);

    const manualDisconnectIds = new Set<string>(
        context.workspaceState.get<string[]>(MANUAL_DISCONNECT_IDS_KEY) ?? []
    );
    // While the encrypted store is locked the connection list is empty, so
    // pruning against it would wipe every manual-disconnect flag.
    const isConnectionStoreLocked = (): boolean =>
        encryptionService.isEnabled() && !encryptionService.isUnlocked();
    if (!isConnectionStoreLocked()) {
        await pruneManualDisconnectIds(
            context,
            manualDisconnectIds,
            new Set(connectionManager.getConnections().map((connection) => connection.id))
        );
    }

    // A successful Disconnect always removes the connection's workspace folder.
    // If the folder is present again, it was re-added on purpose — e.g. Connect
    // in another window reopened this workspace, or the user added the folder —
    // so the stale flag must not keep the connection blocked.
    const presentRemoteFolderIds = new Set(
        (vscode.workspace.workspaceFolders ?? [])
            .filter((folder) => folder.uri.scheme === 'remote-bridge')
            .map((folder) => folder.uri.authority)
    );
    let clearedStaleFlags = false;
    for (const connectionId of Array.from(manualDisconnectIds)) {
        if (presentRemoteFolderIds.has(connectionId)) {
            manualDisconnectIds.delete(connectionId);
            clearedStaleFlags = true;
        }
    }
    if (clearedStaleFlags) {
        await persistManualDisconnectIds(context, manualDisconnectIds);
    }

    for (const connectionId of manualDisconnectIds) {
        fsProvider.suspendAutoConnect(connectionId);
    }
    context.subscriptions.push(
        connectionManager.onDidUpdateConnection(({ previous, current }) => {
            // A live session keeps the settings it was opened with: drop it when
            // anything that affects the connection itself was edited.
            const keys = [
                'host', 'port', 'username', 'protocol', 'authMethod', 'privateKeyPath',
                'agent', 'proxy', 'jumpHost', 'algorithms', 'secure', 'allowSelfSigned', 'os',
            ] as const;
            const changed = keys.some((key) => JSON.stringify(previous[key]) !== JSON.stringify(current[key]));
            if (changed && connectionPool.isConnected(current.id)) {
                void connectionPool.disconnect(current.id)
                    .catch(() => { /* ignore */ })
                    .then(() => cacheService.invalidateConnection(current.id));
            } else if (!changed) {
                // Only display fields (name, remote path, ...) changed: keep the
                // live session but let it carry the edited config.
                connectionPool.updateConfig(current);
            }
        }),
        connectionManager.onDidChange(() => {
            if (isConnectionStoreLocked()) {
                return;
            }
            void pruneManualDisconnectIds(
                context,
                manualDisconnectIds,
                new Set(connectionManager.getConnections().map((connection) => connection.id))
            );
        }),
        vscode.workspace.onDidChangeWorkspaceFolders((event) => {
            let changed = false;
            for (const folder of event.added) {
                const connectionId = folder.uri.authority;
                if (folder.uri.scheme === 'remote-bridge' && manualDisconnectIds.delete(connectionId)) {
                    fsProvider.resumeAutoConnect(connectionId);
                    changed = true;
                }
            }
            if (changed) {
                void persistManualDisconnectIds(context, manualDisconnectIds);
            }
        })
    );

    // ─── Workspace Folder Label Sync ────────────────────────────
    // Ensure remote-bridge workspace folders always show the connection name.
    // updateWorkspaceFolders must not be called again before the previous call
    // has fired onDidChangeWorkspaceFolders, so rename one folder per pass and
    // let the change event trigger the next pass. Each rename is attempted
    // once until the connections change, so a name VS Code does not apply
    // cannot cause a loop.
    const attemptedFolderRenames = new Set<string>();
    const syncWorkspaceFolderNames = (): void => {
        const folders = vscode.workspace.workspaceFolders;
        if (!folders) {
            return;
        }
        for (const wf of folders) {
            if (wf.uri.scheme !== 'remote-bridge') {
                continue;
            }
            const connId = wf.uri.authority;
            const conn = connectionManager.getConnections().find(c => c.id === connId);
            if (conn) {
                const expectedName = workspaceFolderName(conn);
                const renameKey = `${wf.uri.toString()}\n${expectedName}`;
                if (wf.name !== expectedName && !attemptedFolderRenames.has(renameKey)) {
                    attemptedFolderRenames.add(renameKey);
                    vscode.workspace.updateWorkspaceFolders(wf.index, 1, {
                        uri: wf.uri,
                        name: expectedName,
                    });
                    return;
                }
            }
        }
    };
    context.subscriptions.push(
        connectionManager.onDidChange(() => {
            attemptedFolderRenames.clear();
            syncWorkspaceFolderNames();
        }),
        vscode.workspace.onDidChangeWorkspaceFolders(syncWorkspaceFolderNames)
    );
    syncWorkspaceFolderNames();

    // ─── Master Password Hint ──────────────────────────────────
    // Show a one-time tip encouraging new users to set up master password
    // encryption after they add their very first connection.
    context.subscriptions.push(
        connectionManager.onDidChange(async () => {
            if (
                connectionManager.getConnections().length === 1 &&
                !encryptionService.isEnabled() &&
                !context.globalState.get('remote-bridge.masterPasswordHintShown')
            ) {
                await context.globalState.update('remote-bridge.masterPasswordHintShown', true);
                const choice = await vscode.window.showInformationMessage(
                    vscode.l10n.t(
                        'Tip: Enable master password to encrypt your connections, get automatic backups, and sync across devices.'
                    ),
                    vscode.l10n.t('Set Master Password'),
                    vscode.l10n.t("Don't Show Again")
                );
                if (choice === vscode.l10n.t('Set Master Password')) {
                    vscode.commands.executeCommand('remoteBridge.setMasterPassword');
                }
            }
        })
    );

    // ─── Auto-Reconnect ───────────────────────────────────────
    // When VS Code reopens a .code-workspace file containing remote-bridge:// folders,
    // proactively reconnect so the status bar and tree view reflect the live state.
    void reconnectOpenRemoteFolders(fsProvider, manualDisconnectIds);

    // ─── Tree View ──────────────────────────────────────────────
    const treeProvider = new ConnectionTreeProvider(connectionManager, connectionPool, encryptionService);
    const treeView = vscode.window.createTreeView('remoteBridge.connections', {
        treeDataProvider: treeProvider,
        showCollapseAll: true,
        canSelectMany: true,
        dragAndDropController: treeProvider,
    });
    context.subscriptions.push(treeView);
    context.subscriptions.push(treeProvider);

    // ─── Active Sessions View ───────────────────────────────────
    const activeSessionsProvider = new ActiveSessionsProvider(connectionPool);
    const activeSessionsView = vscode.window.createTreeView('remoteBridge.activeSessions', {
        treeDataProvider: activeSessionsProvider,
    });
    context.subscriptions.push(activeSessionsView);
    context.subscriptions.push(activeSessionsProvider);

    // ─── Status Bar ─────────────────────────────────────────────
    const statusBarService = new StatusBarService(connectionManager, connectionPool, encryptionService, context, recentConnections);
    context.subscriptions.push(statusBarService);

    // ─── Register Commands ──────────────────────────────────────
    registerCommands(context, treeProvider, fsProvider, manualDisconnectIds);

    // ─── Getting Started Walkthrough (first install only) ───────
    if (!context.globalState.get('remote-bridge.walkthroughShown')) {
        await context.globalState.update('remote-bridge.walkthroughShown', true);
        vscode.commands.executeCommand(
            'workbench.action.openWalkthrough',
            'DavidLouda.remote-bridge#remoteBridge.getStarted',
            false
        );
    }

    // Window-focus sync and periodic polling are now handled by SyncService.

    // ─── LM Tools ───────────────────────────────────────────────
    context.subscriptions.push(
        vscode.lm.registerTool(
            'remote-bridge_runCommand',
            new RunCommandTool(connectionManager, connectionPool)
        )
    );
    context.subscriptions.push(
        vscode.lm.registerTool(
            'remote-bridge_searchFiles',
            new SearchFilesTool(connectionManager, connectionPool)
        )
    );
    context.subscriptions.push(
        vscode.lm.registerTool(
            'remote-bridge_readFile',
            new ReadFileTool(connectionManager, connectionPool, cacheService)
        )
    );

    // ─── Remote Search (server-side grep / ripgrep) ────────────
    registerRemoteSearch(context, connectionManager, connectionPool);

    // ─── Chat Participant (always registered) ──────────────────
    context.subscriptions.push(registerChatParticipant(context, connectionManager, connectionPool));

    // ─── File Decoration Provider ───────────────────────────────
    context.subscriptions.push(
        vscode.window.registerFileDecorationProvider(
            new RemoteBridgeFileDecorationProvider(connectionPool, cacheService)
        )
    );

    // ─── Configuration Change Listener ──────────────────────────
    context.subscriptions.push(
        vscode.workspace.onDidChangeConfiguration((e) => {
            if (e.affectsConfiguration('remoteBridge.cache')) {
                const cfg = vscode.workspace.getConfiguration('remoteBridge');
                cacheService.updateConfig(
                    cfg.get<number>('cache.ttl', 30),
                    10,
                    cfg.get<number>('cache.maxSize', 10)
                );
            }
            if (e.affectsConfiguration('remoteBridge.debug')) {
                const dbg = vscode.workspace.getConfiguration('remoteBridge').get<boolean>('debug', false);
                perfLogger.setEnabled(dbg);
                syncService.setDebug(dbg);
                connectionPool.setDebug(dbg);
                cacheService.setDebug(dbg);
            }
        })
    );

    // ─── Master Password Unlock (deferred) ──────────────────────
    // Runs after everything is registered. The unlock command loads the store
    // and reconnects open remote folders; if the prompt is dismissed the
    // locked welcome view already communicates the state.
    if (encryptionService.isEnabled() && !encryptionService.isUnlocked()) {
        void vscode.commands.executeCommand('remoteBridge.unlockMasterPassword');
    }
}

export async function deactivate(): Promise<void> {
    // Order matters: tear down outbound (sync, transfers) and pool BEFORE
    // services that own state, so background timers can't observe a stale
    // ConnectionManager mid-shutdown.
    try { syncService?.dispose(); } catch { /* ignore */ }
    try { transferTracker?.dispose(); } catch { /* ignore */ }
    if (connectionPool) {
        try { await connectionPool.disconnectAll(); } catch { /* ignore */ }
        try { connectionPool.dispose(); } catch { /* ignore */ }
    }
    // Wait for any in-flight backup writes (fire-and-forget from save()),
    // bounded by 2 s so a stuck disk can never block window shutdown.
    if (backupService) {
        try {
            await Promise.race([
                backupService.flush(),
                new Promise((resolve) => setTimeout(resolve, 2000)),
            ]);
        } catch { /* ignore */ }
    }
    try { cacheService?.dispose(); } catch { /* ignore */ }
    try { connectionManager?.dispose(); } catch { /* ignore */ }
    try { encryptionService?.dispose(); } catch { /* ignore */ }
}

// ─── Command Registration ───────────────────────────────────────

function registerCommands(
    context: vscode.ExtensionContext,
    treeProvider: ConnectionTreeProvider,
    fsProvider: RemoteBridgeFileSystemProvider,
    manualDisconnectIds: Set<string>
): void {
    let filterInputBox: vscode.InputBox | undefined;

    // Add Connection
    context.subscriptions.push(
        vscode.commands.registerCommand('remoteBridge.addConnection', () => {
            ConnectionFormPanel.openForNew(
                context.extensionUri,
                connectionManager,
                connectionPool,
                context.secrets
            );
        })
    );

    // Edit Connection
    context.subscriptions.push(
        vscode.commands.registerCommand('remoteBridge.editConnection', (node: TreeNode) => {
            if (!node || node.type !== 'connection') {
                return;
            }
            ConnectionFormPanel.openForEdit(
                context.extensionUri,
                connectionManager,
                connectionPool,
                context.secrets,
                node.connection
            );
        })
    );

    // Delete Connection
    context.subscriptions.push(
        vscode.commands.registerCommand('remoteBridge.deleteConnection', async (node: TreeNode, selectedNodes?: readonly TreeNode[]) => {
            const connections = getSelectedConnections(node, selectedNodes);
            if (connections.length === 0) {
                return;
            }

            const ids = connections.map((item) => item.connection.id);
            const confirm = await vscode.window.showWarningMessage(
                connections.length === 1
                    ? vscode.l10n.t('Delete connection "{0}"?', connections[0].connection.name)
                    : vscode.l10n.t('Delete {0} connections?', String(connections.length)),
                { modal: true },
                vscode.l10n.t('Delete')
            );

            if (confirm) {
                for (const id of ids) {
                    await connectionPool.disconnect(id);
                    cacheService.invalidateConnection(id);
                    await deleteWorkspaceFileForConnection(context.globalStorageUri, id);
                    recentConnections?.forget(id);
                }
                await connectionManager.deleteConnections(ids);
                // Remove the now dangling folders last: removing the first
                // workspace folder restarts the extension host.
                await removeRemoteWorkspaceFoldersFor(ids);
            }
        })
    );

    // Connect each selected server; returns the ones that connected.
    const connectItems = async (items: readonly TreeConnectionNode[]): Promise<TreeConnectionNode[]> => {
        const connected: TreeConnectionNode[] = [];
        for (const item of items) {
            const conn = item.connection;
            const restoreManualDisconnect = manualDisconnectIds.has(conn.id);
            fsProvider.resumeAutoConnect(conn.id);
            try {
                await vscode.window.withProgress(
                    {
                        location: vscode.ProgressLocation.Notification,
                        title: vscode.l10n.t('Connecting to {0}...', conn.name),
                        cancellable: false,
                    },
                    async () => {
                        await connectionPool.getAdapter(conn);
                    }
                );

                if (restoreManualDisconnect) {
                    manualDisconnectIds.delete(conn.id);
                    await persistManualDisconnectIds(context, manualDisconnectIds);
                }
                recentConnections?.touch(conn.id);
                connected.push(item);
            } catch (err) {
                if (restoreManualDisconnect) {
                    fsProvider.suspendAutoConnect(conn.id);
                }
                const message = err instanceof Error ? err.message : String(err);
                vscode.window.showErrorMessage(
                    vscode.l10n.t('Connection to {0} failed: {1}', conn.name, message)
                );
            }
        }
        return connected;
    };

    // Add workspace folders for connected servers to the current window.
    // Servers already present only get the Explorer refreshed (it may still
    // show errors from while the connection was down).
    const addConnectedToCurrentWorkspace = async (connected: readonly TreeConnectionNode[]): Promise<void> => {
        const toAdd = connected.filter(item =>
            !vscode.workspace.workspaceFolders?.some(
                wf => isRemoteBridgeWorkspaceFolder(wf, item.connection.id)
            )
        );
        if (toAdd.length === 0) {
            await vscode.commands.executeCommand('workbench.files.action.refreshFilesExplorer');
        } else if (!addRemoteWorkspaceFolders(toAdd.map(item => item.connection))) {
            vscode.window.showErrorMessage(
                vscode.l10n.t('Could not add the folder to the workspace. Please try again.')
            );
            return;
        }
        await vscode.commands.executeCommand('workbench.view.explorer');
    };

    // Connect — adds workspace folder, manages .code-workspace file, reveals Explorer
    context.subscriptions.push(
        vscode.commands.registerCommand('remoteBridge.connect', async (node: TreeNode, selectedNodes?: readonly TreeNode[]) => {
            const items = getSelectedConnections(node, selectedNodes);
            if (items.length === 0) {
                return;
            }

            const connected = await connectItems(items);
            if (connected.length === 0) { return; }

            const allPresent = connected.every(item =>
                vscode.workspace.workspaceFolders?.some(wf => isRemoteBridgeWorkspaceFolder(wf, item.connection.id))
            );

            // True only when our workspace file is open AND still has remote-bridge folders.
            // After a disconnect removes all folders the workspace is "empty" — treat it
            // as if no workspace file is open so a fresh one is created for the new server.
            const hasActiveFolders = vscode.workspace.workspaceFolders?.some(
                wf => wf.uri.scheme === 'remote-bridge'
            ) ?? false;
            const addToCurrent = vscode.workspace
                .getConfiguration('remoteBridge.workspace')
                .get<string>('connectBehavior') === 'addToCurrentWorkspace';

            if (allPresent || addToCurrent || (isOurWorkspaceFile(context.globalStorageUri) && hasActiveFolders)) {
                // Add new folder(s) in-place. VS Code persists the change to an
                // open .code-workspace file itself.
                await addConnectedToCurrentWorkspace(connected);
            } else {
                // Not yet in our workspace: create a .code-workspace file and open it.
                // This triggers a window reload — code after this call will not run.
                const wsFileUri = await createWorkspaceFile(
                    context.globalStorageUri,
                    // All connected servers: opening the file replaces the current
                    // workspace, so folders already open must be kept.
                    connected.map(item => item.connection)
                );
                await openWorkspaceFile(wsFileUri);
            }
        })
    );

    // Add to Workspace — connect and add the folder to the current window's
    // workspace (any folder, untitled or .code-workspace) instead of opening
    // a Remote Bridge workspace.
    context.subscriptions.push(
        vscode.commands.registerCommand('remoteBridge.addToWorkspace', async (node: TreeNode, selectedNodes?: readonly TreeNode[]) => {
            const items = getSelectedConnections(node, selectedNodes);
            if (items.length === 0) {
                return;
            }
            const connected = await connectItems(items);
            if (connected.length > 0) {
                await addConnectedToCurrentWorkspace(connected);
            }
        })
    );

    // Disconnect — also removes the workspace folder
    context.subscriptions.push(
        vscode.commands.registerCommand('remoteBridge.disconnect', async (node: TreeNode, selectedNodes?: readonly TreeNode[]) => {
            const connections = getSelectedConnections(node, selectedNodes);
            if (connections.length === 0) {
                return;
            }

            // Phase 1: disconnect everything and persist the flags. Phase 2 removes
            // the workspace folders; removing the first folder restarts the
            // extension host, so nothing important may remain after it.
            const disconnected: TreeConnectionNode[] = [];
            for (const item of connections) {
                const connId = item.connection.id;
                try {
                    if (!manualDisconnectIds.has(connId)) {
                        manualDisconnectIds.add(connId);
                        await persistManualDisconnectIds(context, manualDisconnectIds);
                    }

                    fsProvider.suspendAutoConnect(connId);
                    await connectionPool.disconnect(connId);
                    cacheService.invalidateConnection(connId);
                    disconnected.push(item);
                } catch (err) {
                    const message = err instanceof Error ? err.message : String(err);
                    vscode.window.showErrorMessage(
                        vscode.l10n.t('Disconnect from {0} failed: {1}', item.connection.name, message)
                    );
                }
            }

            const failures = await removeRemoteWorkspaceFoldersFor(disconnected.map(item => item.connection.id));
            for (const item of disconnected) {
                const workspaceRemovalWarning = failures.get(item.connection.id);
                if (workspaceRemovalWarning) {
                    vscode.window.showWarningMessage(
                        vscode.l10n.t(
                            'Disconnected from {0}, but the workspace folder could not be removed automatically: {1}',
                            item.connection.name,
                            workspaceRemovalWarning
                        )
                    );
                    continue;
                }
                vscode.window.showInformationMessage(
                    vscode.l10n.t('Disconnected from {0}', item.connection.name)
                );
            }
        })
    );

    // Open as Workspace (kept for backward compatibility, delegates to connect)
    context.subscriptions.push(
        vscode.commands.registerCommand('remoteBridge.openWorkspace', async (node: TreeNode, selectedNodes?: readonly TreeNode[]) => {
            await vscode.commands.executeCommand('remoteBridge.connect', node, selectedNodes);
        })
    );

    // Open SSH Terminal
    context.subscriptions.push(
        vscode.commands.registerCommand('remoteBridge.openTerminal', async (node: TreeNode) => {
            if (!node || node.type !== 'connection') {
                return;
            }
            if (node.connection.protocol !== 'ssh' && node.connection.protocol !== 'sftp') {
                vscode.window.showWarningMessage(
                    vscode.l10n.t('SSH terminal is only available for SSH/SFTP connections.')
                );
                return;
            }
            openSshTerminal(node.connection, connectionPool);
        })
    );

    // Add Folder
    context.subscriptions.push(
        vscode.commands.registerCommand('remoteBridge.addFolder', async () => {
            const name = await vscode.window.showInputBox({
                title: vscode.l10n.t('Folder Name'),
                prompt: vscode.l10n.t('Enter a name for the new folder'),
                validateInput: (v) =>
                    v.trim() ? null : vscode.l10n.t('Name is required'),
            });
            if (!name) {
                return;
            }
            await connectionManager.addFolder(name.trim());
        })
    );

    // Rename Folder
    context.subscriptions.push(
        vscode.commands.registerCommand('remoteBridge.renameFolder', async (node: { type: string; folder: { id: string; name: string } }) => {
            if (!node || node.type !== 'folder') {
                return;
            }
            const newName = await vscode.window.showInputBox({
                title: vscode.l10n.t('Rename Folder'),
                value: node.folder.name,
                validateInput: (v) =>
                    v.trim() ? null : vscode.l10n.t('Name is required'),
            });
            if (!newName) {
                return;
            }
            await connectionManager.renameFolder(node.folder.id, newName.trim());
        })
    );

    // Delete Folder
    context.subscriptions.push(
        vscode.commands.registerCommand('remoteBridge.deleteFolder', async (node: TreeNode) => {
            if (!node || node.type !== 'folder') {
                return;
            }

            const confirm = await vscode.window.showWarningMessage(
                vscode.l10n.t('Delete folder "{0}" and all nested content? All connections in this folder and subfolders will be permanently deleted.', node.folder.name),
                { modal: true },
                vscode.l10n.t('Delete')
            );

            if (confirm) {
                const deletedIds = await connectionManager.deleteFolder(node.folder.id, false);
                for (const id of deletedIds) {
                    await connectionPool.disconnect(id);
                    cacheService.invalidateConnection(id);
                    await deleteWorkspaceFileForConnection(context.globalStorageUri, id);
                    recentConnections?.forget(id);
                }
            }
        })
    );

    // Duplicate Connection
    context.subscriptions.push(
        vscode.commands.registerCommand('remoteBridge.duplicateConnection', async (node: TreeNode) => {
            if (!node || node.type !== 'connection') {
                return;
            }
            await connectionManager.duplicateConnection(node.connection.id);
        })
    );

    // Move Connection(s) to Folder
    context.subscriptions.push(
        vscode.commands.registerCommand('remoteBridge.moveToFolder', async (node: TreeNode, selectedNodes?: readonly TreeNode[]) => {
            const connections = getSelectedConnections(node, selectedNodes);
            if (connections.length === 0) {
                return;
            }

            const folders = connectionManager.getFolders();
            const foldersById = new Map(folders.map((folder) => [folder.id, folder]));
            const targetOptions = [
                {
                    label: vscode.l10n.t('Root'),
                    description: vscode.l10n.t('Top level'),
                    folderId: undefined as string | undefined,
                },
                ...folders
                    .map((folder) => ({
                        label: buildFolderPath(folder.id, foldersById),
                        folderId: folder.id,
                    }))
                    .sort((a, b) => a.label.localeCompare(b.label)),
            ];

            const selectedTarget = await vscode.window.showQuickPick(targetOptions, {
                title: vscode.l10n.t('Select target folder'),
                placeHolder: vscode.l10n.t('Move {0} connection(s)', String(connections.length)),
                matchOnDescription: true,
            });
            if (!selectedTarget) {
                return;
            }

            await connectionManager.moveMultipleToFolder(
                connections.map((item) => item.connection.id),
                selectedTarget.folderId
            );
        })
    );

    // Import (quick pick)
    context.subscriptions.push(
        vscode.commands.registerCommand('remoteBridge.import', async () => {
            const choice = await vscode.window.showQuickPick(
                [
                    { label: vscode.l10n.t('SSH Config'), description: '~/.ssh/config', value: 'ssh' as const },
                    { label: vscode.l10n.t('JSON (Remote Bridge)'), description: 'remote-bridge-connections.json', value: 'json' as const },
                    { label: vscode.l10n.t('WinSCP'), description: 'WinSCP.ini', value: 'winscp' as const },
                    { label: vscode.l10n.t('SSH FS'), description: vscode.l10n.t('VS Code Extension'), value: 'sshfs' as const },
                    { label: vscode.l10n.t('FileZilla'), description: 'sitemanager.xml', value: 'filezilla' as const },
                    { label: vscode.l10n.t('PuTTY'), description: vscode.l10n.t('Registry / ~/.putty/sessions'), value: 'putty' as const },
                    { label: vscode.l10n.t('Total Commander'), description: 'wcx_ftp.ini', value: 'totalcmd' as const },
                ],
                { title: vscode.l10n.t('Import connections from') }
            );
            if (!choice) {
                return;
            }

            switch (choice.value) {
                case 'ssh':
                    await vscode.commands.executeCommand('remoteBridge.importSSH');
                    break;
                case 'json':
                    await vscode.commands.executeCommand('remoteBridge.importJSON');
                    break;
                case 'winscp':
                    await vscode.commands.executeCommand('remoteBridge.importWinSCP');
                    break;
                case 'sshfs':
                    await vscode.commands.executeCommand('remoteBridge.importSSHFS');
                    break;
                case 'filezilla':
                    await vscode.commands.executeCommand('remoteBridge.importFileZilla');
                    break;
                case 'putty':
                    await vscode.commands.executeCommand('remoteBridge.importPuTTY');
                    break;
                case 'totalcmd':
                    await vscode.commands.executeCommand('remoteBridge.importTotalCmd');
                    break;
            }
        })
    );

    // Import from SSH Config
    context.subscriptions.push(
        vscode.commands.registerCommand('remoteBridge.importSSH', async () => {
            const importer = new SshConfigImporter();
            await handleImportResult(importer.import());
        })
    );

    // Import from Remote Bridge JSON
    context.subscriptions.push(
        vscode.commands.registerCommand('remoteBridge.importJSON', async () => {
            const importer = new JsonImporter();
            await handleImportResult(importer.import());
        })
    );

    // Import from WinSCP
    context.subscriptions.push(
        vscode.commands.registerCommand('remoteBridge.importWinSCP', async () => {
            const importer = new WinSCPImporter();
            await handleImportResult(importer.import());
        })
    );

    // Import from SSH FS
    context.subscriptions.push(
        vscode.commands.registerCommand('remoteBridge.importSSHFS', async () => {
            const importer = new SshFsImporter();
            await handleImportResult(importer.import());
        })
    );

    // Import from FileZilla
    context.subscriptions.push(
        vscode.commands.registerCommand('remoteBridge.importFileZilla', async () => {
            const importer = new FileZillaImporter();
            await handleImportResult(importer.import());
        })
    );

    // Import from PuTTY
    context.subscriptions.push(
        vscode.commands.registerCommand('remoteBridge.importPuTTY', async () => {
            const importer = new PuTTYImporter();
            await handleImportResult(importer.import());
        })
    );

    // Import from Total Commander
    context.subscriptions.push(
        vscode.commands.registerCommand('remoteBridge.importTotalCmd', async () => {
            const importer = new TotalCmdImporter();
            await handleImportResult(importer.import());
        })
    );

    // Export Connections
    context.subscriptions.push(
        vscode.commands.registerCommand('remoteBridge.exportConnections', async () => {
            const connections = connectionManager.getConnections();
            if (connections.length === 0) {
                vscode.window.showInformationMessage(vscode.l10n.t('No connections to export.'));
                return;
            }

            const formatChoice = await vscode.window.showQuickPick(
                [
                    {
                        label: vscode.l10n.t('JSON (Remote Bridge)'),
                        description: vscode.l10n.t('All connections, re-importable'),
                        value: 'json' as const,
                    },
                    {
                        label: vscode.l10n.t('SSH Config'),
                        description: vscode.l10n.t('SSH/SFTP connections only'),
                        value: 'ssh-config' as const,
                    },
                ],
                { title: vscode.l10n.t('Export connections as') }
            );
            if (!formatChoice) {
                return;
            }

            if (formatChoice.value === 'json') {
                const includePwdChoice = await vscode.window.showWarningMessage(
                    vscode.l10n.t('Include passwords in export? They will be stored as plain text.'),
                    { modal: true },
                    vscode.l10n.t('Include Passwords'),
                    vscode.l10n.t('Skip Passwords')
                );
                if (!includePwdChoice) {
                    return;
                }
                const includePasswords = includePwdChoice === vscode.l10n.t('Include Passwords');

                const saveUri = await vscode.window.showSaveDialog({
                    title: vscode.l10n.t('Export connections as JSON'),
                    defaultUri: vscode.Uri.file(path.join(os.homedir(), 'remote-bridge-connections.json')),
                    filters: { JSON: ['json'] },
                });
                if (!saveUri) {
                    return;
                }

                const exporter = new JsonExporter();
                const content = await vscode.window.withProgress(
                    {
                        location: vscode.ProgressLocation.Notification,
                        title: vscode.l10n.t('Exporting connections...'),
                        cancellable: false,
                    },
                    () => exporter.export(connections, connectionManager.getFolders(), context.secrets, includePasswords)
                );

                await vscode.workspace.fs.writeFile(saveUri, Buffer.from(content, 'utf-8'));
                vscode.window.showInformationMessage(
                    vscode.l10n.t('Exported {0} connections.', String(connections.length))
                );
            } else {
                const saveUri = await vscode.window.showSaveDialog({
                    title: vscode.l10n.t('Export connections as SSH Config'),
                    defaultUri: vscode.Uri.file(path.join(os.homedir(), 'ssh_config')),
                    filters: { 'SSH Config': ['conf', 'config', ''], All: ['*'] },
                });
                if (!saveUri) {
                    return;
                }

                const exporter = new SshConfigExporter();
                const result = exporter.export(connections);
                await vscode.workspace.fs.writeFile(saveUri, Buffer.from(result.content, 'utf-8'));

                if (result.skipped > 0) {
                    vscode.window.showWarningMessage(
                        vscode.l10n.t(
                            'Exported {0} SSH/SFTP connections. {1} FTP/FTPS connections were skipped (not supported by SSH Config format).',
                            String(result.exported),
                            String(result.skipped)
                        )
                    );
                } else {
                    vscode.window.showInformationMessage(
                        vscode.l10n.t('Exported {0} connections.', String(result.exported))
                    );
                }
            }
        })
    );

    // Set Master Password
    context.subscriptions.push(
        vscode.commands.registerCommand('remoteBridge.setMasterPassword', async () => {
            // Guard: if encryption meta already exists (e.g. delivered via Settings Sync
            // from another device) but the store is currently locked, redirect to unlock
            // instead of creating a new incompatible salt — which would destroy synced data.
            if (encryptionService.isEnabled() && !encryptionService.isUnlocked()) {
                vscode.window.showInformationMessage(
                    vscode.l10n.t('Remote Bridge: Synced connections detected. Enter the master password from your other device to unlock them.')
                );
                const unlocked = await promptMasterPassword(encryptionService);
                if (unlocked) {
                    await connectionManager.load();
                    applySyncRegistration();
                }
                return;
            }

            const password = await vscode.window.showInputBox({
                title: vscode.l10n.t('Set Master Password'),
                prompt: vscode.l10n.t('Enter a master password to encrypt your connections'),
                password: true,
                ignoreFocusOut: true,
                validateInput: (v) =>
                    v.length >= 8
                        ? null
                        : vscode.l10n.t('Password must be at least 8 characters'),
            });
            if (!password) {
                return;
            }

            const confirm = await vscode.window.showInputBox({
                title: vscode.l10n.t('Confirm Master Password'),
                prompt: vscode.l10n.t('Re-enter the master password'),
                password: true,
                ignoreFocusOut: true,
            });

            if (confirm !== password) {
                vscode.window.showErrorMessage(
                    vscode.l10n.t('Passwords do not match.')
                );
                return;
            }

            await encryptionService.setupMasterPassword(password);
            await connectionManager.save();
            applySyncRegistration();
            // Reload to pick up any connections that may have been delivered via
            // Settings Sync between activation and this point.
            await connectionManager.load();
            // Schedule retry in case the encrypted blob hasn't arrived yet.
            const cfgAfterSetup = vscode.workspace.getConfiguration('remoteBridge.security');
            if (cfgAfterSetup.get<boolean>('syncConnections')) {
                syncService?.scheduleRetry();
            }
            setEncryptionContextKeys(encryptionService);
            vscode.window.showInformationMessage(
                vscode.l10n.t('Master password set successfully.')
            );
        })
    );

    // Remove Master Password
    context.subscriptions.push(
        vscode.commands.registerCommand('remoteBridge.removeMasterPassword', async () => {
            if (!encryptionService.isEnabled()) {
                vscode.window.showInformationMessage(
                    vscode.l10n.t('No master password is set.')
                );
                return;
            }

            if (!encryptionService.isUnlocked()) {
                const unlocked = await promptMasterPassword(encryptionService);
                if (!unlocked) {
                    return;
                }
            }

            const confirm = await vscode.window.showWarningMessage(
                vscode.l10n.t('Remove master password? Your connections will be stored without encryption.'),
                { modal: true },
                vscode.l10n.t('Remove')
            );

            if (confirm) {
                try {
                    await encryptionService.removeMasterPassword();
                } catch (err) {
                    vscode.window.showErrorMessage(err instanceof Error ? err.message : String(err));
                    return;
                }
                await connectionManager.load();
                applySyncRegistration();
                setEncryptionContextKeys(encryptionService);
                vscode.window.showInformationMessage(
                    vscode.l10n.t('Master password removed.')
                );
            }
        })
    );

    // Reset Forgotten Master Password: start over without the encrypted connections.
    context.subscriptions.push(
        vscode.commands.registerCommand('remoteBridge.resetMasterPassword', async () => {
            if (!encryptionService.isEnabled()) {
                vscode.window.showInformationMessage(
                    vscode.l10n.t('No master password is set.')
                );
                return;
            }
            if (encryptionService.isUnlocked()) {
                vscode.window.showInformationMessage(
                    vscode.l10n.t('Connections are unlocked, so the master password does not need to be reset. To stop using it, run "Remove Master Password".')
                );
                return;
            }

            const syncOn = !!vscode.workspace.getConfiguration('remoteBridge.security').get<boolean>('syncConnections');
            const detail = [
                vscode.l10n.t('All saved connections and folders on this device, including their saved passwords, will be deleted. Without the master password they cannot be recovered.'),
                vscode.l10n.t('Encrypted backups are kept. If you remember the password later, set a master password again and run "Restore from Backup".'),
                ...(syncOn
                    ? [vscode.l10n.t('Connection sync is on, so the reset may also remove the synced connections on your other devices.')]
                    : []),
            ].join('\n\n');
            const resetLabel = vscode.l10n.t('Delete All Connections and Reset');
            const confirm = await vscode.window.showWarningMessage(
                vscode.l10n.t('Reset the forgotten master password?'),
                { modal: true, detail },
                resetLabel
            );
            if (confirm !== resetLabel) {
                return;
            }

            let reset: boolean;
            try {
                reset = await connectionManager.resetForgottenMasterPassword();
            } catch (err) {
                vscode.window.showErrorMessage(err instanceof Error ? err.message : String(err));
                return;
            }
            applySyncRegistration();
            setEncryptionContextKeys(encryptionService);
            if (reset) {
                vscode.window.showInformationMessage(
                    vscode.l10n.t('Master password reset. All connections were deleted.')
                );
            }
        })
    );

    // Unlock Master Password
    const unlockMasterPassword = async (): Promise<void> => {
        if (!encryptionService.isEnabled()) {
            return;
        }
        if (encryptionService.isUnlocked()) {
            return;
        }
        const unlocked = await promptMasterPassword(encryptionService);
        if (unlocked) {
            await connectionManager.load();
            applySyncRegistration();
            if (encryptionService.isEnabled()) {
                const secCfg = vscode.workspace.getConfiguration('remoteBridge.security');
                if (secCfg.get<boolean>('syncConnections')) {
                    syncService?.scheduleRetry();
                }
            }
            // Remote folders opened while the store was locked failed to
            // resolve their connection: reconnect them and refresh the Explorer.
            void reconnectOpenRemoteFolders(fsProvider, manualDisconnectIds).then(async () => {
                if (vscode.workspace.workspaceFolders?.some(wf => wf.uri.scheme === 'remote-bridge')) {
                    await vscode.commands.executeCommand('workbench.files.action.refreshFilesExplorer');
                }
            });
        }
    };
    // Requests that overlap (the prompt at startup and a link opened at the same
    // time) share one prompt instead of replacing each other's input box.
    let unlockInFlight: Promise<void> | undefined;
    context.subscriptions.push(
        vscode.commands.registerCommand('remoteBridge.unlockMasterPassword', () => {
            if (!unlockInFlight) {
                unlockInFlight = unlockMasterPassword().finally(() => { unlockInFlight = undefined; });
            }
            return unlockInFlight;
        })
    );

    // Open from a link: <scheme>://DavidLouda.remote-bridge/open?connection=<name or ID>&path=<remote path>
    // lets scripts and other apps open a saved connection, or a folder or file on it.
    // Any web page can open such a link, so nothing happens without a confirmation.
    const handleOpenLink = async (uri: vscode.Uri): Promise<void> => {
        const parsed = parseOpenLink(uri.path, uri.query);
        if (!parsed.ok) {
            vscode.window.showErrorMessage(parsed.reason === 'missingConnection'
                ? vscode.l10n.t('The Remote Bridge link does not say which connection to open.')
                : vscode.l10n.t('Unsupported Remote Bridge link: {0}', uri.toString(true)));
            return;
        }
        if (encryptionService.isEnabled() && !encryptionService.isUnlocked()) {
            await vscode.commands.executeCommand('remoteBridge.unlockMasterPassword');
            if (!encryptionService.isUnlocked()) {
                return;
            }
        }

        const connection = findConnectionForLink(connectionManager.getConnections(), parsed.request.connection);
        if (!connection) {
            vscode.window.showErrorMessage(
                vscode.l10n.t('No saved connection named "{0}".', parsed.request.connection)
            );
            return;
        }
        const remotePath = resolveLinkPath(connection.remotePath, parsed.request.path);

        const action = remotePath ? vscode.l10n.t('Open') : vscode.l10n.t('Connect');
        const choice = await vscode.window.showWarningMessage(
            remotePath
                ? vscode.l10n.t('Open {0} on {1}?', remotePath, connection.name)
                : vscode.l10n.t('Connect to {0}?', connection.name),
            {
                modal: true,
                detail: `${connection.username}@${connection.host}:${connection.port}\n\n`
                    + vscode.l10n.t('A link (for example from a script or a web page) asked Remote Bridge to do this. Continue only if you opened it yourself.'),
            },
            action
        );
        if (choice !== action) {
            return;
        }

        const node: TreeConnectionNode = { type: 'connection', connection };
        if (!remotePath) {
            // Same as Connect in the Connections panel.
            await vscode.commands.executeCommand('remoteBridge.connect', node);
            return;
        }
        if ((await connectItems([node])).length === 0) {
            return; // connectItems reported the error
        }

        const target = buildRemoteUri(connection.id, remotePath);
        let stat: vscode.FileStat;
        try {
            stat = await fsProvider.stat(target);
        } catch (err) {
            vscode.window.showErrorMessage(
                err instanceof vscode.FileSystemError && err.code === 'FileNotFound'
                    ? vscode.l10n.t('{0} was not found on {1}.', remotePath, connection.name)
                    : vscode.l10n.t('Cannot open {0} on {1}: {2}', remotePath, connection.name, err instanceof Error ? err.message : String(err))
            );
            return;
        }
        if (stat.type & vscode.FileType.Directory) {
            // Like `code <folder>`: reuse an empty window, otherwise open a new one.
            const windowHasFolders = (vscode.workspace.workspaceFolders?.length ?? 0) > 0
                || vscode.workspace.workspaceFile !== undefined;
            await vscode.commands.executeCommand('vscode.openFolder', target, { forceNewWindow: windowHasFolders });
        } else {
            await vscode.commands.executeCommand('vscode.open', target);
        }
    };
    context.subscriptions.push(
        vscode.window.registerUriHandler({ handleUri: (uri) => handleOpenLink(uri) })
    );

    // Lock Master Password
    context.subscriptions.push(
        vscode.commands.registerCommand('remoteBridge.lockMasterPassword', async () => {
            if (!encryptionService.isEnabled() || !encryptionService.isUnlocked()) {
                return;
            }
            encryptionService.lock();
            syncService?.cancelRetry();
        })
    );

    // Change Master Password
    context.subscriptions.push(
        vscode.commands.registerCommand('remoteBridge.changeMasterPassword', async () => {
            if (!encryptionService.isEnabled()) {
                vscode.window.showInformationMessage(
                    vscode.l10n.t('No master password is set.')
                );
                return;
            }

            // The store must be loaded before it is re-saved with the new key;
            // otherwise the empty in-memory store of a locked session would be
            // written over the real one.
            if (!encryptionService.isUnlocked()) {
                await vscode.commands.executeCommand('remoteBridge.unlockMasterPassword');
                if (!encryptionService.isUnlocked()) {
                    return;
                }
            }

            // Ask for the current password first
            const currentPassword = await vscode.window.showInputBox({
                title: vscode.l10n.t('Change Master Password'),
                prompt: vscode.l10n.t('Enter your current master password'),
                password: true,
                ignoreFocusOut: true,
            });
            if (!currentPassword) {
                return;
            }

            // Ask for the new password
            const newPassword = await vscode.window.showInputBox({
                title: vscode.l10n.t('Change Master Password'),
                prompt: vscode.l10n.t('Enter the new master password'),
                password: true,
                ignoreFocusOut: true,
                validateInput: (v) =>
                    v.length >= 8
                        ? null
                        : vscode.l10n.t('Password must be at least 8 characters'),
            });
            if (!newPassword) {
                return;
            }

            // Confirm new password
            const confirmPassword = await vscode.window.showInputBox({
                title: vscode.l10n.t('Change Master Password'),
                prompt: vscode.l10n.t('Re-enter the new master password'),
                password: true,
                ignoreFocusOut: true,
            });
            if (confirmPassword !== newPassword) {
                vscode.window.showErrorMessage(
                    vscode.l10n.t('Passwords do not match.')
                );
                return;
            }

            const changed = await encryptionService.changeMasterPassword(currentPassword, newPassword);
            if (!changed) {
                vscode.window.showErrorMessage(
                    vscode.l10n.t('Incorrect current password.')
                );
                return;
            }

            await connectionManager.save();
            const cfgChange = vscode.workspace.getConfiguration('remoteBridge.security');
            if (cfgChange.get<boolean>('syncConnections')) {
                syncService?.scheduleRetry();
            }
            vscode.window.showInformationMessage(
                vscode.l10n.t('Master password changed successfully.')
            );
        })
    );

    // Sync Now
    context.subscriptions.push(
        vscode.commands.registerCommand('remoteBridge.syncNow', async () => {
            const secCfg = vscode.workspace.getConfiguration('remoteBridge.security');
            if (!secCfg.get<boolean>('syncConnections')) {
                vscode.window.showWarningMessage(
                    vscode.l10n.t('Remote Bridge: Connection sync is not enabled. Enable it in Settings → Remote Bridge → Security → Sync Connections.')
                );
                return;
            }
            if (!encryptionService.isUnlocked()) {
                const unlocked = await promptMasterPassword(encryptionService);
                if (!unlocked) { return; }
            }
            await syncService.syncNow();
        })
    );

    // Restore from Backup
    context.subscriptions.push(
        vscode.commands.registerCommand('remoteBridge.restoreBackup', async () => {
            if (!encryptionService.isEnabled()) {
                vscode.window.showWarningMessage(
                    vscode.l10n.t('Backups are only available with master password encryption.')
                );
                return;
            }
            if (!encryptionService.isUnlocked()) {
                const unlocked = await promptMasterPassword(encryptionService);
                if (!unlocked) { return; }
            }

            const entries = await backupService.listBackups();
            if (entries.length === 0) {
                vscode.window.showInformationMessage(
                    vscode.l10n.t('No backups available.')
                );
                return;
            }

            const picked = await vscode.window.showQuickPick(entries, {
                title: vscode.l10n.t('Restore Connections from Backup'),
                placeHolder: vscode.l10n.t('Select a backup to restore'),
            });
            if (!picked) { return; }

            const confirm2 = await vscode.window.showWarningMessage(
                vscode.l10n.t('This will replace all current connections with the backup from {0}. Continue?', picked.label),
                { modal: true },
                vscode.l10n.t('Restore')
            );
            if (!confirm2) { return; }

            const backupFile = await backupService.readBackup(picked.uri);
            let store = await encryptionService.tryDecryptWith(backupFile.data, backupFile.meta);
            if (!store) {
                const oldPassword = await vscode.window.showInputBox({
                    title: vscode.l10n.t('Backup Master Password'),
                    prompt: vscode.l10n.t('This backup was created with a different master password. Enter it to decrypt.'),
                    password: true,
                    ignoreFocusOut: true,
                });
                if (!oldPassword) { return; }

                store = await encryptionService.decryptWithPassword(backupFile.data, backupFile.meta, oldPassword);
                if (!store) {
                    vscode.window.showErrorMessage(
                        vscode.l10n.t('Incorrect password. Cannot decrypt backup.')
                    );
                    return;
                }
            }

            await connectionManager.restoreFromBackup(store);
            const count = connectionManager.getConnections().length;
            vscode.window.showInformationMessage(
                vscode.l10n.t('Backup restored successfully. {0} connections recovered.', String(count))
            );
        })
    );

    // Create Backup
    context.subscriptions.push(
        vscode.commands.registerCommand('remoteBridge.createBackup', async () => {
            if (!encryptionService.isEnabled()) {
                vscode.window.showWarningMessage(
                    vscode.l10n.t('Backups are only available with master password encryption.')
                );
                return;
            }
            if (!encryptionService.isUnlocked()) {
                const unlocked = await promptMasterPassword(encryptionService);
                if (!unlocked) { return; }
            }

            const blob = encryptionService.getEncryptedBlob();
            const meta = encryptionService.getMeta();
            if (!blob || !meta) {
                vscode.window.showWarningMessage(
                    vscode.l10n.t('No connections to back up.')
                );
                return;
            }

            await backupService.createManualBackup(blob, meta);
            vscode.window.showInformationMessage(
                vscode.l10n.t('Backup created successfully.')
            );
        })
    );

    // Filter Connections
    context.subscriptions.push(
        vscode.commands.registerCommand('remoteBridge.filterConnections', async () => {
            if (encryptionService.isEnabled() && !encryptionService.isUnlocked()) {
                await vscode.commands.executeCommand('remoteBridge.unlockMasterPassword');
                if (!encryptionService.isUnlocked()) {
                    return;
                }
            }

            const connections = connectionManager.getConnections();
            if (connections.length === 0) {
                const action = await vscode.window.showInformationMessage(
                    vscode.l10n.t('No connections configured.'),
                    vscode.l10n.t('Add Connection')
                );
                if (action) {
                    await vscode.commands.executeCommand('remoteBridge.addConnection');
                }
                return;
            }

            if (filterInputBox) {
                filterInputBox.valueSelection = [0, filterInputBox.value.length];
                filterInputBox.show();
                return;
            }

            const inputBox = vscode.window.createInputBox();
            filterInputBox = inputBox;
            inputBox.title = vscode.l10n.t('Search Connections');
            inputBox.placeholder = vscode.l10n.t('Type a connection name or host/IP');
            inputBox.ignoreFocusOut = true;

            const lockDisposable = encryptionService.onDidLock(() => inputBox.hide());

            inputBox.onDidChangeValue((value) => {
                treeProvider.setFilterQuery(value);
            });

            inputBox.onDidHide(() => {
                lockDisposable.dispose();
                treeProvider.clearFilter();
                if (filterInputBox === inputBox) {
                    filterInputBox = undefined;
                }
                inputBox.dispose();
            });

            inputBox.show();
        })
    );

    // Refresh
    context.subscriptions.push(
        vscode.commands.registerCommand('remoteBridge.refresh', () => {
            treeProvider.refresh();
        })
    );

    // Change Permissions
    context.subscriptions.push(
        vscode.commands.registerCommand('remoteBridge.changePermissions', async (uri: vscode.Uri) => {
            if (!uri || uri.scheme !== 'remote-bridge') {
                vscode.window.showErrorMessage(vscode.l10n.t('Change Permissions requires a remote file or folder.'));
                return;
            }
            const { connectionId, remotePath } = parseRemoteUri(uri);
            const adapter = connectionPool.getConnectedAdapter(connectionId);
            if (!adapter) {
                vscode.window.showErrorMessage(vscode.l10n.t('Not connected. Please connect to the server first.'));
                return;
            }
            if (!adapter.chmod || !adapter.getUnixMode) {
                vscode.window.showWarningMessage(vscode.l10n.t('Permissions not available for this connection or protocol.'));
                return;
            }
            const currentMode = await adapter.getUnixMode(remotePath);
            const currentOctal = currentMode !== undefined ? (currentMode & 0o7777).toString(8).padStart(3, '0') : undefined;
            const currentRwx = currentMode !== undefined ? modeToRwx(currentMode) : undefined;
            const filename = remotePath.split('/').pop() || remotePath;
            const newInput = await vscode.window.showInputBox({
                title: vscode.l10n.t('Change Permissions \u2014 {0}', filename),
                prompt: currentRwx
                    ? vscode.l10n.t('Current permissions: {0} ({1})', currentOctal ?? '???', currentRwx)
                    : vscode.l10n.t('Enter octal permissions'),
                value: currentOctal,
                placeHolder: vscode.l10n.t('e.g. 755 or 644'),
                validateInput: (v) => {
                    if (!/^[0-7]{3,4}$/.test(v.trim())) {
                        return vscode.l10n.t('Invalid mode: use 3 or 4 octal digits (0\u20137), e.g. 755 or 0755');
                    }
                    return null;
                },
            });
            if (!newInput) { return; }
            const newMode = parseInt(newInput.trim(), 8);
            try {
                await adapter.chmod(remotePath, newMode);
                cacheService.invalidatePath(connectionId, remotePath);
                vscode.window.showInformationMessage(
                    vscode.l10n.t('Permissions changed to {0}', newInput.trim().padStart(3, '0'))
                );
            } catch (err) {
                vscode.window.showErrorMessage(
                    vscode.l10n.t('Failed to change permissions: {0}', String(err instanceof Error ? err.message : err))
                );
            }
        })
    );
}

// ─── Helper Functions ───────────────────────────────────────────

/** Fire-and-forget variant used in event handlers. */
function setEncryptionContextKeys(encryption: EncryptionService): void {
    vscode.commands.executeCommand('setContext', 'remoteBridge.encryptionEnabled', encryption.isEnabled());
    vscode.commands.executeCommand('setContext', 'remoteBridge.encryptionUnlocked', encryption.isUnlocked());
}

/** Awaitable variant used during activation to ensure keys are set before the welcome view renders. */
async function setEncryptionContextKeysAsync(encryption: EncryptionService): Promise<void> {
    await Promise.all([
        vscode.commands.executeCommand('setContext', 'remoteBridge.encryptionEnabled', encryption.isEnabled()),
        vscode.commands.executeCommand('setContext', 'remoteBridge.encryptionUnlocked', encryption.isUnlocked()),
    ]);
}

async function promptMasterPassword(encryption: EncryptionService): Promise<boolean> {
    for (let attempts = 0; attempts < 3; attempts++) {
        const password = await vscode.window.showInputBox({
            title: vscode.l10n.t('Master Password'),
            prompt: vscode.l10n.t('Enter master password to unlock connections'),
            password: true,
            ignoreFocusOut: true,
        });

        if (!password) {
            return false;
        }

        const valid = await encryption.unlock(password);
        if (valid) {
            return true;
        }

        const remaining = 2 - attempts;
        const message = vscode.l10n.t('Incorrect master password. {0} attempts remaining.', String(remaining));
        if (remaining > 0) {
            vscode.window.showErrorMessage(message);
        } else {
            // Last attempt failed: offer the way out for a forgotten password.
            const forgot = vscode.l10n.t('Forgot Password?');
            void vscode.window.showErrorMessage(message, forgot).then((choice) => {
                if (choice === forgot) {
                    void vscode.commands.executeCommand('remoteBridge.resetMasterPassword');
                }
            });
        }
    }

    return false;
}

async function handleImportResult(resultPromise: Promise<ImportResult>): Promise<void> {
    try {
        let result = await vscode.window.withProgress(
            {
                location: vscode.ProgressLocation.Notification,
                title: vscode.l10n.t('Importing connections...'),
                cancellable: false,
            },
            () => resultPromise
        );

        if (result.errors.length > 0) {
            for (const error of result.errors) {
                vscode.window.showWarningMessage(error);
            }
        }

        if (result.warnings && result.warnings.length > 0) {
            for (const warning of result.warnings) {
                vscode.window.showWarningMessage(warning);
            }
        }

        if (result.imported.length === 0) {
            vscode.window.showInformationMessage(
                vscode.l10n.t('No connections were imported.')
            );
            return;
        }

        // N7: Let the user review and uncheck unwanted entries before persisting.
        const sourceLabel = getImportSourceLabel(result.source);
        const previewed = await ImportPreviewPanel.show(extensionUri, result, connectionManager, sourceLabel);
        if (!previewed) {
            return;
        }
        if (previewed.imported.length === 0) {
            vscode.window.showInformationMessage(
                vscode.l10n.t('No connections were imported.')
            );
            return;
        }
        result = previewed;

        // Create folder hierarchy first (WinSCP import)
        const folderPathToId = new Map<string, string>();
        const normalizeFolderPath = (value: string): string =>
            value
                .split('/')
                .map((segment) => segment.trim().toLowerCase())
                .filter((segment) => segment.length > 0)
                .join('/');
        const existingFolders = connectionManager.getFolders();
        const byId = new Map(existingFolders.map((folder) => [folder.id, folder]));

        const getExistingPath = (folderId: string): string => {
            const folder = byId.get(folderId);
            if (!folder) {
                return '';
            }
            if (!folder.parentId) {
                return folder.name;
            }
            const parentPath = getExistingPath(folder.parentId);
            return parentPath ? `${parentPath}/${folder.name}` : folder.name;
        };

        for (const folder of existingFolders) {
            const normalizedPath = normalizeFolderPath(getExistingPath(folder.id));
            if (!normalizedPath) {
                continue;
            }
            if (!folderPathToId.has(normalizedPath)) {
                folderPathToId.set(normalizedPath, folder.id);
            }
        }

        if (result.folders && result.folders.length > 0) {
            const sortedFolders = [...result.folders].sort(
                (a, b) => a.path.split('/').length - b.path.split('/').length
            );

            for (const folder of sortedFolders) {
                const normalizedPath = normalizeFolderPath(folder.path);
                if (!normalizedPath || folderPathToId.has(normalizedPath)) {
                    continue;
                }

                const parentId = folder.parentPath
                    ? folderPathToId.get(normalizeFolderPath(folder.parentPath))
                    : undefined;

                const alreadyExisting = connectionManager
                    .getFolders()
                    .find((item) => item.name.trim().toLowerCase() === folder.name.trim().toLowerCase() && item.parentId === parentId);

                if (alreadyExisting) {
                    folderPathToId.set(normalizedPath, alreadyExisting.id);
                    continue;
                }

                const created = await connectionManager.addFolder(folder.name, parentId);
                folderPathToId.set(normalizedPath, created.id);
            }
        }

        const importedConnections = result.imported.map((connection) => {
            const importKey = `${connection.folderId ?? ''}::${connection.name}`;
            if (!connection.folderId) {
                return {
                    ...connection,
                    _importKey: importKey,
                } as ConnectionConfig & { _importKey: string };
            }
            const mappedFolderId = folderPathToId.get(normalizeFolderPath(connection.folderId));
            if (!mappedFolderId) {
                return {
                    ...connection,
                    _importKey: importKey,
                } as ConnectionConfig & { _importKey: string };
            }
            return {
                ...connection,
                folderId: mappedFolderId,
                _importKey: importKey,
            } as ConnectionConfig & { _importKey: string };
        });

        // Store imported connections
        const passwords = result.passwords;
        const passphrases = result.passphrases;
        const proxyPasswords = result.proxyPasswords;
        const jumpResult = result as ImportResult & {
            jumpPasswords?: Map<string, string>;
            jumpPassphrases?: Map<string, string>;
        };
        const importCredentials = {
            passwords,
            passphrases,
            proxyPasswords,
            jumpPasswords: jumpResult.jumpPasswords,
            jumpPassphrases: jumpResult.jumpPassphrases,
        };
        const importResult = await connectionManager.importConnections(
            importedConnections,
            importCredentials
        );

        if (importResult.errors.length > 0) {
            vscode.window.showWarningMessage(
                vscode.l10n.t('Some connections failed to import: {0}', importResult.errors.join('; '))
            );
        }

        const count = importResult.imported;
        const message =
            count === 1
                ? vscode.l10n.t('Imported 1 connection from {0}.', sourceLabel)
                : vscode.l10n.t('Imported {0} connections from {1}.', String(count), sourceLabel);

        vscode.window.showInformationMessage(message);
    } catch (err) {
        const message = err instanceof Error ? err.message : String(err);
        vscode.window.showErrorMessage(
            vscode.l10n.t('Import failed: {0}', message)
        );
    }
}
