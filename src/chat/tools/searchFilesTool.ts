import * as vscode from 'vscode';
import { ConnectionManager } from '../../services/connectionManager';
import { ConnectionPool } from '../../services/connectionPool';
import { BaseTool } from './baseTool';
import * as shell from '../../utils/shellCommands';
import { RemoteAdapter } from '../../adapters/adapter';

interface SearchFilesInput {
    connectionName?: string;
    path: string;
    pattern?: string;
    namePattern?: string;
    contextLines?: number;
    maxResults?: number;
    caseSensitive?: boolean;
    type?: 'file' | 'directory' | 'any';
    excludePattern?: string;
}

/**
 * LM Tool: Unified search — content grep or file-name find on a remote server.
 * Mode is auto-detected: `pattern` → grep mode; `namePattern` only → find mode.
 * SSH uses server-side commands; FTP falls back to client-side recursive scan.
 */
export class SearchFilesTool extends BaseTool implements vscode.LanguageModelTool<SearchFilesInput> {
    constructor(
        _connectionManager: ConnectionManager,
        _pool: ConnectionPool
    ) {
        super(_connectionManager, _pool);
    }

    async prepareInvocation(
        options: vscode.LanguageModelToolInvocationPrepareOptions<SearchFilesInput>,
        _token: vscode.CancellationToken
    ) {
        const connName = this._resolveConnectionName(options.input.connectionName);
        const { pattern, namePattern, path } = options.input;
        if (pattern) {
            return {
                invocationMessage: vscode.l10n.t(
                    'Searching for "{0}" in {1} on {2}...',
                    pattern,
                    path,
                    connName
                ),
            };
        }
        return {
            invocationMessage: vscode.l10n.t(
                'Finding files matching {0} in {1} on {2}...',
                namePattern ?? '*',
                path,
                connName
            ),
        };
    }

