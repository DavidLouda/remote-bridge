import * as vscode from 'vscode';
import { ConnectionManager } from '../services/connectionManager';
import { ConnectionPool } from '../services/connectionPool';
import { ConnectionStatus } from '../types/connection';

const HELP_TEXT =
    '\n**Available tools:** `#remoteRun`, `#remoteRead`, `#remoteSearch`\n' +
    '- Use `#remoteRead` with `search` to find code patterns in a file (runs grep server-side on SSH).\n' +
    '- To edit remote files, open them via the Explorer and use VS Code native file editing tools on `remote-bridge://` workspace files.\n';

const SYSTEM_PROMPT =
    'You are the Remote Bridge assistant. Use the remote-bridge tools to answer questions about files and servers ' +
    'connected through Remote Bridge: remote-bridge_readFile and remote-bridge_searchFiles for reading and searching, ' +
    'remote-bridge_runCommand for other shell commands (SSH only). Paths are absolute server paths, not remote-bridge:// URIs. ' +
    'Do not invent file contents; answer from tool results.';

/** Maximum number of model/tool round trips for one request. */
const MAX_TOOL_ROUNDS = 8;

/** Maximum number of entries `/ls` renders. */
const MAX_LS_ENTRIES = 500;

/**
 * Chat participant `@bridge` for natural language interaction
 * with remote servers through GitHub Copilot.
 */
export function registerChatParticipant(
    context: vscode.ExtensionContext,
    connectionManager: ConnectionManager,
    pool: ConnectionPool
): vscode.Disposable {
    const handler: vscode.ChatRequestHandler = async (
        request,
        chatContext,
        response,
        token
    ) => {
        // Handle commands
        if (request.command === 'status') {
            return handleStatus(response, connectionManager, pool);
        }

        if (request.command === 'connect') {
            return handleConnect(request, response, connectionManager, pool);
        }

        if (request.command === 'ls') {
            return handleLs(request, response, connectionManager, pool, token);
        }

        // Default: tool-calling mode — the language model decides which tools to invoke.
        const tools = vscode.lm.tools
            .filter((t) => t.name.startsWith('remote-bridge_'))
            .map((t) => ({ name: t.name, description: t.description, inputSchema: t.inputSchema }));
        if (!request.prompt.trim() || tools.length === 0) {
            response.markdown(HELP_TEXT);
            return {};
        }
        return handleFreeform(request, response, token, tools);
    };

    const participant = vscode.chat.createChatParticipant(
        'remote-bridge.bridge',
        handler
    );
    participant.iconPath = vscode.Uri.joinPath(
        context.extensionUri,
        'resources',
        'Logo.png'
    );

    return participant;
}

// ─── Command Handlers ───────────────────────────────────────────

async function handleFreeform(
    request: vscode.ChatRequest,
    response: vscode.ChatResponseStream,
    token: vscode.CancellationToken,
    tools: vscode.LanguageModelChatTool[]
): Promise<vscode.ChatResult> {
    const messages: vscode.LanguageModelChatMessage[] = [
        vscode.LanguageModelChatMessage.User(SYSTEM_PROMPT),
        vscode.LanguageModelChatMessage.User(request.prompt),
    ];

    try {
        for (let round = 0; round < MAX_TOOL_ROUNDS; round++) {
            const modelResponse = await request.model.sendRequest(messages, { tools }, token);
            let text = '';
            const calls: vscode.LanguageModelToolCallPart[] = [];
            for await (const part of modelResponse.stream) {
                if (part instanceof vscode.LanguageModelTextPart) {
                    text += part.value;
                    response.markdown(part.value);
                } else if (part instanceof vscode.LanguageModelToolCallPart) {
                    calls.push(part);
                }
            }
            if (calls.length === 0) {
                return {};
            }

            const assistantParts: Array<vscode.LanguageModelTextPart | vscode.LanguageModelToolCallPart> = [];
            if (text) {
                assistantParts.push(new vscode.LanguageModelTextPart(text));
            }
            assistantParts.push(...calls);
            messages.push(vscode.LanguageModelChatMessage.Assistant(assistantParts));

            const results: vscode.LanguageModelToolResultPart[] = [];
            for (const call of calls) {
                let content: vscode.LanguageModelToolResult['content'];
                try {
                    const result = await vscode.lm.invokeTool(
                        call.name,
                        { input: call.input, toolInvocationToken: request.toolInvocationToken },
                        token
                    );
                    content = result.content;
                } catch (err) {
                    if (token.isCancellationRequested || err instanceof vscode.CancellationError) {
                        throw err;
                    }
                    const message = err instanceof Error ? err.message : String(err);
                    content = [new vscode.LanguageModelTextPart(message)];
                }
                results.push(new vscode.LanguageModelToolResultPart(call.callId, content));
            }
            messages.push(vscode.LanguageModelChatMessage.User(results));
        }
        response.markdown(vscode.l10n.t('\nStopped after {0} tool-call rounds.', String(MAX_TOOL_ROUNDS)));
    } catch (err) {
        if (token.isCancellationRequested || err instanceof vscode.CancellationError) {
            return {};
        }
        const message = err instanceof Error ? err.message : String(err);
        response.markdown(vscode.l10n.t('Language model request failed: {0}', message));
    }
    return {};
}

