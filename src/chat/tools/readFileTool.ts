import * as vscode from 'vscode';
import { ConnectionManager } from '../../services/connectionManager';
import { ConnectionPool } from '../../services/connectionPool';
import { CacheService } from '../../services/cacheService';
import { BaseTool } from './baseTool';
import * as shell from '../../utils/shellCommands';

interface ReadFileInput {
    connectionName?: string;
    path: string;
    startLine?: number;
    endLine?: number;
    search?: string;
    contextLines?: number;
    maxResults?: number;
    tail?: number;
}

/**
 * LM Tool: Read a file (or a range of lines) from a remote server.
 */
export class ReadFileTool extends BaseTool implements vscode.LanguageModelTool<ReadFileInput> {
    /** Largest file that is downloaded into memory for a full/FTP read. */
    private static readonly MAX_DOWNLOAD_BYTES = 20 * 1024 * 1024;

    constructor(
        _connectionManager: ConnectionManager,
        _pool: ConnectionPool,
        private readonly _cache: CacheService
    ) {
        super(_connectionManager, _pool);
    }

    async prepareInvocation(
        options: vscode.LanguageModelToolInvocationPrepareOptions<ReadFileInput>,
        _token: vscode.CancellationToken
    ) {
        const connName = this._resolveConnectionName(options.input.connectionName);
        let rangeInfo = '';
        if (options.input.search) {
            rangeInfo = ` (${vscode.l10n.t('searching for "{0}"', options.input.search)})`;
        } else if (options.input.tail) {
            rangeInfo = ` (${vscode.l10n.t('last {0} lines', String(options.input.tail))})`;
        } else if (options.input.startLine || options.input.endLine) {
            rangeInfo = ` (${vscode.l10n.t('lines {0}-{1}', String(options.input.startLine || 1), String(options.input.endLine || '∞'))})`;
        }
        return {
            invocationMessage: vscode.l10n.t('Reading {0} on {1}{2}...', options.input.path, connName, rangeInfo),
        };
    }