    async invoke(
        options: vscode.LanguageModelToolInvocationOptions<SearchFilesInput>,
        token: vscode.CancellationToken
    ): Promise<vscode.LanguageModelToolResult> {
        if (token.isCancellationRequested) { throw new vscode.CancellationError(); }

        const { connectionName, path: originalPath, pattern, namePattern, contextLines, maxResults, caseSensitive, type, excludePattern } = options.input;

        if (!pattern && !namePattern) {
            return new vscode.LanguageModelToolResult([
                new vscode.LanguageModelTextPart(
                    'Provide either `pattern` (content search) or `namePattern` (file name search).'
                ),
            ]);
        }

        const config = this._resolveConnection(connectionName);
        const lexicalPath = this._ensureWithinWorkspace(originalPath, config);
        const adapter = await this._pool.getAdapter(config);
        // Reject symlinks that point outside the workspace root
        const remotePath = await this._resolveSymlinks(lexicalPath, config, adapter);

        // ── Content search mode ──────────────────────────────────────────────
        if (pattern) {
            const limit = maxResults ?? 100;
            const ctx = contextLines ?? 0;
            const isCaseSensitive = caseSensitive ?? false;

            if (adapter.supportsExec && adapter.exec) {
                const os = config.os ?? 'linux';
                const grepCommand = shell.grepSearch(pattern, remotePath, namePattern, os, ctx, isCaseSensitive, limit, excludePattern);
                const result = await this._execBounded(adapter, grepCommand, { token });
                if (result.timedOut) { throw new Error(vscode.l10n.t('{0} timed out after {1} ms', `grep ${remotePath}`, String(SearchFilesTool.DEFAULT_EXEC_TIMEOUT_MS))); }

                if (result.exitCode === 1) {
                    return new vscode.LanguageModelToolResult([
                        new vscode.LanguageModelTextPart(
                            vscode.l10n.t('No matches found for "{0}" in {1}', pattern, remotePath)
                        ),
                    ]);
                }
                if (result.exitCode !== 0 && result.stderr) {
                    return new vscode.LanguageModelToolResult([
                        new vscode.LanguageModelTextPart(
                            vscode.l10n.t('Search error: {0}', result.stderr)
                        ),
                    ]);
                }
                const cleaned = shell.filterGrepBinaryNotices(result.stdout);
                // On Linux/macOS the output is piped into `head`, so the exit
                // code is head's: an invalid pattern only shows up on stderr.
                const realErrors = result.stderr
                    .split('\n')
                    .filter((line) => line.trim() && !/Permission denied|No such file or directory/i.test(line));
                if (!cleaned.trim() && realErrors.length > 0) {
                    return new vscode.LanguageModelToolResult([
                        new vscode.LanguageModelTextPart(
                            vscode.l10n.t('Search error: {0}', realErrors.join('\n'))
                        ),
                    ]);
                }
                return new vscode.LanguageModelToolResult([
                    new vscode.LanguageModelTextPart(cleaned ? shell.capToolOutput(cleaned) : vscode.l10n.t('No matches found')),
                ]);
            }

            // FTP fallback: recursive readDirectory + local regex match
            const results: string[] = [];
            // ReDoS guard: long or pathological patterns (nested quantifiers such as
            // (a+)+x) are downgraded to a literal substring search, and over-long
            // lines are only tested up to a cap — RegExp.test cannot be interrupted.
            const regex = shell.buildSafeRegex(pattern, isCaseSensitive ? '' : 'i');
            if (!regex) {
                return new vscode.LanguageModelToolResult([
                    new vscode.LanguageModelTextPart(
                        vscode.l10n.t('Invalid regex pattern: "{0}"', pattern)
                    ),
                ]);
            }
            let matchCount = 0;
            const maxMatches = Math.min(limit, 200);
            const globRegex = namePattern ? this._globToRegex(namePattern) : null;
            const excludeRegex = excludePattern ? this._globToRegex(excludePattern) : null;

            // Defensive caps for the FTP recursion — protect against pathological
            // (or symlink-cyclic) trees on misbehaving servers.
            const FTP_MAX_DEPTH = 16;
            const FTP_MAX_DIRS = 5000;
            let dirsScanned = 0;
            let truncated: 'depth' | 'dirs' | null = null;

            const searchDir = async (dirPath: string, depth: number): Promise<void> => {
                if (matchCount >= maxMatches || token.isCancellationRequested) { return; }
                if (depth > FTP_MAX_DEPTH) {
                    truncated = truncated ?? 'depth';
                    return;
                }
                if (dirsScanned >= FTP_MAX_DIRS) {
                    truncated = truncated ?? 'dirs';
                    return;
                }
                dirsScanned++;
                let entries;
                try { entries = await adapter.readDirectory(dirPath); } catch { return; }

                for (const entry of entries) {
                    if (matchCount >= maxMatches || token.isCancellationRequested) { break; }
                    const fullPath = dirPath === '/' ? `/${entry.name}` : `${dirPath}/${entry.name}`;
                    if (excludeRegex && this._isExcluded(excludeRegex, excludePattern!, entry.name, fullPath)) { continue; }
                    // Skip symlinks — prevents traversal cycles when servers report
                    // them via readdir.
                    const isSymlink = (entry.type & vscode.FileType.SymbolicLink) !== 0;
                    if (isSymlink) { continue; }
                    if (entry.type === vscode.FileType.Directory) { await searchDir(fullPath, depth + 1); continue; }
                    if (entry.type !== vscode.FileType.File) { continue; }
                    if (globRegex && !globRegex.test(entry.name)) { continue; }
                    if (entry.size > 1024 * 1024) { continue; } // skip >1 MB

                    try {
                        const content = await adapter.readFile(fullPath);
                        // Like `grep -I`: skip binary files (null byte in the first 8 KB)
                        if (content.subarray(0, 8192).indexOf(0) !== -1) { continue; }
                        const text = new TextDecoder().decode(content);
                        const lines = text.split('\n');
                        for (let i = 0; i < lines.length && matchCount < maxMatches; i++) {
                            const lineText = lines[i];
                            if (regex.test(lineText.length > shell.MAX_REGEX_LINE_CHARS ? lineText.slice(0, shell.MAX_REGEX_LINE_CHARS) : lineText)) {
                                if (ctx > 0) {
                                    const ctxStart = Math.max(0, i - ctx);
                                    const ctxEnd = Math.min(lines.length - 1, i + ctx);
                                    for (let j = ctxStart; j <= ctxEnd; j++) {
                                        results.push(`${fullPath}:${j + 1}:${lines[j].trimEnd()}`);
                                    }
                                    results.push('--');
                                } else {
                                    results.push(`${fullPath}:${i + 1}:${lines[i].trim()}`);
                                }
                                matchCount++;
                            }
                        }
                    } catch { /* skip unreadable files */ }
                }
            };

            await searchDir(remotePath, 0);

            // Surface truncation so the model can suggest narrowing the search
            // instead of trusting an incomplete result set (also when nothing matched).
            const parts: string[] = [];
            if (results.length === 0) {
                parts.push(vscode.l10n.t('No matches found for "{0}" in {1}', pattern, remotePath));
            } else {
                parts.push(shell.capToolOutput(results.join('\n')));
            }
            if (truncated === 'depth') {
                parts.push(vscode.l10n.t('⚠️ Search truncated: maximum directory depth ({0}) reached. Narrow the path or refine the pattern.', String(FTP_MAX_DEPTH)));
            } else if (truncated === 'dirs') {
                parts.push(vscode.l10n.t('⚠️ Search truncated: maximum directory count ({0}) reached. Narrow the path or refine the pattern.', String(FTP_MAX_DIRS)));
            }
            return new vscode.LanguageModelToolResult([
                new vscode.LanguageModelTextPart(parts.join('\n\n')),
            ]);
        }

        // ── File name search mode ────────────────────────────────────────────
        const limit = maxResults ?? 50;
        const typeFilter = type === 'file' || type === 'directory' ? type : undefined;

        if (adapter.supportsExec && adapter.exec) {
            const os = config.os ?? 'linux';
            const cmd = shell.findCmd(remotePath, namePattern!, limit, os, typeFilter, excludePattern);
            const result = await this._execBounded(adapter, cmd, { token });
            if (result.timedOut) { throw new Error(vscode.l10n.t('{0} timed out after {1} ms', `find ${remotePath}`, String(SearchFilesTool.DEFAULT_EXEC_TIMEOUT_MS))); }

            if (result.exitCode !== 0 && !result.stdout.trim()) {
                return new vscode.LanguageModelToolResult([
                    new vscode.LanguageModelTextPart(
                        vscode.l10n.t('Find command failed: {0}', result.stderr || 'Unknown error')
                    ),
                ]);
            }

            const output = result.stdout.trim();
            if (!output) {
                return new vscode.LanguageModelToolResult([
                    new vscode.LanguageModelTextPart(
                        vscode.l10n.t('No files found matching {0} in {1}', namePattern!, remotePath)
                    ),
                ]);
            }
            const lines = output.split('\n').filter(l => l.length > 0);
            return new vscode.LanguageModelToolResult([
                new vscode.LanguageModelTextPart(
                    shell.capToolOutput(`[${lines.length} result(s) for "${namePattern}" in ${remotePath}]\n${output}`)
                ),
            ]);
        }

        // FTP fallback: recursive readDirectory with glob matching
        const matches: string[] = [];
        const excludeRegex = excludePattern ? this._globToRegex(excludePattern) : null;
        // Hard caps consistent with the FTP grep fallback above.
        await this._findRecursive(adapter, remotePath, namePattern!, matches, limit, 0, 16, typeFilter, excludeRegex, excludePattern);

        if (matches.length === 0) {
            return new vscode.LanguageModelToolResult([
                new vscode.LanguageModelTextPart(
                    vscode.l10n.t('No files found matching {0} in {1}', namePattern!, remotePath)
                ),
            ]);
        }
        const output = matches.join('\n');
        return new vscode.LanguageModelToolResult([
            new vscode.LanguageModelTextPart(
                shell.capToolOutput(`[${matches.length} result(s) for "${namePattern}" in ${remotePath}]\n${output}`)
            ),
        ]);
    }

