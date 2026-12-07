import * as vscode from 'vscode';
import {
    ConnectionConfig,
    ConnectionFolder,
    ConnectionSecrets,
    ConnectionStore,
    Tombstone,
    CONNECTION_STORE_VERSION,
    CONNECTION_SECRET_KEY_PREFIX,
    secretKeyForPassword,
    secretKeyForPassphrase,
    secretKeyForProxyPassword,
    secretKeyForJumpPassword,
    secretKeyForJumpPassphrase,
} from '../types/connection';
import { EncryptionService } from './encryptionService';
import { BackupService } from './backupService';
import { generateId } from '../utils/uriParser';

/** Tombstones older than this are pruned on every save. */
// Tombstones (deletion markers) are kept for 30 days so a device that's been
// offline for under a month can still observe the deletion and skip resurrecting
// the entry on next sync. After this window, very old tombstones are pruned to
// keep the synced store small. If a long-offline device returns past the TTL
// it may re-add its locally-edited copy of the entry; that's an accepted
// trade-off vs unbounded tombstone growth.
const TOMBSTONE_TTL = 30 * 24 * 60 * 60 * 1000; // 30 days in ms

/**
 * Result returned by load() when data from another device was applied.
 * Describes what changed relative to the previous in-memory state.
 */
export interface SyncLoadResult {
    connectionsAdded: number;
    connectionsUpdated: number;
    connectionsRemoved: number;
    foldersAdded: number;
    foldersRemoved: number;
    source: 'remote' | 'local' | 'merge' | 'fresh' | 'none';
    /** True when the merged store differs from the persisted blob (local-only items or
     *  tombstones won the merge), so the caller must save to push it back. */
    needsWriteBack?: boolean;
}

/**
 * Manages CRUD operations on connections and folders.
 * Handles persistence via EncryptionService (which handles globalState + optional encryption).
 * Secrets (passwords, passphrases) are stored separately in VS Code SecretStorage.
 */
export class ConnectionManager implements vscode.Disposable {
    private _store: ConnectionStore | null = null;
    private _loaded = false;
    /** Cached local-shadow data kept across lock/unlock cycles after a remote password change. */
    private _pendingLocalStore: ConnectionStore | null = null;
    /** Monotonic counter incremented on every synchronous in-memory mutation so that a
     *  concurrent load() can detect it was pre-empted and must not overwrite fresh data. */
    private _storeVersion = 0;
    /** True while the in-memory store was dropped because the encryption service locked. */
    private _droppedOnLock = false;
    private readonly _lockSubscription: vscode.Disposable;
    /** Serial queue that prevents concurrent load() / explicit save() calls. */
    private _lockQueue: Promise<void> = Promise.resolve();

    private readonly _onDidChange = new vscode.EventEmitter<void>();
    readonly onDidChange = this._onDidChange.event;

    private readonly _onDidUpdateConnection = new vscode.EventEmitter<{ previous: ConnectionConfig; current: ConnectionConfig }>();
    /** Fired after updateConnection() saved, with the configuration before and after the edit. */
    readonly onDidUpdateConnection = this._onDidUpdateConnection.event;

    constructor(
        private readonly _encryption: EncryptionService,
        private readonly _secrets: vscode.SecretStorage,
        private readonly _backup?: BackupService
    ) {
        // Locking only zeroes the key; drop the decrypted store too so nothing keeps
        // serving (or mutating) connections while the master password is not entered.
        this._lockSubscription = this._encryption.onDidLock(() => {
            if (!this._encryption.isEnabled()) {
                return;
            }
            if (this._store && !this._pendingLocalStore &&
                (this._store.connections.length > 0 || this._store.folders.length > 0)) {
                this._pendingLocalStore = this._store; // kept for the merge after re-unlock
            }
            this._store = null;
            this._droppedOnLock = true;
            this._onDidChange.fire();
        });
    }

    /** Throws when master-password encryption is on and the store is locked. */
    private _assertWritable(): void {
        if (this._encryption.isEnabled() && !this._encryption.isUnlocked()) {
            throw new Error(vscode.l10n.t('The connection store is locked \u2014 unlock it with your master password first.'));
        }
    }

    /** Store for read-only accessors: empty (not an error) while the store is locked. */
    private _readStore(): ConnectionStore {
        if (this._droppedOnLock && !this._store) {
            return { version: CONNECTION_STORE_VERSION, folders: [], connections: [] };
        }
        return this._requireStore();
    }

    /**
     * Acquire the serial lock. Prevents concurrent load() and explicit save() calls.
     * Errors in fn propagate to the caller; the lock chain is never broken.
     */
    private _withLock<T>(fn: () => Promise<T>): Promise<T> {
        const task = this._lockQueue.then(fn);
        this._lockQueue = task.then(() => undefined, () => undefined);
        return task;
    }

    // ─── Initialization ────────────────────────────────────────