    async invoke(
        options: vscode.LanguageModelToolInvocationOptions<ReadFileInput>,
        token: vscode.CancellationToken
    ): Promise<vscode.LanguageModelToolResult> {
        if (token.isCancellationRequested) { throw new vscode.CancellationError(); }

        const { connectionName, path: originalPath, search, contextLines, maxResults } = options.input;
        // Validate every numeric input before it reaches a shell template.
        const startLine = this._validatePositiveInt(options.input.startLine, 'startLine');
        const endLine = this._validatePositiveInt(options.input.endLine, 'endLine');
        const tail = this._validatePositiveInt(options.input.tail, 'tail', 1_000_000);
        if (startLine !== undefined && endLine !== undefined && endLine < startLine) {
            throw new Error(vscode.l10n.t('endLine ({0}) must be >= startLine ({1})', String(endLine), String(startLine)));
        }

        // endLine alone means "from the first line up to endLine"
        const rangeStart = startLine ?? (endLine !== undefined ? 1 : undefined);

        const config = this._resolveConnection(connectionName);
        const lexicalPath = this._ensureWithinWorkspace(originalPath, config);
        const adapter = await this._pool.getAdapter(config);
        // Reject symlinks that point outside the workspace root
        const remotePath = await this._resolveSymlinks(lexicalPath, config, adapter);

        // ── Search mode: grep inside a single file ──
        if (search !== undefined) {
            const ctx = contextLines ?? 3;

            const limit = maxResults ?? 50;

            if (adapter.supportsExec && adapter.exec) {
                const os = config.os ?? 'linux';
                const cmd = shell.grepInFile(search, remotePath, ctx, os, limit);
                const result = await this._execBounded(adapter, cmd, { token });
                if (result.timedOut) { throw new Error(vscode.l10n.t('{0} timed out after {1} ms', `grep ${remotePath}`, String(ReadFileTool.DEFAULT_EXEC_TIMEOUT_MS))); }

                // grep exit 1 = no matches. But the command also exits 1 when the line count
                // fails (missing file, directory, no permission): then stderr is set and the
                // first stdout line is not a number.
                if (result.exitCode === 1) {
                    const firstLine = (result.stdout || '').split('\n')[0]?.trim() ?? '';
                    if (result.stderr?.trim() || !/^\d+$/.test(firstLine)) {
                        throw new Error(result.stderr?.trim() || vscode.l10n.t('Failed to search file'));
                    }
                    const totalLines = parseInt((result.stdout || '').split('\n')[0]?.trim(), 10) || 0;
                    return new vscode.LanguageModelToolResult([
                        new vscode.LanguageModelTextPart(
                            vscode.l10n.t('No matches for "{0}" in {1} ({2} lines)', search, remotePath, String(totalLines))
                        ),
                    ]);
                }
                if (result.exitCode !== 0 && result.exitCode !== 1 && !result.truncated) {
                    throw new Error(result.stderr || vscode.l10n.t('Failed to search file'));
                }

                const outputLines = result.stdout.split('\n');
                const totalLines = parseInt(outputLines[0]?.trim(), 10) || 0;
                const grepOutput = shell.filterGrepBinaryNotices(
                    outputLines.slice(1).join('\n').trimEnd()
                );

                return new vscode.LanguageModelToolResult([
                    new vscode.LanguageModelTextPart(
                        shell.capToolOutput(`[File: ${remotePath} | Total lines: ${totalLines} | Search: "${search}" (±${ctx} context)]\n${grepOutput}`)
                    ),
                ]);
            }

            // FTP fallback: download + client-side search
            const content = await this._getFileContent(config.id, remotePath, adapter);
            const allLines = content.split('\n');
            const totalLines = content.endsWith('\n') ? allLines.length - 1 : allLines.length;
            // Guard against ReDoS: LLM-supplied regex with nested quantifiers can cause
            // catastrophic backtracking, so risky/long patterns become literal matches and
            // over-long lines are only tested up to a cap. Invalid regex => literal too.
            const regex = shell.buildSafeRegex(search, 'i')
                ?? new RegExp(search.replace(/[.*+?^${}()|[\]\\]/g, '\\$&'), 'i');

            const matchIndices: number[] = [];
            for (let i = 0; i < allLines.length; i++) {
                const line = allLines[i];
                if (regex.test(line.length > shell.MAX_REGEX_LINE_CHARS ? line.slice(0, shell.MAX_REGEX_LINE_CHARS) : line)) {
                    matchIndices.push(i);
                }
            }

            if (matchIndices.length === 0) {
                return new vscode.LanguageModelToolResult([
                    new vscode.LanguageModelTextPart(
                        vscode.l10n.t('No matches for "{0}" in {1} ({2} lines)', search, remotePath, String(totalLines))
                    ),
                ]);
            }

            const blocks: string[] = [];
            const shown = new Set<number>();
            for (const idx of matchIndices.slice(0, limit)) {
                const start = Math.max(0, idx - ctx);
                const end = Math.min(allLines.length - 1, idx + ctx);
                const blockLines: string[] = [];
                for (let j = start; j <= end; j++) {
                    if (!shown.has(j)) {
                        shown.add(j);
                        const marker = j === idx ? '*' : ' ';
                        blockLines.push(`${j + 1}:${marker}${allLines[j]}`);
                    }
                }
                if (blockLines.length > 0) {
                    blocks.push(blockLines.join('\n'));
                }
            }

            return new vscode.LanguageModelToolResult([
                new vscode.LanguageModelTextPart(
                        shell.capToolOutput(`[File: ${remotePath} | Total lines: ${totalLines} | Matches: ${matchIndices.length} (showing with ±${ctx} context)]\n---\n${blocks.join('\n---\n')}`)
                    ),
            ]);
        }

        // ── Tail mode: read last N lines ──
        if (tail !== undefined) {
            const tailCount = Math.max(1, tail);

            if (adapter.supportsExec && adapter.exec) {
                const os = config.os ?? 'linux';
                const cmd = shell.tailRead(remotePath, tailCount, os);
                const result = await this._execBounded(adapter, cmd, { token });
                if (result.timedOut) { throw new Error(vscode.l10n.t('{0} timed out after {1} ms', `tail ${remotePath}`, String(ReadFileTool.DEFAULT_EXEC_TIMEOUT_MS))); }

                if (result.exitCode !== 0 && !result.truncated) {
                    throw new Error(result.stderr || vscode.l10n.t('Failed to read file'));
                }

                const outputLines = result.stdout.split('\n');
                const totalLines = parseInt(outputLines[0]?.trim(), 10) || 0;
                const contentLines = outputLines.slice(1);
                if (contentLines.length > 0 && contentLines[contentLines.length - 1] === '') {
                    contentLines.pop();
                }

                const startFrom = Math.max(1, totalLines - contentLines.length + 1);
                const resultText = contentLines
                    .map((line, i) => `${startFrom + i}: ${line}`)
                    .join('\n');

                return new vscode.LanguageModelToolResult([
                    new vscode.LanguageModelTextPart(
                        shell.capToolOutput(`[File: ${remotePath} | Total lines: ${totalLines} | Showing last ${contentLines.length} lines (${startFrom}-${totalLines})]\n${resultText}`)
                    ),
                ]);
            }

            // FTP fallback
            const content = await this._getFileContent(config.id, remotePath, adapter);
            const allLines = content.split('\n');
            const totalLines = content.endsWith('\n') ? allLines.length - 1 : allLines.length;
            const start = Math.max(0, totalLines - tailCount);
            const selectedLines = allLines.slice(start, totalLines);

            const resultText = selectedLines
                .map((line, i) => `${start + i + 1}: ${line}`)
                .join('\n');

            return new vscode.LanguageModelToolResult([
                new vscode.LanguageModelTextPart(
                        shell.capToolOutput(`[File: ${remotePath} | Total lines: ${totalLines} | Showing last ${selectedLines.length} lines (${start + 1}-${totalLines})]\n${resultText}`)
                    ),
            ]);
        }

        // ── SSH optimized: partial read via sed (avoids downloading entire file) ──
        if (rangeStart !== undefined && adapter.supportsExec && adapter.exec) {
            const os = config.os ?? 'linux';
            const endArg = endLine !== undefined ? String(endLine) : '$';
            // Get total line count + requested range in one SSH round-trip
            const cmd = shell.readPartial(remotePath, rangeStart, endArg, os);
            const result = await this._execBounded(adapter, cmd, { token });
            if (result.timedOut) { throw new Error(vscode.l10n.t('{0} timed out after {1} ms', `read ${remotePath}`, String(ReadFileTool.DEFAULT_EXEC_TIMEOUT_MS))); }

            if (result.exitCode !== 0 && !result.truncated) {
                throw new Error(result.stderr || vscode.l10n.t('Failed to read file'));
            }

            const outputLines = result.stdout.split('\n');
            const totalLines = parseInt(outputLines[0].trim(), 10);
            const contentLines = outputLines.slice(1);
            // Remove trailing empty line from split
            if (contentLines.length > 0 && contentLines[contentLines.length - 1] === '') {
                contentLines.pop();
            }

            const actualEnd = endLine !== undefined ? Math.min(endLine, totalLines) : totalLines;
            const resultText = contentLines
                .map((line, i) => `${rangeStart + i}: ${line}`)
                .join('\n');

            return new vscode.LanguageModelToolResult([
                new vscode.LanguageModelTextPart(
                        shell.capToolOutput(`[File: ${remotePath} | Total lines: ${totalLines} | Showing lines ${rangeStart}-${actualEnd}]\n${resultText}`)
                    ),
            ]);
        }

        // ── Fallback: download entire file (FTP, or full reads on SSH) ──
        const content = await this._getFileContent(config.id, remotePath, adapter);
        const allLines = content.split('\n');
        // Don't count trailing empty line from final \n
        const totalLines = content.endsWith('\n') ? allLines.length - 1 : allLines.length;

        if (rangeStart !== undefined) {
            const start = Math.max(1, rangeStart) - 1;
            const end = endLine !== undefined ? Math.min(allLines.length, endLine) : allLines.length;
            const selectedLines = allLines.slice(start, end);

            const resultText = selectedLines
                .map((line, i) => `${start + i + 1}: ${line}`)
                .join('\n');

            return new vscode.LanguageModelToolResult([
                new vscode.LanguageModelTextPart(
                        shell.capToolOutput(`[File: ${remotePath} | Total lines: ${totalLines} | Showing lines ${rangeStart}-${end}]\n${resultText}`)
                    ),
            ]);
        }

        const MAX_FULL_READ_LINES = 2000;
        const TRUNCATED_SHOW_LINES = 50;
        if (totalLines > MAX_FULL_READ_LINES) {
            const truncatedContent = allLines.slice(0, TRUNCATED_SHOW_LINES)
                .map((line, i) => `${i + 1}: ${line}`)
                .join('\n');
            return new vscode.LanguageModelToolResult([
                new vscode.LanguageModelTextPart(
                        shell.capToolOutput(`\u26a0 FILE TOO LARGE (${totalLines} lines) — only first ${TRUNCATED_SHOW_LINES} lines shown below.\nTo find specific content: call this tool again with the \`search\` parameter (supports regex, e.g. search: "img|overflow|product"). Do NOT use runCommand with grep.\nTo read a range: use \`startLine\`/\`endLine\`. To read the entire file: set \`startLine: 1\`.\n\n[File: ${remotePath} | Total lines: ${totalLines} | Preview: first ${TRUNCATED_SHOW_LINES} lines]\n${truncatedContent}`)
                    ),
            ]);
        }

        return new vscode.LanguageModelToolResult([
            new vscode.LanguageModelTextPart(
                        shell.capToolOutput(`[File: ${remotePath} | Total lines: ${totalLines}]\n${content}`)
                    ),
        ]);
    }

