import * as vscode from 'vscode';
import * as crypto from 'crypto';
import { ConnectionConfig } from '../types/connection';
import { buildRemoteUri } from './uriParser';

/** Directory inside globalStorageUri where .code-workspace files are stored. */
const WORKSPACES_DIR = 'workspaces';

/** Returns the URI of the workspaces directory, creating it if it doesn't exist. */
async function getWorkspacesDir(globalStorageUri: vscode.Uri): Promise<vscode.Uri> {
    const dir = vscode.Uri.joinPath(globalStorageUri, WORKSPACES_DIR);
    try {
        await vscode.workspace.fs.createDirectory(dir);
    } catch {
        // already exists — ignore
    }
    return dir;
}

/** Sanitize a string fragment so it is safe to use in a filename. */
function sanitizeSegment(value: string): string {
    return value
        .replace(/[/\\:*?"<>|]/g, '-')
        .replace(/-{2,}/g, '-')
        .replace(/^-+|-+$/g, '')
        .trim();
}

/** Display name used for a connection's workspace folder. */
export function workspaceFolderName(conn: ConnectionConfig): string {
    return `${conn.name} (${conn.host})`;
}

/** Build the workspace filename (without extension) for a given host + remotePath. */
export function buildWorkspaceFilename(host: string, remotePath: string): string {
    // Trim leading/trailing slashes; if nothing remains, use host name only
    const trimmedPath = remotePath.replace(/^\/+|\/+$/g, '');
    if (!trimmedPath) {
        return sanitizeSegment(host);
    }
    return `${sanitizeSegment(host)} (${sanitizeSegment(trimmedPath)})`;
}

type WorkspaceJson = Record<string, unknown>;

/** Connection id of a remote-bridge:// workspace folder entry, if it is one. */
function remoteIdOfFolderEntry(folder: unknown): string | undefined {
    if (!folder || typeof folder !== 'object') { return undefined; }
    const uri = (folder as { uri?: unknown }).uri;
    if (typeof uri !== 'string' || !uri.startsWith('remote-bridge://')) { return undefined; }
    try {
        return vscode.Uri.parse(uri).authority;
    } catch {
        return undefined;
    }
}

/** Read and shape-check a .code-workspace file; undefined if missing or corrupted. */
async function readWorkspaceJson(fileUri: vscode.Uri): Promise<WorkspaceJson | undefined> {
    try {
        const bytes = await vscode.workspace.fs.readFile(fileUri);
        const parsed: unknown = JSON.parse(Buffer.from(bytes).toString('utf8'));
        // Defensive shape check: corrupted or hand-edited workspace files
        // must not throw when `.folders` is used.
        if (typeof parsed !== 'object' || parsed === null || Array.isArray(parsed)) { return undefined; }
        const folders = (parsed as { folders?: unknown }).folders;
        if (!Array.isArray(folders)) { return undefined; }
        return parsed as WorkspaceJson;
    } catch {
        return undefined;
    }
}

/** All .code-workspace files in our storage that contain a folder of the given connection. */
async function findWorkspaceFiles(
    globalStorageUri: vscode.Uri,
    connectionId: string
): Promise<vscode.Uri[]> {
    const dir = vscode.Uri.joinPath(globalStorageUri, WORKSPACES_DIR);
    let entries: [string, vscode.FileType][];
    try {
        entries = await vscode.workspace.fs.readDirectory(dir);
    } catch {
        return [];
    }

    const found: vscode.Uri[] = [];
    for (const [name, type] of entries) {
        if (type !== vscode.FileType.File || !name.endsWith('.code-workspace')) {
            continue;
        }
        const fileUri = vscode.Uri.joinPath(dir, name);
        const parsed = await readWorkspaceJson(fileUri);
        if (parsed && (parsed.folders as unknown[]).some((f) => remoteIdOfFolderEntry(f) === connectionId)) {
            found.push(fileUri);
        }
    }
    return found;
}

/**
 * Find an existing .code-workspace file that already contains a workspace folder
 * with the given connection ID (remote-bridge://<connectionId>/...).
 */
export async function findExistingWorkspaceFile(
    globalStorageUri: vscode.Uri,
    connectionId: string
): Promise<vscode.Uri | undefined> {
    return (await findWorkspaceFiles(globalStorageUri, connectionId))[0];
}

/**
 * Create (or update) a .code-workspace file for one or more connections.
 * The file is named after the first connection's host + remotePath. An existing
 * file is reused (keeping its settings, tasks and non-remote folders) when it
 * holds no remote folders or exactly the same connections; if it belongs to
 * other connections, a file name with a hash of the connection ids is used so
 * nothing is overwritten.
 * Returns the URI of the written file.
 */
export async function createWorkspaceFile(
    globalStorageUri: vscode.Uri,
    connections: ConnectionConfig[]
): Promise<vscode.Uri> {
    if (connections.length === 0) {
        throw new Error('At least one connection is required');
    }
    const first = connections[0];
    const dir = await getWorkspacesDir(globalStorageUri);
    const baseName = buildWorkspaceFilename(first.host, first.remotePath);

    const ids = new Set(connections.map(conn => conn.id));
    const isReusable = (existing: WorkspaceJson | undefined): boolean => {
        if (!existing) { return true; }
        const existingIds = new Set(
            (existing.folders as unknown[])
                .map(remoteIdOfFolderEntry)
                .filter((id): id is string => id !== undefined)
        );
        return existingIds.size === 0
            || (existingIds.size === ids.size && Array.from(existingIds).every(id => ids.has(id)));
    };

    let fileUri = vscode.Uri.joinPath(dir, baseName + '.code-workspace');
    let existing = await readWorkspaceJson(fileUri);
    if (!isReusable(existing)) {
        const hash = crypto.createHash('sha1').update(Array.from(ids).sort().join(',')).digest('hex').slice(0, 8);
        fileUri = vscode.Uri.joinPath(dir, `${baseName} [${hash}].code-workspace`);
        existing = await readWorkspaceJson(fileUri);
    }

    const folders: unknown[] = connections.map(conn => ({
        uri: buildRemoteUri(conn.id, conn.remotePath).toString(),
        name: workspaceFolderName(conn),
    }));
    if (existing) {
        for (const folder of existing.folders as unknown[]) {
            if (remoteIdOfFolderEntry(folder) === undefined) {
                folders.push(folder);
            }
        }
    }

    const content = JSON.stringify(
        existing ? { ...existing, folders } : { folders, settings: {} },
        null,
        '\t'
    );
    await vscode.workspace.fs.writeFile(fileUri, Buffer.from(content, 'utf8'));
    return fileUri;
}

/**
 * Remove a connection from the generated .code-workspace file(s) that contain
 * it. A file is deleted only when no folders remain; otherwise it is rewritten
 * without that connection so other connections sharing the file keep working.
 * The workspace file currently open in this window is never touched (VS Code
 * persists folder changes to it itself).
 */
export async function deleteWorkspaceFileForConnection(
    globalStorageUri: vscode.Uri,
    connectionId: string
): Promise<void> {
    const openWorkspace = vscode.workspace.workspaceFile?.toString();
    for (const fileUri of await findWorkspaceFiles(globalStorageUri, connectionId)) {
        if (fileUri.toString() === openWorkspace) {
            continue;
        }
        try {
            const parsed = await readWorkspaceJson(fileUri);
            if (!parsed) { continue; }
            const remaining = (parsed.folders as unknown[])
                .filter((f) => remoteIdOfFolderEntry(f) !== connectionId);
            if (remaining.length === 0) {
                await vscode.workspace.fs.delete(fileUri);
            } else {
                const content = JSON.stringify({ ...parsed, folders: remaining }, null, '\t');
                await vscode.workspace.fs.writeFile(fileUri, Buffer.from(content, 'utf8'));
            }
        } catch {
            // ignore
        }
    }
}

/**
 * Whether the currently open workspace file is one of ours
 * (lives inside globalStorageUri/workspaces/).
 */
export function isOurWorkspaceFile(globalStorageUri: vscode.Uri): boolean {
    const wsFile = vscode.workspace.workspaceFile;
    if (!wsFile) {
        return false;
    }
    const wsDir = vscode.Uri.joinPath(globalStorageUri, WORKSPACES_DIR);
    // Compare scheme + authority + path prefix
    return wsFile.toString().startsWith(wsDir.toString());
}

/**
 * Open a .code-workspace file in this window (causes window reload).
 */
export async function openWorkspaceFile(workspaceFileUri: vscode.Uri): Promise<void> {
    await vscode.commands.executeCommand('vscode.openFolder', workspaceFileUri, {
        forceNewWindow: false,
    });
}