    /**
     * Load the connection store from persistence.
     * Must be called after master password unlock (if applicable).
     *
     * Load order is critical: the local shadow must be read BEFORE `loadStore()`
     * because `loadStore()` may detect a remote master-password change, call
     * `lock()` (which zeroes the derived key), and return null — leaving the
     * local shadow unreadable.  Reading the shadow first preserves it so the
     * merge can still happen after the user re-enters the new password.
     */
    async load(): Promise<SyncLoadResult | undefined> {
        return this._withLock(async (): Promise<SyncLoadResult | undefined> => {
            // Snapshot pre-load state for diff calculation and concurrent-mutation safety guard.
            const prevVersion = this._storeVersion;
            const prevConnIds = new Set(this._store?.connections.map(c => c.id) ?? []);
            const prevConnUpdatedAt = new Map(this._store?.connections.map(c => [c.id, c.updatedAt ?? 0]) ?? []);
            const prevFolderIds = new Set(this._store?.folders.map(f => f.id) ?? []);

            // 1. Read local shadow BEFORE loadStore() may call lock().
            let localSource = await this._encryption.loadLocalStore();

            // Fallback: pending cache (survives key rotation) or current in-memory
            // store.  This handles the re-unlock case after a remote password change
            // where the shadow was encrypted with the old key.
            if (!localSource) {
                localSource =
                    this._pendingLocalStore ??
                    ((this._store &&
                        (this._store.connections.length > 0 ||
                            this._store.folders.length > 0))
                        ? this._store
                        : null);
            }

            // Cache so the next load() call still has the local data if the shadow
            // key has rotated (i.e. loadLocalStore() returns null again).
            this._pendingLocalStore = localSource;

            // 2. Load the synced / master-password-protected store.
            //    May internally call lock() on remote-password-change detection.
            const remote = await this._encryption.loadStore();

            // 3. Determine the candidate store to apply.
            if (this._encryption.isEnabled() && !this._encryption.isUnlocked()) {
                // loadStore() locked the service (remote password change): do not repopulate
                // the dropped store; the local shadow stays pending for the re-unlock merge.
                if (!this._store) {
                    // Read accessors serve an empty list while locked instead of throwing.
                    this._droppedOnLock = true;
                }
                this._loaded = true;
                this._onDidChange.fire();
                return undefined;
            }

            let candidate: ConnectionStore | null = null;
            let shouldRestoreSecrets = false;
            let forceOverwriteSecrets = false;
            let source: SyncLoadResult['source'] = 'none';
            let needsWriteBack = false;

            if (remote && localSource && this._isSyncEnabled()) {
                try {
                    candidate = this._mergeStores(localSource, remote);
                    shouldRestoreSecrets = true;
                    forceOverwriteSecrets = true;
                    source = 'merge';
                    needsWriteBack = this._differsFromRemote(candidate, remote);
                } catch {
                    // Merge threw unexpectedly — keep existing in-memory data.
                    this._pendingLocalStore = null;
                    this._loaded = true;
                    this._onDidChange.fire();
                    return undefined;
                }
            } else if (remote) {
                candidate = remote;
                shouldRestoreSecrets = true;
                source = 'remote';
            } else if (localSource) {
                // Synced store unavailable — fall back to local shadow.
                candidate = localSource;
                source = 'local';
            } else if (!this._store || (this._store.connections.length === 0 && this._store.folders.length === 0)) {
                // No data anywhere — start fresh.
                candidate = { version: CONNECTION_STORE_VERSION, folders: [], connections: [] };
                source = 'fresh';
            }
            // else: candidate = null → keep existing in-memory data

            // Safety guard: abort if a concurrent mutation modified _store since we started.
            // The mutation already saved its state; applying our stale candidate would cause data loss.
            if (candidate !== null && this._storeVersion !== prevVersion) {
                this._pendingLocalStore = null;
                this._loaded = true;
                this._onDidChange.fire();
                return undefined;
            }

            // Safety guard: don't silently replace a non-empty store with an empty candidate
            // (guards against corrupt or incomplete sync data arriving before the real payload).
            // A merge result can legitimately be empty when remote tombstones delete every
            // item, so the guard only applies to unmerged candidates.
            const prevHasData = prevConnIds.size > 0 || prevFolderIds.size > 0;
            if (candidate !== null && source !== 'merge' && prevHasData &&
                candidate.connections.length === 0 && candidate.folders.length === 0) {
                this._pendingLocalStore = null;
                this._loaded = true;
                this._onDidChange.fire();
                return undefined;
            }

            if (candidate !== null) {
                this._store = candidate;
                this._droppedOnLock = false;
                if (shouldRestoreSecrets) {
                    await this._restoreSecretsFromStore(forceOverwriteSecrets);
                }
                if (source === 'merge') {
                    // Connections removed by the merge (deleted on another device) must not
                    // leave their secrets behind in SecretStorage.
                    const keptIds = new Set(candidate.connections.map(c => c.id));
                    for (const id of prevConnIds) {
                        if (!keptIds.has(id)) {
                            await this._deleteSecrets(id);
                        }
                    }
                }
            }
            // else: keep existing in-memory data (load failed but we have something)

            this._pendingLocalStore = null;
            this._loaded = true;
            this._onDidChange.fire();

            if (candidate === null || source === 'none' || source === 'fresh') {
                return undefined;
            }

            // Compute diff relative to the pre-load snapshot.
            const newConnIds = new Set(this._store!.connections.map(c => c.id));
            const connectionsAdded    = [...newConnIds].filter(id => !prevConnIds.has(id)).length;
            const connectionsRemoved  = [...prevConnIds].filter(id => !newConnIds.has(id)).length;
            const connectionsUpdated  = [...newConnIds].filter(id =>
                prevConnIds.has(id) &&
                (this._store!.connections.find(c => c.id === id)?.updatedAt ?? 0) > (prevConnUpdatedAt.get(id) ?? 0)
            ).length;
            const newFolderIds = new Set(this._store!.folders.map(f => f.id));
            const foldersAdded   = [...newFolderIds].filter(id => !prevFolderIds.has(id)).length;
            const foldersRemoved = [...prevFolderIds].filter(id => !newFolderIds.has(id)).length;

            return { connectionsAdded, connectionsUpdated, connectionsRemoved, foldersAdded, foldersRemoved, source, needsWriteBack };
        });
    }

