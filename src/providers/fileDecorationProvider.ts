import * as vscode from 'vscode';
import { CacheService } from '../services/cacheService';
import { ConnectionPool } from '../services/connectionPool';
import { parseRemoteUri } from '../utils/uriParser';

export function modeToRwx(mode: number): string {
    const bits = 'rwxrwxrwx';
    let result = '';
    for (let i = 8; i >= 0; i--) {
        result += (mode & (1 << i)) ? bits[8 - i] : '-';
    }
    return result;
}

const MODE_TTL_MS = 30_000;
const MAX_MODE_ENTRIES = 5000;

export class RemoteBridgeFileDecorationProvider implements vscode.FileDecorationProvider {
    // Fetched modes live in a private cache; synthesizing entries in the shared
    // stat cache would hand fabricated stats (wrong type, size 0) to the file system provider.
    // `mode: undefined` remembers a lookup that found nothing, so it is not repeated
    // for every render (on FTP each lookup lists the whole parent directory).
    private readonly _modes = new Map<string, { mode: number | undefined; expiresAt: number }>();

    private readonly _onDidChangeFileDecorations = new vscode.EventEmitter<vscode.Uri | vscode.Uri[] | undefined>();
    readonly onDidChangeFileDecorations = this._onDidChangeFileDecorations.event;

    constructor(
        private readonly _pool: ConnectionPool,
        private readonly _cache: CacheService
    ) {}

    async provideFileDecoration(uri: vscode.Uri, token: vscode.CancellationToken): Promise<vscode.FileDecoration | undefined> {
        if (uri.scheme !== 'remote-bridge') {
            return undefined;
        }

        try {
            const { connectionId, remotePath } = parseRemoteUri(uri);
            const cacheKey = this._cache.makeKey(connectionId, remotePath);
            const cached = this._cache.getStat(cacheKey);

            let mode: number | undefined;
            const fetched = this._modes.get(cacheKey);
            if (cached && cached.mode !== undefined) {
                mode = cached.mode;
            } else if (fetched && fetched.expiresAt > Date.now()) {
                mode = fetched.mode;
            } else if (!cached) {
                // A cached stat without a mode means the listing did not report one
                // (e.g. FTP servers without Unix permissions): do not ask again.
                // If it is not in cache, we could fetch it if the adapter is connected.
                // We do it asynchronously and trigger a decoration change event once resolved.
                const adapter = this._pool.getConnectedAdapter(connectionId, { touch: false });
                if (adapter && adapter.getUnixMode) {
                    // Start async fetch without blocking the main UI thread.
                    // This avoids freezing the explorer tree.
                    // Once retrieved, we trigger a change event so VS Code calls provideFileDecoration again.
                    void adapter.getUnixMode(remotePath).then((fetchedMode) => {
                        if (this._modes.size >= MAX_MODE_ENTRIES) {
                            this._modes.clear();
                        }
                        this._modes.set(cacheKey, { mode: fetchedMode, expiresAt: Date.now() + MODE_TTL_MS });
                        if (token.isCancellationRequested || fetchedMode === undefined) {
                            return;
                        }
                        this._onDidChangeFileDecorations.fire(uri);
                    }).catch(() => {
                        // Fail silently, but do not retry on every render.
                        this._modes.set(cacheKey, { mode: undefined, expiresAt: Date.now() + MODE_TTL_MS });
                    });
                }
            }

            if (mode === undefined) {
                return undefined;
            }

            const octal = (mode & 0o7777).toString(8).padStart(3, '0');
            const rwx = modeToRwx(mode);
            return {
                tooltip: `${octal} (${rwx})`,
            };
        } catch {
            return undefined;
        }
    }
}