async function handleStatus(
    response: vscode.ChatResponseStream,
    connectionManager: ConnectionManager,
    pool: ConnectionPool
): Promise<vscode.ChatResult> {
    const connections = connectionManager.getConnections();

    if (connections.length === 0) {
        response.markdown(vscode.l10n.t('No connections configured.'));
        response.button({
            title: vscode.l10n.t('Add Connection'),
            command: 'remoteBridge.addConnection',
        });
        return {};
    }

    response.markdown(`### ${vscode.l10n.t('Connection Status')}\n\n`);

    for (const conn of connections) {
        const status = pool.getStatus(conn.id);
        const icon =
            status === ConnectionStatus.Connected
                ? '🟢'
                : status === ConnectionStatus.Connecting
                  ? '🟡'
                  : status === ConnectionStatus.Error
                    ? '🔴'
                    : '⚪';
        response.markdown(
            `${icon} **${conn.name}** — \`${conn.protocol}://${conn.host}:${conn.port}\`\n\n`
        );
    }

    return {};
}

async function handleConnect(
    request: vscode.ChatRequest,
    response: vscode.ChatResponseStream,
    connectionManager: ConnectionManager,
    pool: ConnectionPool
): Promise<vscode.ChatResult> {
    const connectionName = request.prompt.trim();

    if (!connectionName) {
        response.markdown(
            vscode.l10n.t('Please specify a connection name. Usage: `/connect myserver`')
        );
        return {};
    }

    const connection = connectionManager.findConnectionByName(connectionName);
    if (!connection) {
        response.markdown(
            vscode.l10n.t('Connection "{0}" not found.', connectionName)
        );
        return {};
    }

    response.progress(vscode.l10n.t('Connecting to {0}...', connection.name));

    try {
        await pool.getAdapter(connection);
        response.markdown(
            vscode.l10n.t('Successfully connected to **{0}**.', connection.name)
        );
    } catch (err) {
        const message = err instanceof Error ? err.message : String(err);
        response.markdown(
            vscode.l10n.t('Failed to connect to {0}: {1}', connection.name, message)
        );
    }

    return {};
}

async function handleLs(
    request: vscode.ChatRequest,
    response: vscode.ChatResponseStream,
    connectionManager: ConnectionManager,
    pool: ConnectionPool,
    token: vscode.CancellationToken
): Promise<vscode.ChatResult> {
    // Parse: everything before the last /-prefixed arg is the connection name,
    // the last /-prefixed arg (if any) is the remote path.
    const rawArgs = request.prompt.trim();
    let connectionName: string;
    let remotePath = '/';

    const lastSlashIdx = rawArgs.lastIndexOf(' /');
    if (lastSlashIdx > 0) {
        connectionName = rawArgs.substring(0, lastSlashIdx).trim();
        remotePath = rawArgs.substring(lastSlashIdx).trim();
    } else if (rawArgs.startsWith('/')) {
        // Only a path, no connection name
        connectionName = '';
    } else {
        connectionName = rawArgs;
    }

    if (!connectionName) {
        response.markdown(
            vscode.l10n.t(
                'Please specify a connection name. Usage: `/ls myserver /path`'
            )
        );
        return {};
    }

    const connection = connectionManager.findConnectionByName(connectionName);
    if (!connection) {
        response.markdown(
            vscode.l10n.t('Connection "{0}" not found.', connectionName)
        );
        return {};
    }

    response.progress(vscode.l10n.t('Listing files...'));

    try {
        const adapter = await pool.getAdapter(connection);
        const entries = await adapter.readDirectory(remotePath);

        response.markdown(
            `### ${vscode.l10n.t('Files in {0}:{1}', connection.name, remotePath)}\n\n`
        );

        const shown = entries.slice(0, MAX_LS_ENTRIES);
        let lines = '';
        for (const entry of shown) {
            if (token.isCancellationRequested) {
                return {};
            }
            // FileType is a bit flag: a symlink to a directory is SymbolicLink | Directory.
            const isDir = (entry.type & vscode.FileType.Directory) !== 0;
            const icon = isDir ? '📁' : '📄';
            const size = isDir ? '' : ` (${formatBytes(entry.size)})`;
            lines += `${icon} \`${entry.name}\`${size}\n\n`;
        }
        if (lines) {
            response.markdown(lines);
        }

        response.markdown(
            shown.length < entries.length
                ? vscode.l10n.t('\n*{0} items total (showing the first {1})*', String(entries.length), String(shown.length))
                : vscode.l10n.t('\n*{0} items total*', String(entries.length))
        );
    } catch (err) {
        const message = err instanceof Error ? err.message : String(err);
        response.markdown(
            vscode.l10n.t('Failed to list files: {0}', message)
        );
    }

    return {};
}

function formatBytes(bytes: number): string {
    if (!Number.isFinite(bytes) || bytes <= 0) {
        return '0 B';
    }
    const units = ['B', 'KB', 'MB', 'GB', 'TB'];
    const i = Math.min(Math.max(Math.floor(Math.log(bytes) / Math.log(1024)), 0), units.length - 1);
    return `${(bytes / Math.pow(1024, i)).toFixed(i > 0 ? 1 : 0)} ${units[i]}`;
}