    /**
     * Save the current store state to persistence.
     * Public: serialised through the lock so explicit callers (e.g. SyncService)
     * never run concurrently with an in-progress load().
     */
    async save(): Promise<void> {
        return this._withLock(() => this._saveCore());
    }

    /**
     * Internal (unlocked) save — called directly by mutation methods that
     * already hold a version-counter guard against concurrent load() interference.
     */
    private async _saveCore(mergeWithPersisted = true): Promise<void> {
        if (!this._store) {
            return;
        }

        // With Settings Sync enabled another device (or window) may have replaced the
        // persisted blob since we last loaded it. Merge it in first so this save does
        // not overwrite the newer remote data.
        if (mergeWithPersisted && this._isSyncEnabled() && this._encryption.isUnlocked()) {
            const persisted = await this._encryption.loadStore();
            if (persisted && this._store) {
                try {
                    const merged = this._mergeStores(this._store, persisted);
                    this._store.folders = merged.folders;
                    this._store.connections = merged.connections;
                    this._store.tombstones = merged.tombstones;
                    this._store.secrets = merged.secrets;
                } catch {
                    // Merge failed — fall back to saving the in-memory store as before.
                }
            }
            if (!this._store) {
                return;
            }
        }

        // Prune tombstones older than TOMBSTONE_TTL before persisting.
        if (this._store.tombstones) {
            const cutoff = Date.now() - TOMBSTONE_TTL;
            this._store.tombstones = this._store.tombstones.filter(
                (t) => t.deletedAt >= cutoff
            );
            if (this._store.tombstones.length === 0) {
                delete this._store.tombstones;
            }
        }

        // Bundle secrets into the store whenever master password is active.
        // This covers both cross-device sync and encrypted local backups.
        if (this._encryption.isEnabled() && this._encryption.isUnlocked()) {
            await this._syncSecretsToStore();
        }

        await this._encryption.saveStore(this._store);

        // Remove secrets from the in-memory store after they were persisted encrypted
        if (this._store.secrets) {
            delete this._store.secrets;
        }

        // Create encrypted backup (fire-and-forget; must not block save)
        if (this._backup && this._encryption.isEnabled()) {
            const blob = this._encryption.getEncryptedBlob();
            const meta = this._encryption.getMeta();
            if (blob && meta) {
                this._backup.createBackupIfNeeded(blob, meta).catch(() => {});
            }
        }
    }

    // ─── Sync Helpers ──────────────────────────────────────────

    /**
     * Returns true when both conditions for cross-device sync are met:
     * - The `remoteBridge.security.syncConnections` setting is enabled
     * - Master password encryption is active (so secrets travel encrypted)
     */
    private _isSyncEnabled(): boolean {
        const config = vscode.workspace.getConfiguration('remoteBridge.security');
        return !!config.get<boolean>('syncConnections') && this._encryption.isEnabled();
    }

