import { ConnectionConfig } from '../types/connection';
import { joinRemotePath, normalizeRemotePath } from './uriParser';

/**
 * What an "open" link asks for:
 * `<scheme>://DavidLouda.remote-bridge/open?connection=<name or ID>&path=<remote path>`
 */
export interface OpenLinkRequest {
    /** Connection name (case-insensitive) or ID. */
    connection: string;
    /** Remote path to open; relative paths start at the connection's remote root. */
    path?: string;
}

export type OpenLinkParseResult =
    | { ok: true; request: OpenLinkRequest }
    | { ok: false; reason: 'unsupported' | 'missingConnection' };

/**
 * Parse the path and query of a link handed to the extension's URI handler.
 *
 * VS Code has already percent-decoded the query once, so the values are taken
 * as they are: decoding them again would turn `+` into a space and break paths
 * that contain `%`. The price is that `&` cannot appear in a name or path.
 */
export function parseOpenLink(path: string, query: string): OpenLinkParseResult {
    if (path.replace(/\/+$/, '').toLowerCase() !== '/open') {
        return { ok: false, reason: 'unsupported' };
    }

    const params = new Map<string, string>();
    for (const pair of query.split('&')) {
        if (!pair) { continue; }
        const eq = pair.indexOf('=');
        const key = (eq === -1 ? pair : pair.slice(0, eq)).trim().toLowerCase();
        const value = eq === -1 ? '' : pair.slice(eq + 1);
        if (!params.has(key)) {
            params.set(key, value);
        }
    }

    const connection = (params.get('connection') ?? '').trim();
    if (!connection) {
        return { ok: false, reason: 'missingConnection' };
    }
    const requestedPath = (params.get('path') ?? '').trim();
    return { ok: true, request: { connection, path: requestedPath || undefined } };
}

/** The saved connection a link names: an exact ID first, then a case-insensitive name. */
export function findConnectionForLink(
    connections: readonly ConnectionConfig[],
    value: string
): ConnectionConfig | undefined {
    const byId = connections.find(c => c.id === value);
    if (byId) {
        return byId;
    }
    const lower = value.trim().toLowerCase();
    return connections.find(c => c.name.trim().toLowerCase() === lower);
}

/** Absolute remote path for a link's `path`, or undefined when the link has none. */
export function resolveLinkPath(connectionRemotePath: string, requested: string | undefined): string | undefined {
    if (!requested) {
        return undefined;
    }
    return requested.startsWith('/')
        ? normalizeRemotePath(requested)
        : normalizeRemotePath(joinRemotePath(connectionRemotePath || '/', requested));
}