    private async _getFileContent(configId: string, remotePath: string, adapter: import('../../adapters/adapter').RemoteAdapter): Promise<string> {
        const cacheKey = this._cache.makeKey(configId, remotePath);
        let content = this._cache.getContent(cacheKey);
        if (!content) {
            // Refuse to pull a huge file into memory just to show a few lines of it.
            // Only on exec-capable adapters: there startLine/endLine, tail and search run remotely.
            // FTP has no partial-read alternative, so its whole-file fallbacks stay unrestricted.
            let size: number | undefined;
            try { if (adapter.supportsExec) { size = (await adapter.stat(remotePath)).size; } } catch { /* unknown size: try the download */ }
            if (size !== undefined && size > ReadFileTool.MAX_DOWNLOAD_BYTES) {
                throw new Error(vscode.l10n.t(
                    'File is too large to read in full ({0} MB). Use startLine/endLine, tail or search to read part of it.',
                    (size / (1024 * 1024)).toFixed(1)
                ));
            }
            content = await this._withTimeout(adapter.readFile(remotePath), undefined, `read ${remotePath}`);
            this._cache.setContent(cacheKey, content);
        }
        // Binary detection: check first 8 KB for null bytes
        const checkLen = Math.min(content.length, 8192);
        for (let i = 0; i < checkLen; i++) {
            if (content[i] === 0) {
                throw new Error(`File appears to be binary: ${remotePath}`);
            }
        }
        return new TextDecoder().decode(content);
    }
}