    /**
     * Merge two stores from potentially different devices into a single
     * authoritative store.
     *
     * Rules:
     * - Newer `updatedAt` wins; local wins on tie (equal or missing timestamps).
     * - A tombstone beats an edit only if `deletedAt > winner.updatedAt`.
     * - Tombstones are unioned, deduped (keep latest deletedAt) and pruned.
     * - Dangling `folderId` / `parentId` references are cleared to root.
     * - Winner's bundled secrets are forwarded to the result.
     */
    private _mergeStores(
        local: ConnectionStore,
        remote: ConnectionStore
    ): ConnectionStore {
        const cutoff = Date.now() - TOMBSTONE_TTL;

        // ── Tombstones: union, dedup (keep latest deletedAt), prune old ──────
        const tombstoneMap = new Map<string, Tombstone>();
        for (const t of [
            ...(local.tombstones ?? []),
            ...(remote.tombstones ?? []),
        ]) {
            const existing = tombstoneMap.get(t.id);
            if (!existing || t.deletedAt > existing.deletedAt) {
                tombstoneMap.set(t.id, t);
            }
        }
        const tombstones = [...tombstoneMap.values()].filter(
            (t) => t.deletedAt >= cutoff
        );

        // ── Connections ───────────────────────────────────────────────────────
        const localConnMap = new Map(local.connections.map((c) => [c.id, c]));
        const remoteConnMap = new Map(remote.connections.map((c) => [c.id, c]));
        const allConnIds = new Set([...localConnMap.keys(), ...remoteConnMap.keys()]);

        const mergedConnections: ConnectionConfig[] = [];
        const survivingConnIds = new Set<string>();
        // Track winner source to select the right bundled secrets later.
        const winnerIsLocalMap = new Map<string, boolean>();

        for (const id of allConnIds) {
            const tombstone = tombstoneMap.get(id);
            const lc = localConnMap.get(id);
            const rc = remoteConnMap.get(id);

            let winner: ConnectionConfig;
            let isLocal: boolean;

            if (lc && rc) {
                // Local wins on tie (>= means equal timestamps → local).
                isLocal = (lc.updatedAt ?? 0) >= (rc.updatedAt ?? 0);
                winner = isLocal ? lc : rc;
            } else if (lc) {
                winner = lc;
                isLocal = true;
            } else {
                winner = rc!;
                isLocal = false;
            }

            // Tombstone overrides only if deletion happened AFTER the last edit.
            if (tombstone && tombstone.deletedAt > (winner.updatedAt ?? 0)) {
                continue;
            }

            mergedConnections.push({ ...winner });
            survivingConnIds.add(id);
            winnerIsLocalMap.set(id, isLocal);
        }

        // ── Folders ───────────────────────────────────────────────────────────
        const localFolderMap = new Map(local.folders.map((f) => [f.id, f]));
        const remoteFolderMap = new Map(remote.folders.map((f) => [f.id, f]));
        const allFolderIds = new Set([
            ...localFolderMap.keys(),
            ...remoteFolderMap.keys(),
        ]);

        const mergedFolders: ConnectionFolder[] = [];
        const survivingFolderIds = new Set<string>();

        for (const id of allFolderIds) {
            const tombstone = tombstoneMap.get(id);
            const lf = localFolderMap.get(id);
            const rf = remoteFolderMap.get(id);

            let winner: ConnectionFolder;
            if (lf && rf) {
                winner =
                    (lf.updatedAt ?? 0) >= (rf.updatedAt ?? 0) ? lf : rf;
            } else {
                winner = (lf ?? rf)!;
            }

            if (tombstone && tombstone.deletedAt > (winner.updatedAt ?? 0)) {
                continue;
            }

            mergedFolders.push({ ...winner });
            survivingFolderIds.add(id);
        }

        // ── Fix dangling references ───────────────────────────────────────────
        for (const conn of mergedConnections) {
            if (conn.folderId && !survivingFolderIds.has(conn.folderId)) {
                conn.folderId = undefined;
            }
        }
        for (const folder of mergedFolders) {
            if (folder.parentId && !survivingFolderIds.has(folder.parentId)) {
                folder.parentId = undefined;
            }
        }

        // ── Break parent cycles introduced by remote edits ──────────────────
        // A merge that picks a remote folder as the winner can create a cycle
        // (A→B→A) when the local store had a different parent chain. Walk
        // each folder's ancestry and reset `parentId` to undefined the first
        // time a previously-seen id reappears.
        const folderById = new Map(mergedFolders.map((f) => [f.id, f]));
        for (const folder of mergedFolders) {
            const seen = new Set<string>([folder.id]);
            let cursor: ConnectionFolder | undefined = folder;
            // Walk ancestors; depth bounded by mergedFolders.length so a
            // pathological store cannot loop forever.
            for (let i = 0; i < mergedFolders.length && cursor?.parentId; i++) {
                if (seen.has(cursor.parentId)) {
                    folder.parentId = undefined;
                    break;
                }
                seen.add(cursor.parentId);
                cursor = folderById.get(cursor.parentId);
            }
        }

        // ── Secrets: use the winner connection's source secrets ───────────────
        const mergedSecrets: Record<string, ConnectionSecrets> = {};
        for (const [id, isLocal] of winnerIsLocalMap) {
            if (!survivingConnIds.has(id)) {
                continue;
            }
            const sourceSecrets = isLocal ? local.secrets : remote.secrets;
            if (sourceSecrets?.[id]) {
                mergedSecrets[id] = sourceSecrets[id];
            }
        }

        return {
            version: CONNECTION_STORE_VERSION,
            folders: mergedFolders,
            connections: mergedConnections,
            tombstones: tombstones.length > 0 ? tombstones : undefined,
            secrets:
                Object.keys(mergedSecrets).length > 0
                    ? mergedSecrets
                    : undefined,
        };
    }

    /**
     * True when the merged store differs from the remote blob in connections, folders
     * or tombstones (compared by id, timestamp and placement).
     */
    private _differsFromRemote(merged: ConnectionStore, remote: ConnectionStore): boolean {
        const sig = (s: ConnectionStore): string => JSON.stringify([
            s.connections.map(c => [c.id, c.updatedAt ?? 0, c.folderId ?? '']).sort(),
            s.folders.map(f => [f.id, f.updatedAt ?? 0, f.parentId ?? '']).sort(),
            (s.tombstones ?? []).map(t => [t.id, t.deletedAt]).sort(),
        ]);
        return sig(merged) !== sig(remote);
    }

    private async _deleteSecrets(id: string): Promise<void> {
        await this._secrets.delete(secretKeyForPassword(id));
        await this._secrets.delete(secretKeyForPassphrase(id));
        await this._secrets.delete(secretKeyForProxyPassword(id));
        await this._secrets.delete(secretKeyForJumpPassword(id));
        await this._secrets.delete(secretKeyForJumpPassphrase(id));
    }

    /**
     * Reads secrets from SecretStorage and writes them into the in-memory store
     * so that they are included when the encrypted store is persisted.
     * Called from save() whenever master password encryption is active.
     */
    private async _syncSecretsToStore(): Promise<void> {
        if (!this._store) {
            return;
        }
        const secrets: Record<string, ConnectionSecrets> = {};
        // Secrets bundled by a merge with the persisted blob that are not (yet) in
        // local SecretStorage are kept rather than dropped.
        const bundled = this._store.secrets;
        for (const conn of this._store.connections) {
            const entry: ConnectionSecrets = {};
            const pw = await this._secrets.get(secretKeyForPassword(conn.id));
            const pp = await this._secrets.get(secretKeyForPassphrase(conn.id));
            const proxy = await this._secrets.get(secretKeyForProxyPassword(conn.id));
            const jumpPw = await this._secrets.get(secretKeyForJumpPassword(conn.id));
            const jumpPp = await this._secrets.get(secretKeyForJumpPassphrase(conn.id));
            const fallback = bundled?.[conn.id];
            if (pw) { entry.password = pw; } else if (fallback?.password) { entry.password = fallback.password; }
            if (pp) { entry.passphrase = pp; } else if (fallback?.passphrase) { entry.passphrase = fallback.passphrase; }
            if (proxy) { entry.proxyPassword = proxy; } else if (fallback?.proxyPassword) { entry.proxyPassword = fallback.proxyPassword; }
            if (jumpPw) { entry.jumpPassword = jumpPw; } else if (fallback?.jumpPassword) { entry.jumpPassword = fallback.jumpPassword; }
            if (jumpPp) { entry.jumpPassphrase = jumpPp; } else if (fallback?.jumpPassphrase) { entry.jumpPassphrase = fallback.jumpPassphrase; }
            if (Object.keys(entry).length > 0) {
                secrets[conn.id] = entry;
            }
        }
        this._store.secrets = Object.keys(secrets).length > 0 ? secrets : undefined;
    }

