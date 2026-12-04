import * as vscode from 'vscode';
import { ConnectionManager } from '../../services/connectionManager';
import { ConnectionPool } from '../../services/connectionPool';
import { RemoteOS } from '../../types/connection';
import { BaseTool } from './baseTool';

interface RunCommandInput {
    connectionName?: string;
    command: string;
}

/** Wall-clock limit for a single runCommand invocation. */
const RUN_COMMAND_TIMEOUT_MS = 120_000;

/** Commands that merely wrap another command (the wrapped command is what runs). */
const WRAPPER_WORDS = new Set([
    'sudo', 'doas', 'env', 'xargs', 'nohup', 'time', 'nice', 'ionice', 'command', 'exec',
    'builtin', 'stdbuf', 'timeout', 'setsid', 'watch',
]);

const SHELL_WORDS = new Set(['sh', 'bash', 'zsh', 'dash', 'ksh']);

/** Shell reserved words / builtins that precede a command without being the command. */
const KEYWORD_WORDS = new Set(['if', 'then', 'else', 'elif', 'do', 'while', 'until', '!', '{', '}', 'eval', 'busybox']);

/** Same read commands the blocklist always covered (at the start of the command, or `| grep`). */
const READ_WORDS = new Set([
    'grep', 'egrep', 'fgrep', 'cat', 'head', 'tail', 'awk', 'find', 'less', 'more', 'wc',
]);

/** System-halt words: matched anywhere in the text when it is not plainly a simple command line. */
const HALT_FALLBACK = /\b(halt|shutdown|reboot|poweroff|mkfs|wipefs|rmmod)\b/;

const ROOT_LIKE_POSIX = /^(?:\/+\*?|~\/*\*?|\$home\/*\*?|\/(?:bin|boot|dev|etc|lib|lib32|lib64|proc|root|run|sbin|sys|usr|var|home|opt|srv|mnt)\/*\*?)$/;
const ROOT_LIKE_WINDOWS = /^(?:[a-z]:[\\/]*|[\\/]+)\*?$|^[a-z]:[\\/]+(?:windows|users|program files(?: \(x86\))?|programdata)[\\/]*\*?$/;

const WRITE_GUIDANCE = 'SSH file write commands are blocked. You MUST use VS Code native file editing tools on remote-bridge:// workspace files to modify files.';
const READ_GUIDANCE = 'Use the dedicated readFile tool (with `search` parameter for grep, `tail` for tail, `startLine`/`endLine` for line ranges) and searchFiles tool (for find/grep across directories). Do NOT use runCommand for reading or searching files.';

interface Stage {
    /** Tokens starting at the command word (leading assignments and wrappers removed). */
    tokens: string[];
    /** The command word, lower-cased, without path or quotes. */
    word: string;
    /** True when the stage follows a pipe `|`. */
    piped: boolean;
    /** True when the command word was reached through a wrapper such as xargs/sudo. */
    wrapped: boolean;
    /** True for the very first command of the command line. */
    first: boolean;
}

