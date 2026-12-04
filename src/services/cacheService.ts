import { RemoteFileStat } from '../types/connection';
import { getParentPath, normalizeRemotePath } from '../utils/uriParser';

interface CacheEntry<T> {
    value: T;
    expiresAt: number;
    size: number;
}

/**
 * LRU cache with TTL for remote file metadata and content.
 */
export class CacheService {
    private readonly _statCache = new Map<string, CacheEntry<RemoteFileStat>>();
    private readonly _contentCache = new Map<string, CacheEntry<Uint8Array>>();
    private readonly _dirCache = new Map<string, CacheEntry<[string, number][]>>();
    private readonly _notFoundCache = new Map<string, CacheEntry<true>>();

    private _maxContentSizeBytes: number;
    private _currentContentSize = 0;
    private _statTtlMs: number;
    private _contentTtlMs: number;
    private _debugEnabled = false;

    // Upper bounds for the metadata caches (expired entries are otherwise only
    // dropped lazily when the same key is read again).
    private static readonly MAX_STAT_ENTRIES = 20000;
    private static readonly MAX_DIR_ENTRIES = 2000;
    private static readonly MAX_NOTFOUND_ENTRIES = 5000;

    constructor(
        statTtlSeconds = 30,
        contentTtlSeconds = 10,
        maxContentSizeMB = 10
    ) {
        this._statTtlMs = statTtlSeconds * 1000;
        this._contentTtlMs = contentTtlSeconds * 1000;
        this._maxContentSizeBytes = maxContentSizeMB * 1024 * 1024;
    }

    // ─── Configuration Update ───────────────────────────────────────

    updateConfig(statTtlSeconds: number, contentTtlSeconds: number, maxContentSizeMB: number): void {
        this._statTtlMs = statTtlSeconds * 1000;
        this._contentTtlMs = contentTtlSeconds * 1000;
        this._maxContentSizeBytes = maxContentSizeMB * 1024 * 1024;
    }

    setDebug(enabled: boolean): void {
        this._debugEnabled = enabled;
    }

    // ─── Stat Cache ─────────────────────────────────────────────────

    getStat(key: string): RemoteFileStat | undefined {
        return this._get(this._statCache, key);
    }

    setStat(key: string, stat: RemoteFileStat): void {
        this._notFoundCache.delete(key);
        this._statCache.set(key, {
            value: stat,
            expiresAt: Date.now() + this._statTtlMs,
            size: 0,
        });
        this._prune(this._statCache, CacheService.MAX_STAT_ENTRIES);
    }

    getNotFound(key: string): boolean {
        return this._get(this._notFoundCache, key) === true;
    }

    setNotFound(key: string): void {
        this._statCache.delete(key);
        this._evictContent(key);
        this._dirCache.delete(key);
        this._notFoundCache.set(key, {
            value: true,
            expiresAt: Date.now() + this._statTtlMs,
            size: 0,
        });
        this._prune(this._notFoundCache, CacheService.MAX_NOTFOUND_ENTRIES);
    }

    // ─── Content Cache ──────────────────────────────────────────────

    getContent(key: string): Uint8Array | undefined {
        return this._get(this._contentCache, key);
    }

    setContent(key: string, content: Uint8Array): void {
        // Replacing an entry must release its size first, otherwise the running
        // total drifts upwards.
        this._evictContent(key);

        // Don't cache if single entry exceeds max size. Checked before the
        // eviction loop so an oversized file does not flush the whole cache.
        if (content.byteLength > this._maxContentSizeBytes) {
            if (this._debugEnabled) {
                console.warn(`[RemoteBridge] Cache: file content (${content.byteLength} B) exceeds max cache size (${this._maxContentSizeBytes} B) — skipping cache`);
            }
            return;
        }

        // Evict oldest entries if we exceed max size.
        // NOTE: We rely on Map insertion order, which is a proxy for
        // `expiresAt` because every content entry uses the same TTL
        // (`_contentTtlMs`). If per-entry TTLs are ever added, switch this
        // to scan for the entry with the smallest `expiresAt` instead.
        while (
            this._currentContentSize + content.byteLength > this._maxContentSizeBytes &&
            this._contentCache.size > 0
        ) {
            const oldestKey = this._contentCache.keys().next().value;
            if (oldestKey !== undefined) {
                this._evictContent(oldestKey);
            }
        }

        this._contentCache.set(key, {
            value: content,
            expiresAt: Date.now() + this._contentTtlMs,
            size: content.byteLength,
        });
        this._notFoundCache.delete(key);
        this._currentContentSize += content.byteLength;
    }

    // ─── Directory Cache ────────────────────────────────────────────

    getDirectory(key: string): [string, number][] | undefined {
        return this._get(this._dirCache, key);
    }

    setDirectory(key: string, entries: [string, number][]): void {
        this._notFoundCache.delete(key);
        this._dirCache.set(key, {
            value: entries,
            expiresAt: Date.now() + this._statTtlMs,
            size: 0,
        });
        this._prune(this._dirCache, CacheService.MAX_DIR_ENTRIES);
    }

    // ─── Invalidation ───────────────────────────────────────────────