    /**
     * Reads secrets bundled in the store (populated on another device during sync
     * or restored from a backup) and writes them into local SecretStorage.
     * Called from load() after the store has been decrypted.
     *
     * @param forceOverwrite  When true, existing SecretStorage values are overwritten
     *                        (used after backup restore where the backup is authoritative).
     */
    private async _restoreSecretsFromStore(
        forceOverwrite = false
    ): Promise<void> {
        if (!this._store?.secrets) {
            return;
        }
        for (const [id, entry] of Object.entries(this._store.secrets)) {
            if (entry.password) {
                if (forceOverwrite || !(await this._secrets.get(secretKeyForPassword(id)))) {
                    await this._secrets.store(secretKeyForPassword(id), entry.password);
                }
            }
            if (entry.passphrase) {
                if (forceOverwrite || !(await this._secrets.get(secretKeyForPassphrase(id)))) {
                    await this._secrets.store(secretKeyForPassphrase(id), entry.passphrase);
                }
            }
            if (entry.proxyPassword) {
                if (forceOverwrite || !(await this._secrets.get(secretKeyForProxyPassword(id)))) {
                    await this._secrets.store(secretKeyForProxyPassword(id), entry.proxyPassword);
                }
            }
            if (entry.jumpPassword) {
                if (forceOverwrite || !(await this._secrets.get(secretKeyForJumpPassword(id)))) {
                    await this._secrets.store(secretKeyForJumpPassword(id), entry.jumpPassword);
                }
            }
            if (entry.jumpPassphrase) {
                if (forceOverwrite || !(await this._secrets.get(secretKeyForJumpPassphrase(id)))) {
                    await this._secrets.store(secretKeyForJumpPassphrase(id), entry.jumpPassphrase);
                }
            }
        }
        // Remove secrets from the in-memory store — they live in SecretStorage locally
        delete this._store.secrets;
    }

    // ─── Connections ───────────────────────────────────────────

    getConnections(): ConnectionConfig[] {
        return this._readStore().connections;
    }

    getConnection(id: string): ConnectionConfig | undefined {
        return this._readStore().connections.find((c) => c.id === id);
    }

    /**
     * Find a connection by name (case-insensitive).
     */
    findConnectionByName(name: string): ConnectionConfig | undefined {
        const lower = name.toLowerCase();
        return this._readStore().connections.find(
            (c) => c.name.toLowerCase() === lower
        );
    }

    /**
     * Fuzzy-find a connection when exact name match fails.
     * Tries: (1) host substring match, (2) partial name match.
     * Returns the first match, or undefined if nothing fits.
     */
    findConnectionFuzzy(input: string): ConnectionConfig | undefined {
        const lower = input.toLowerCase();
        const connections = this._readStore().connections;
        // Host match: input contains the host or host contains input
        const byHost = connections.find(
            (c) => lower.includes(c.host.toLowerCase()) || c.host.toLowerCase().includes(lower)
        );
        if (byHost) { return byHost; }
        // Partial name match: input is a substring of name or vice-versa
        return connections.find(
            (c) =>
                c.name.toLowerCase().includes(lower) ||
                lower.includes(c.name.toLowerCase())
        );
    }

    async addConnection(
        config: Omit<ConnectionConfig, 'id' | 'sortOrder'>,
        password?: string,
        passphrase?: string,
        proxyPassword?: string,
        jumpPassword?: string,
        jumpPassphrase?: string
    ): Promise<ConnectionConfig> {
        const connection = await this._addConnectionNoSave(
            config, password, passphrase, proxyPassword, jumpPassword, jumpPassphrase
        );
        await this._saveCore();
        this._onDidChange.fire();
        return connection;
    }

    /** Adds a connection and its secrets to the in-memory store without persisting. */
    private async _addConnectionNoSave(
        config: Omit<ConnectionConfig, 'id' | 'sortOrder'>,
        password?: string,
        passphrase?: string,
        proxyPassword?: string,
        jumpPassword?: string,
        jumpPassphrase?: string
    ): Promise<ConnectionConfig> {
        this._assertWritable();
        const store = this._requireStore();

        // Ensure connection name is unique
        const nameLower = config.name.trim().toLowerCase();
        if (store.connections.some(c => c.name.toLowerCase() === nameLower)) {
            throw new Error(vscode.l10n.t('A connection named "{0}" already exists', config.name));
        }

        this._storeVersion++;
        const id = generateId();
        const sortOrder = store.connections.filter(
            (c) => c.folderId === config.folderId
        ).length;

        const connection: ConnectionConfig = {
            ...config,
            id,
            sortOrder,
            updatedAt: Date.now(),
        };

        store.connections.push(connection);

        // Store secrets
        if (password) {
            await this._secrets.store(secretKeyForPassword(id), password);
        }
        if (passphrase) {
            await this._secrets.store(secretKeyForPassphrase(id), passphrase);
        }
        if (proxyPassword) {
            await this._secrets.store(secretKeyForProxyPassword(id), proxyPassword);
        }
        if (jumpPassword) {
            await this._secrets.store(secretKeyForJumpPassword(id), jumpPassword);
        }
        if (jumpPassphrase) {
            await this._secrets.store(secretKeyForJumpPassphrase(id), jumpPassphrase);
        }

        return connection;
    }