function stripQuotes(token: string): string {
    return token.replace(/^['"]+|['"]+$/g, '');
}

/**
 * Split a command line into the commands that would run (command position
 * after `;`, `&&`, `||`, `|`, newlines, `(`, backticks and `$(`), peeling
 * wrappers such as `sudo`, `env X=1` or `xargs`, and recursing into
 * `sh -c '...'`. This is a best-effort heuristic, not a security boundary.
 */
function parseStages(command: string, depth = 0): Stage[] {
    const stages: Stage[] = [];
    const strong = command.split(/\|\||&&|;|\n|`|\$\(|[()]|(?<!>)&(?!>)/);
    strong.forEach((part, partIndex) => {
        const pipeline = part.split('|');
        pipeline.forEach((text, index) => {
            const raw = text.trim().split(/\s+/).filter(Boolean).map(stripQuotes);
            let i = 0;
            let wrapped = false;
            while (i < raw.length) {
                const t = raw[i].toLowerCase();
                if (/^[a-z_][a-z0-9_]*=/.test(t)) {
                    i++;
                    continue;
                }
                const base = t.split('/').pop() ?? t;
                if (KEYWORD_WORDS.has(t)) {
                    i++;
                    continue;
                }
                if (WRAPPER_WORDS.has(base)) {
                    wrapped = true;
                    i++;
                    while (i < raw.length && (raw[i].startsWith('-') || /^[a-z_][a-z0-9_]*=/i.test(raw[i]) || /^\d+[smhd]?$/.test(raw[i]))) {
                        i++;
                    }
                    continue;
                }
                break;
            }
            if (i >= raw.length) {
                return;
            }
            const tokens = raw.slice(i);
            const word = (tokens[0].toLowerCase().split('/').pop() ?? '').replace(/^\\/, '');
            stages.push({ tokens, word, piped: index > 0, wrapped, first: depth === 0 && partIndex === 0 && index === 0 });
            if (SHELL_WORDS.has(word) && depth < 3) {
                const c = tokens.findIndex((t) => /^-[a-z]*c$/.test(t));
                if (c < 0 && index > 0) {
                    // Piped into a shell without -c: it executes whatever is fed to it.
                    stages.push({ tokens: ['sh', '-s'], word: 'sh-stdin', piped: true, wrapped: true, first: false });
                }
                if (c >= 0 && tokens.length > c + 1) {
                    // The inner script was split on whitespace; re-join it before parsing.
                    const inner = command.slice(command.indexOf(tokens[c]) + tokens[c].length);
                    stages.push(...parseStages(inner, depth + 1));
                }
            }
        });
    });
    return stages;
}

function isRecursiveFlag(token: string): boolean {
    return token === '--recursive' || /^-[a-zA-Z]*[rR][a-zA-Z]*$/.test(token);
}

function detectPosixDestructive(stage: Stage): boolean {
    const { word, tokens } = stage;
    const args = tokens.slice(1);
    const lowerArgs = args.map((a) => a.toLowerCase());
    if (['halt', 'shutdown', 'reboot', 'poweroff'].includes(word)) {
        return true;
    }
    if ((word === 'init' || word === 'telinit') && lowerArgs.some((a) => a === '0' || a === '6')) {
        return true;
    }
    if (word === 'systemctl' && lowerArgs.some((a) => ['poweroff', 'reboot', 'halt'].includes(a))) {
        return true;
    }
    if (word === 'rm') {
        const options = args.filter((a) => a.startsWith('-'));
        const targets = args.filter((a) => !a.startsWith('-'));
        const recursive = options.some(isRecursiveFlag);
        if (recursive && options.includes('--no-preserve-root')) {
            return true;
        }
        if (recursive && targets.some((t) => ROOT_LIKE_POSIX.test(t.toLowerCase()))) {
            return true;
        }
    }
    if (word === 'sh-stdin') {
        return true;
    }
    if (word.startsWith('mkfs') || word === 'wipefs' || word === 'rmmod') {
        return true;
    }
    if (word === 'dd' && args.some((a) => /^(if|of)=/i.test(a))) {
        return true;
    }
    if (word === 'iptables' && args.includes('-F')) {
        return true;
    }
    if (word === 'ufw' && lowerArgs[0] === 'disable') {
        return true;
    }
    if (word === 'modprobe' && args.includes('-r')) {
        return true;
    }
    return false;
}

function detectWindowsDestructive(stage: Stage): boolean {
    const { word, tokens } = stage;
    const args = tokens.slice(1).map((a) => a.toLowerCase());
    if (['restart-computer', 'stop-computer', 'format-volume', 'clear-disk', 'initialize-disk', 'remove-partition', 'diskpart', 'bcdedit'].includes(word)) {
        return true;
    }
    if (word === 'format' && args.some((a) => /^[a-z]:\\?$/.test(a))) {
        return true;
    }
    if (['remove-item', 'ri', 'del', 'erase', 'rd', 'rmdir', 'rm'].includes(word)) {
        const recursive = args.some((a) => /^-r(ecurse)?$/.test(a) || a === '/s');
        const targets = args.filter((a) => !a.startsWith('-') && !/^\/[a-z]$/.test(a));
        if (recursive && targets.some((t) => ROOT_LIKE_WINDOWS.test(t))) {
            return true;
        }
    }
    return false;
}

/**
 * Best-effort policy for runCommand. The command text is only inspected
 * heuristically (command-position words after separators/pipes/wrappers):
 * it is NOT a security boundary — a shell can always express the same thing
 * in ways a text check does not see, which is why every runCommand call also
 * asks the user for confirmation.
 */
function detectDedicatedToolAlternative(command: string, fullSshAccess?: boolean, os: RemoteOS = 'linux'): { blocked: boolean; guidance?: string } {
    const normalized = command.toLowerCase();
    // Strip shell comment lines before checking — prevents false positives when comment
    // text mentions keywords like "reboot", "shutdown", etc. (e.g. sed commands with
    // context comments, or multi-line scripts explaining what they do).
    const withoutComments = command.split('\n').filter((line) => !/^\s*#/.test(line)).join('\n');
    const stages = parseStages(withoutComments);

    // SSH write commands — blocked unless full SSH access is enabled on the connection.
    // When fullSshAccess is true, the agent may modify files anywhere on the server.
    if (!fullSshAccess) {
        const writeRules: Array<RegExp> = [
            /\bpython\d*\b.*\s+-c\b|\bpython\d*\b[\s\S]*<</,
            /\becho\b[\s\S]*(>>?)|\bprintf\b[\s\S]*(>>?)|\btee\b/,
            /\bsed\b.*\s+-i\b/,
        ];
        const writes =
            writeRules.some((r) => r.test(normalized)) ||
            stages.some((st) => {
                if (st.word === 'tee') {
                    return true;
                }
                if (st.wrapped && /^python\d*$/.test(st.word) && st.tokens.slice(1).some((t) => t === '-c')) {
                    return true;
                }
                return st.word === 'sed' && st.tokens.slice(1).some((t) => /^-[a-z]*i/.test(t) || t.startsWith('--in-place'));
            });

        if (writes) {
            return { blocked: true, guidance: WRITE_GUIDANCE };
        }

        // File reading/searching commands — blocked unless full SSH access is enabled.
        // Use readFile and searchFiles tools instead (they run server-side and are workspace-aware).
        // Only a leading reader, a `| grep`, or a reader fed through xargs/sudo/env is blocked.
        const reads = stages.some((st) => {
            if (st.word === 'grep' && st.piped) {
                return true;
            }
            if (!st.first && !st.wrapped) {
                return false;
            }
            if (st.piped && !st.wrapped) {
                return false;
            }
            if (READ_WORDS.has(st.word)) {
                return true;
            }
            return st.word === 'sed' && st.tokens.slice(1).some((t) => /^-[a-z]*n/.test(t) || /\bp\b/.test(t));
        });

        if (reads) {
            return { blocked: true, guidance: READ_GUIDANCE };
        }
    }

    // Dangerous/destructive commands are ALWAYS blocked — even with full SSH access.
    const dangerous =
        /:\(\)\s*\{/.test(withoutComments) ||
        stages.some((s) => detectPosixDestructive(s) || (os === 'windows' && detectWindowsDestructive(s))) ||
        (/[|$]|\beval\b/.test(withoutComments) && HALT_FALLBACK.test(withoutComments.toLowerCase())) ||
        (os === 'windows' && /\b(restart-computer|stop-computer|format-volume|clear-disk|initialize-disk)\b/i.test(withoutComments));

    if (dangerous) {
        return {
            blocked: true,
            guidance: 'This command could cause irreversible damage to the server. If you need to perform this operation, ask the user to run it manually via SSH terminal.',
        };
    }

    return { blocked: false };
}

/** Escape Markdown control characters in text shown inline. */
function escapeMarkdown(text: string): string {
    return text.replace(/[\\`*_{}[\]()#+\-.!<>|~]/g, '\\$&');
}

/**
 * LM Tool: Execute a shell command on a remote server via SSH.
 */
export class RunCommandTool extends BaseTool implements vscode.LanguageModelTool<RunCommandInput> {
    constructor(
        _connectionManager: ConnectionManager,
        _pool: ConnectionPool
    ) {
        super(_connectionManager, _pool);
    }

    async prepareInvocation(
        options: vscode.LanguageModelToolInvocationPrepareOptions<RunCommandInput>,
        _token: vscode.CancellationToken
    ) {
        const connName = this._resolveConnectionName(options.input.connectionName);
        // Determine if full SSH access is enabled so blocked-command detection is accurate.
        let fullSshAccess = false;
        let os: RemoteOS = 'linux';
        try {
            const config = this._resolveConnection(options.input.connectionName);
            fullSshAccess = !!config.fullSshAccess;
            os = config.os ?? 'linux';
        } catch {
            // Connection may not be resolvable at prepare time — fall back to strict mode.
        }
        // If this command will be rejected, skip the confirmation dialog — invoke() will return
        // the block guidance immediately without executing anything on the server.
        if (detectDedicatedToolAlternative(options.input.command, fullSshAccess, os).blocked) {
            return {
                invocationMessage: vscode.l10n.t('Running command on {0}...', connName),
            };
        }
        // Show the full command in a fenced block whose fence is longer than any backtick
        // run inside it, so the command can never break out of the code block.
        const command = options.input.command;
        const longestRun = (command.match(/`+/g) ?? []).reduce((m, r) => Math.max(m, r.length), 0);
        const fence = '`'.repeat(Math.max(3, longestRun + 1));
        const message = new vscode.MarkdownString(
            vscode.l10n.t('Execute the following command on **{0}**?', escapeMarkdown(connName))
        );
        message.appendMarkdown(`\n\n${fence}sh\n${command}\n${fence}\n`);
        return {
            invocationMessage: vscode.l10n.t(
                'Running command on {0}...',
                connName
            ),
            confirmationMessages: {
                title: vscode.l10n.t('Run Remote Command'),
                message,
            },
        };
    }

    async invoke(
        options: vscode.LanguageModelToolInvocationOptions<RunCommandInput>,
        token: vscode.CancellationToken
    ): Promise<vscode.LanguageModelToolResult> {
        if (token.isCancellationRequested) { throw new vscode.CancellationError(); }

        const { connectionName, command } = options.input;

        const config = this._resolveConnection(connectionName);
        const policy = detectDedicatedToolAlternative(command, config.fullSshAccess, config.os ?? 'linux');
        if (policy.blocked) {
            return new vscode.LanguageModelToolResult([
                new vscode.LanguageModelTextPart(
                    vscode.l10n.t(
                        'Command blocked: {0}',
                        policy.guidance ?? ''
                    ) + this._modeNote(config)
                ),
            ]);
        }

        const adapter = await this._pool.getAdapter(config);

        if (!adapter.supportsExec || !adapter.exec) {
            return new vscode.LanguageModelToolResult([
                new vscode.LanguageModelTextPart(
                    vscode.l10n.t(
                        'Command execution is not supported for {0} connections. Only SSH/SFTP connections support this.',
                        config.protocol.toUpperCase()
                    )
                ),
            ]);
        }

        // Bounded: ends the remote command on timeout / Stop / output cap and caps the output.
        const result = await this._execBounded(adapter, command, {
            token,
            timeoutMs: RUN_COMMAND_TIMEOUT_MS,
        });

        const parts: string[] = [];

        if (result.stdout) {
            parts.push(result.stdout);
        }

        if (result.stderr) {
            parts.push(`STDERR:\n${result.stderr}`);
        }

        if (result.truncated) {
            parts.push(
                vscode.l10n.t(
                    'Output was truncated at {0} KB and the command was stopped.',
                    String(RunCommandTool.DEFAULT_EXEC_MAX_OUTPUT_BYTES / 1024)
                )
            );
        }

        if (result.timedOut) {
            parts.push(
                vscode.l10n.t(
                    'Command timed out after {0} seconds and was stopped (a command that ignores this may still be running on the server).',
                    String(RUN_COMMAND_TIMEOUT_MS / 1000)
                )
            );
        }

        parts.push(
            vscode.l10n.t('Exit code: {0}', result.exitCode === null ? 'n/a' : String(result.exitCode))
        );

        const modeNote = this._modeNote(config);
        return new vscode.LanguageModelToolResult([
            new vscode.LanguageModelTextPart(parts.join('\n\n') + modeNote),
        ]);
    }
}