    /**
     * Invalidate all cache entries for a specific path (and parent directory).
     */
    invalidatePath(connectionId: string, remotePath: string): void {
        const normalizedPath = normalizeRemotePath(remotePath);
        const key = this._makeKey(connectionId, normalizedPath);
        this._statCache.delete(key);
        this._evictContent(key);
        this._dirCache.delete(key);
        this._notFoundCache.delete(key);

        // Also invalidate parent directory listing
        const parentPath = getParentPath(normalizedPath);
        const parentKey = this._makeKey(connectionId, parentPath);
        this._dirCache.delete(parentKey);

        this._invalidateAncestors(connectionId, normalizedPath);
    }

    /**
     * Invalidate a path and everything below it (used for delete and rename of
     * directories, where descendants cached under the old/new path are stale).
     */
    invalidateSubtree(connectionId: string, remotePath: string): void {
        this.invalidatePath(connectionId, remotePath);

        const normalizedPath = normalizeRemotePath(remotePath);
        const base = this._makeKey(connectionId, normalizedPath);
        const prefix = normalizedPath === '/' ? base : `${base}/`;
        for (const key of Array.from(this._statCache.keys())) {
            if (key.startsWith(prefix)) {
                this._statCache.delete(key);
            }
        }
        for (const key of Array.from(this._contentCache.keys())) {
            if (key.startsWith(prefix)) {
                this._evictContent(key);
            }
        }
        for (const key of Array.from(this._dirCache.keys())) {
            if (key.startsWith(prefix)) {
                this._dirCache.delete(key);
            }
        }
        for (const key of Array.from(this._notFoundCache.keys())) {
            if (key.startsWith(prefix)) {
                this._notFoundCache.delete(key);
            }
        }
    }

    /**
     * Invalidate all cache entries for a connection.
     */
    invalidateConnection(connectionId: string): void {
        const prefix = `${connectionId}:`;
        for (const key of this._statCache.keys()) {
            if (key.startsWith(prefix)) {
                this._statCache.delete(key);
            }
        }
        for (const key of this._contentCache.keys()) {
            if (key.startsWith(prefix)) {
                this._evictContent(key);
            }
        }
        for (const key of this._dirCache.keys()) {
            if (key.startsWith(prefix)) {
                this._dirCache.delete(key);
            }
        }
        for (const key of this._notFoundCache.keys()) {
            if (key.startsWith(prefix)) {
                this._notFoundCache.delete(key);
            }
        }
    }

    /**
     * Clear all caches.
     */
    clearAll(): void {
        this._statCache.clear();
        this._contentCache.clear();
        this._dirCache.clear();
        this._notFoundCache.clear();
        this._currentContentSize = 0;
    }

    // ─── Key Builder ────────────────────────────────────────────────

    /** Public key builder for external use */
    makeKey(connectionId: string, remotePath: string): string {
        return this._makeKey(connectionId, remotePath);
    }

    // ─── Private Helpers ────────────────────────────────────────────

    private _makeKey(connectionId: string, remotePath: string): string {
        return `${connectionId}:${normalizeRemotePath(remotePath)}`;
    }

    private _get<T>(cache: Map<string, CacheEntry<T>>, key: string): T | undefined {
        const entry = cache.get(key);
        if (!entry) {
            return undefined;
        }
        if (Date.now() > entry.expiresAt) {
            if ((cache as unknown) === this._contentCache) {
                // Keep the content size accounting in sync.
                this._evictContent(key);
            } else {
                cache.delete(key);
            }
            return undefined;
        }
        return entry.value;
    }

    /**
     * When a path was created (possibly together with missing parents), cached
     * not-found markers of its ancestors and cached listings that lack the
     * next path segment are stale.
     */
    private _invalidateAncestors(connectionId: string, normalizedPath: string): void {
        const segments = normalizedPath.split('/').filter(Boolean);
        let currentPath = '/';
        for (let i = 0; i < segments.length; i++) {
            const key = this._makeKey(connectionId, currentPath);
            this._notFoundCache.delete(key);
            const entry = this._dirCache.get(key);
            if (entry && !entry.value.some(([name]) => name === segments[i])) {
                this._dirCache.delete(key);
            }
            currentPath = currentPath === '/' ? `/${segments[i]}` : `${currentPath}/${segments[i]}`;
        }
    }

    /**
     * Bound a metadata cache: once over the limit, drop expired entries and then
     * the oldest ones (Map insertion order) down to ~90% of the limit.
     */
    private _prune<T>(cache: Map<string, CacheEntry<T>>, maxEntries: number): void {
        if (cache.size <= maxEntries) {
            return;
        }
        const now = Date.now();
        for (const [key, entry] of cache) {
            if (now > entry.expiresAt) {
                cache.delete(key);
            }
        }
        const target = Math.floor(maxEntries * 0.9);
        for (const key of cache.keys()) {
            if (cache.size <= target) {
                break;
            }
            cache.delete(key);
        }
    }

    private _evictContent(key: string): void {
        const entry = this._contentCache.get(key);
        if (entry) {
            this._currentContentSize -= entry.size;
            this._contentCache.delete(key);
        }
    }

    dispose(): void {
        this.clearAll();
    }
}