    async updateConnection(
        id: string,
        updates: Partial<Omit<ConnectionConfig, 'id'>>,
        password?: string,
        passphrase?: string,
        proxyPassword?: string,
        jumpPassword?: string,
        jumpPassphrase?: string
    ): Promise<void> {
        this._assertWritable();
        const store = this._requireStore();
        const index = store.connections.findIndex((c) => c.id === id);
        if (index === -1) {
            throw new Error(vscode.l10n.t('Connection not found'));
        }

        const previous = store.connections[index];
        if (updates.name !== undefined) {
            // Same uniqueness rule as addConnection, checked only when the name actually changes
            // (so connections that already share a name stay editable).
            const newLower = updates.name.trim().toLowerCase();
            if (newLower !== previous.name.trim().toLowerCase() &&
                store.connections.some(c => c.id !== id && c.name.toLowerCase() === newLower)) {
                throw new Error(vscode.l10n.t('A connection named "{0}" already exists', updates.name));
            }
        }

        this._storeVersion++;
        store.connections[index] = { ...previous, ...updates, updatedAt: Date.now() };
        const current = store.connections[index];

        if (password !== undefined) {
            if (password) {
                await this._secrets.store(secretKeyForPassword(id), password);
            } else {
                await this._secrets.delete(secretKeyForPassword(id));
            }
        }
        if (passphrase !== undefined) {
            if (passphrase) {
                await this._secrets.store(secretKeyForPassphrase(id), passphrase);
            } else {
                await this._secrets.delete(secretKeyForPassphrase(id));
            }
        }
        if (proxyPassword !== undefined) {
            if (proxyPassword) {
                await this._secrets.store(secretKeyForProxyPassword(id), proxyPassword);
            } else {
                await this._secrets.delete(secretKeyForProxyPassword(id));
            }
        }
        if (jumpPassword !== undefined) {
            if (jumpPassword) {
                await this._secrets.store(secretKeyForJumpPassword(id), jumpPassword);
            } else {
                await this._secrets.delete(secretKeyForJumpPassword(id));
            }
        }
        if (jumpPassphrase !== undefined) {
            if (jumpPassphrase) {
                await this._secrets.store(secretKeyForJumpPassphrase(id), jumpPassphrase);
            } else {
                await this._secrets.delete(secretKeyForJumpPassphrase(id));
            }
        }

        await this._saveCore();
        this._onDidChange.fire();
        this._onDidUpdateConnection.fire({ previous, current });
    }

    async deleteConnection(id: string): Promise<void> {
        this._assertWritable();
        const store = this._requireStore();
        this._storeVersion++;
        store.connections = store.connections.filter((c) => c.id !== id);
        store.tombstones = [...(store.tombstones ?? []), { id, deletedAt: Date.now() }];

        // Clean up secrets
        await this._secrets.delete(secretKeyForPassword(id));
        await this._secrets.delete(secretKeyForPassphrase(id));
        await this._secrets.delete(secretKeyForProxyPassword(id));
        await this._secrets.delete(secretKeyForJumpPassword(id));
        await this._secrets.delete(secretKeyForJumpPassphrase(id));

        await this._saveCore();
        this._onDidChange.fire();
    }

    async deleteConnections(ids: string[]): Promise<void> {
        if (ids.length === 0) {
            return;
        }
        this._assertWritable();

        const uniqueIds = [...new Set(ids)];
        const idsSet = new Set(uniqueIds);
        const store = this._requireStore();
        this._storeVersion++;
        store.connections = store.connections.filter((c) => !idsSet.has(c.id));

        const deletedAt = Date.now();
        store.tombstones = [
            ...(store.tombstones ?? []),
            ...uniqueIds.map((id) => ({ id, deletedAt })),
        ];

        for (const id of uniqueIds) {
            await this._secrets.delete(secretKeyForPassword(id));
            await this._secrets.delete(secretKeyForPassphrase(id));
            await this._secrets.delete(secretKeyForProxyPassword(id));
            await this._secrets.delete(secretKeyForJumpPassword(id));
            await this._secrets.delete(secretKeyForJumpPassphrase(id));
        }

        await this._saveCore();
        this._onDidChange.fire();
    }

    async duplicateConnection(id: string): Promise<ConnectionConfig> {
        const original = this.getConnection(id);
        if (!original) {
            throw new Error(vscode.l10n.t('Connection not found'));
        }

        const { id: _id, sortOrder: _sort, ...rest } = original;
        const password = await this._secrets.get(secretKeyForPassword(id));
        const passphrase = await this._secrets.get(secretKeyForPassphrase(id));
        const proxyPassword = await this._secrets.get(secretKeyForProxyPassword(id));
        const jumpPassword = await this._secrets.get(secretKeyForJumpPassword(id));
        const jumpPassphrase = await this._secrets.get(secretKeyForJumpPassphrase(id));

        // Pick a free name: "X (copy)", then "X (copy 2)", "X (copy 3)", ...
        const existingNames = new Set(this._readStore().connections.map(c => c.name.toLowerCase()));
        let name = vscode.l10n.t('{0} (copy)', original.name);
        for (let n = 2; existingNames.has(name.trim().toLowerCase()); n++) {
            name = vscode.l10n.t('{0} (copy {1})', original.name, String(n));
        }

        return this.addConnection(
            { ...rest, name },
            password ?? undefined,
            passphrase ?? undefined,
            proxyPassword ?? undefined,
            jumpPassword ?? undefined,
            jumpPassphrase ?? undefined
        );
    }