    private async _findRecursive(
        adapter: RemoteAdapter,
        dir: string,
        pattern: string,
        matches: string[],
        limit: number,
        depth: number,
        maxDepth: number,
        typeFilter?: 'file' | 'directory',
        excludeRegex?: RegExp | null,
        excludePattern?: string,
        state: { dirsScanned: number; maxDirs: number } = { dirsScanned: 0, maxDirs: 5000 }
    ): Promise<void> {
        if (depth > maxDepth || matches.length >= limit) { return; }
        if (state.dirsScanned >= state.maxDirs) { return; }
        state.dirsScanned++;
        let entries;
        try { entries = await adapter.readDirectory(dir); } catch { return; }

        const regex = this._globToRegex(pattern);

        for (const entry of entries) {
            if (matches.length >= limit) { break; }
            const fullPath = dir === '/' ? `/${entry.name}` : `${dir}/${entry.name}`;
            if (excludeRegex && excludePattern && this._isExcluded(excludeRegex, excludePattern, entry.name, fullPath)) { continue; }
            // Skip symlinks to avoid traversal cycles on broken servers.
            if ((entry.type & vscode.FileType.SymbolicLink) !== 0) { continue; }

            if (regex.test(entry.name)) {
                const isFile = entry.type === vscode.FileType.File;
                const isDir = entry.type === vscode.FileType.Directory;
                if (!typeFilter || (typeFilter === 'file' && isFile) || (typeFilter === 'directory' && isDir)) {
                    matches.push(fullPath);
                }
            }
            if (entry.type === vscode.FileType.Directory) {
                await this._findRecursive(adapter, fullPath, pattern, matches, limit, depth + 1, maxDepth, typeFilter, excludeRegex, excludePattern, state);
            }
        }
    }

    /**
     * Same semantics as the SSH `find`: a pattern without '/' matches the entry
     * name (so 'node_modules' or '2026' work); a pattern with '/' matches the path.
     */
    private _isExcluded(regex: RegExp, pattern: string, name: string, fullPath: string): boolean {
        return pattern.includes('/') ? regex.test(fullPath) : regex.test(name);
    }

    private _globToRegex(glob: string): RegExp {
        let regex = '^';
        for (let i = 0; i < glob.length; i++) {
            const c = glob[i];
            switch (c) {
                case '*': regex += '[^/]*'; break;
                case '?': regex += '.'; break;
                case '[': {
                    const closeIdx = glob.indexOf(']', i + 1);
                    if (closeIdx >= 0) {
                        let cls = glob.substring(i, closeIdx + 1);
                        if (cls.startsWith('[!')) { cls = '[^' + cls.substring(2); }
                        regex += cls;
                        i = closeIdx;
                    } else {
                        regex += '\\[';
                    }
                    break;
                }
                case '.': case '(': case ')': case '+': case '|':
                case '^': case '$': case '{': case '}': case '\\':
                    regex += `\\${c}`; break;
                default: regex += c;
            }
        }
        regex += '$';
        return new RegExp(regex, 'i');
    }
}