    async moveToFolder(connectionId: string, folderId: string | undefined): Promise<void> {
        await this.updateConnection(connectionId, { folderId });
    }

    async moveMultipleToFolder(connectionIds: string[], folderId: string | undefined): Promise<void> {
        if (connectionIds.length === 0) {
            return;
        }
        this._assertWritable();

        const uniqueIds = new Set(connectionIds);
        const store = this._requireStore();
        this._storeVersion++;
        for (const connection of store.connections) {
            if (uniqueIds.has(connection.id)) {
                connection.folderId = folderId;
                connection.updatedAt = Date.now();
            }
        }

        await this._saveCore();
        this._onDidChange.fire();
    }

    // ─── Folders ───────────────────────────────────────────────

    getFolders(): ConnectionFolder[] {
        return this._readStore().folders;
    }

    getFolder(id: string): ConnectionFolder | undefined {
        return this._readStore().folders.find((f) => f.id === id);
    }

    async addFolder(name: string, parentId?: string): Promise<ConnectionFolder> {
        this._assertWritable();
        const store = this._requireStore();
        this._storeVersion++;
        const sortOrder = store.folders.filter(
            (f) => f.parentId === parentId
        ).length;

        const folder: ConnectionFolder = {
            id: generateId(),
            name,
            parentId,
            sortOrder,
            updatedAt: Date.now(),
        };

        store.folders.push(folder);
        await this._saveCore();
        this._onDidChange.fire();
        return folder;
    }

    async renameFolder(id: string, newName: string): Promise<void> {
        this._assertWritable();
        const store = this._requireStore();
        const folder = store.folders.find((f) => f.id === id);
        if (!folder) {
            throw new Error(vscode.l10n.t('Folder not found'));
        }
        this._storeVersion++;
        folder.name = newName;
        folder.updatedAt = Date.now();
        await this._saveCore();
        this._onDidChange.fire();
    }

    /**
     * Delete a folder.
     *
     * With `moveConnectionsToParent` the folder's connections and subfolders are moved to
     * its parent. Otherwise the whole subtree is deleted: all nested subfolders and every
     * connection inside them, including their secrets.
     *
     * @returns ids of the connections that were deleted, so the caller can disconnect
     *          live sessions and clean up caches / workspace files for them.
     */
    async deleteFolder(id: string, moveConnectionsToParent = true): Promise<string[]> {
        this._assertWritable();
        const store = this._requireStore();
        const folder = store.folders.find((f) => f.id === id);
        if (!folder) {
            return [];
        }

        this._storeVersion++;
        const now = Date.now();
        const deletedConnectionIds: string[] = [];
        const removedFolderIds = new Set<string>([id]);
        if (moveConnectionsToParent) {
            // Move connections to parent folder
            for (const conn of store.connections) {
                if (conn.folderId === id) {
                    conn.folderId = folder.parentId;
                    conn.updatedAt = now;
                }
            }
            // Move subfolders to parent
            for (const sub of store.folders) {
                if (sub.parentId === id) {
                    sub.parentId = folder.parentId;
                    sub.updatedAt = now;
                }
            }
        } else {
            // Collect every descendant folder (iteratively; guards against parent cycles).
            let grew = true;
            while (grew) {
                grew = false;
                for (const f of store.folders) {
                    if (f.parentId && removedFolderIds.has(f.parentId) && !removedFolderIds.has(f.id)) {
                        removedFolderIds.add(f.id);
                        grew = true;
                    }
                }
            }
            for (const c of store.connections) {
                if (c.folderId && removedFolderIds.has(c.folderId)) {
                    deletedConnectionIds.push(c.id);
                }
            }
            const doomed = new Set(deletedConnectionIds);
            store.connections = store.connections.filter((c) => !doomed.has(c.id));
            for (const connId of deletedConnectionIds) {
                await this._deleteSecrets(connId);
            }
        }

        store.folders = store.folders.filter((f) => !removedFolderIds.has(f.id));
        // Record the deletions so sync can propagate them to other devices.
        store.tombstones = [
            ...(store.tombstones ?? []),
            ...[...removedFolderIds, ...deletedConnectionIds].map((tid) => ({ id: tid, deletedAt: now })),
        ];
        await this._saveCore();
        this._onDidChange.fire();
        return deletedConnectionIds;
    }

    // ─── Bulk Import ───────────────────────────────────────────

    async importConnections(
        connections: Array<Omit<ConnectionConfig, 'id' | 'sortOrder'>>,
        credentials?: {
            passwords?: Map<string, string>;
            passphrases?: Map<string, string>;
            proxyPasswords?: Map<string, string>;
            jumpPasswords?: Map<string, string>;
            jumpPassphrases?: Map<string, string>;
        },
        targetFolderId?: string
    ): Promise<{ imported: number; errors: string[] }> {
        this._assertWritable();
        let imported = 0;
        const errors: string[] = [];
        for (const config of connections) {
            try {
                const rawConfig = config as Omit<ConnectionConfig, 'id' | 'sortOrder'> & {
                    _importKey?: string;
                };
                const importKey = rawConfig._importKey ?? `${config.folderId ?? ''}::${config.name}`;
                const sanitizedConfig = Object.fromEntries(
                    Object.entries(rawConfig).filter(([key]) => !key.startsWith('_'))
                ) as Omit<ConnectionConfig, 'id' | 'sortOrder'>;

                // Auto-suffix duplicate names
                let name = sanitizedConfig.name;
                const existingNames = new Set(
                    this._requireStore().connections.map(c => c.name.toLowerCase())
                );
                let suffix = 2;
                while (existingNames.has(name.toLowerCase())) {
                    name = `${sanitizedConfig.name} (${suffix++})`;
                }
                const connConfig = {
                    ...sanitizedConfig,
                    name,
                    folderId: targetFolderId ?? sanitizedConfig.folderId,
                };
                const password = credentials?.passwords?.get(importKey) ?? credentials?.passwords?.get(sanitizedConfig.name);
                const passphrase = credentials?.passphrases?.get(importKey) ?? credentials?.passphrases?.get(sanitizedConfig.name);
                const proxyPassword = credentials?.proxyPasswords?.get(importKey) ?? credentials?.proxyPasswords?.get(sanitizedConfig.name);
                const jumpPassword = credentials?.jumpPasswords?.get(importKey) ?? credentials?.jumpPasswords?.get(sanitizedConfig.name);
                const jumpPassphrase = credentials?.jumpPassphrases?.get(importKey) ?? credentials?.jumpPassphrases?.get(sanitizedConfig.name);
                await this._addConnectionNoSave(connConfig, password, passphrase, proxyPassword, jumpPassword, jumpPassphrase);
                imported++;
            } catch (err) {
                errors.push(
                    vscode.l10n.t('Failed to import "{0}": {1}', config.name, String(err instanceof Error ? err.message : err))
                );
            }
        }
        if (imported > 0) {
            // Persist once for the whole batch instead of once per connection.
            await this._saveCore();
            this._onDidChange.fire();
        }
        return { imported, errors };
    }

    // ─── Private Helpers ───────────────────────────────────────

    async restoreFromBackup(store: ConnectionStore): Promise<void> {
        this._assertWritable();
        return this._withLock(async () => {
            this._storeVersion++;
            const previousStore = this._store;
            this._store = store;
            this._droppedOnLock = false;

            // The backup is authoritative, but sync merges by timestamp: restored items keep
            // their old updatedAt and would lose against newer tombstones or remote copies.
            // Refresh the timestamps, drop tombstones of restored ids and tombstone the
            // items that exist now but are absent from the backup.
            const now = Date.now();
            for (const c of store.connections) { c.updatedAt = now; }
            for (const f of store.folders) { f.updatedAt = now; }
            const restoredIds = new Set<string>([
                ...store.connections.map(c => c.id),
                ...store.folders.map(f => f.id),
            ]);
            const tombstones = (store.tombstones ?? []).filter(t => !restoredIds.has(t.id));
            for (const id of [
                ...(previousStore?.connections.map(c => c.id) ?? []),
                ...(previousStore?.folders.map(f => f.id) ?? []),
            ]) {
                if (!restoredIds.has(id) && !tombstones.some(t => t.id === id)) {
                    tombstones.push({ id, deletedAt: now });
                }
            }
            store.tombstones = tombstones.length > 0 ? tombstones : undefined;

            this._loaded = true;
            this._pendingLocalStore = null; // backup is now authoritative; discard any cached shadow
            await this._restoreSecretsFromStore(true); // force overwrite — backup is authoritative
            await this._saveCore(false); // do not merge the persisted store back in
            this._onDidChange.fire();
        });
    }

    /**
     * Forgotten master password: delete the encrypted store and the encryption
     * metadata (EncryptionService.resetForgottenMasterPassword), then forget every
     * connection and folder. That includes the decrypted copy kept in memory for
     * the merge after a re-unlock: load() would otherwise pick it up as the local
     * source and write it back, now without encryption. Finally the connections'
     * saved secrets are deleted where VS Code can list them.
     *
     * @returns false if nothing was reset (no master password, or the store is unlocked).
     */
    async resetForgottenMasterPassword(): Promise<boolean> {
        const reset = await this._withLock(async () => {
            if (!(await this._encryption.resetForgottenMasterPassword())) {
                return false;
            }
            this._storeVersion++;
            this._store = { version: CONNECTION_STORE_VERSION, folders: [], connections: [] };
            this._pendingLocalStore = null;
            this._droppedOnLock = false;
            this._loaded = true;
            return true;
        });
        if (!reset) {
            return false;
        }
        await this._deleteAllConnectionSecrets();
        this._onDidChange.fire();
        return true;
    }

    /**
     * Delete the saved secrets of all connections. Their ids are only known from the
     * store, so this lists the secret keys; VS Code versions without
     * SecretStorage.keys() keep the orphaned entries (they are never read again).
     */
    private async _deleteAllConnectionSecrets(): Promise<void> {
        if (typeof this._secrets.keys !== 'function') {
            return;
        }
        let keys: string[];
        try {
            keys = await this._secrets.keys();
        } catch {
            return;
        }
        for (const key of keys) {
            if (key.startsWith(CONNECTION_SECRET_KEY_PREFIX)) {
                try {
                    await this._secrets.delete(key);
                } catch {
                    // Best effort: a leftover secret is unreachable without its connection.
                }
            }
        }
    }

    private _requireStore(): ConnectionStore {
        if (!this._loaded || !this._store) {
            // Localized + actionable: this almost always means a caller ran
            // before activate() finished loading the store. Surface that in
            // the message instead of a bare technical string.
            throw new Error(vscode.l10n.t('Connection store is not loaded yet \u2014 wait for the extension to finish activating.'));
        }
        return this._store;
    }

    dispose(): void {
        this._lockSubscription.dispose();
        this._onDidChange.dispose();
        this._onDidUpdateConnection.dispose();
    }
}
