import * as vscode from 'vscode';
import {
    ConnectionConfig,
    ConnectionProtocol,
    DEFAULT_PORTS,
    ImportResult,
} from '../types/connection';
import { sanitizeAlgorithmSettings } from '../utils/sshAlgorithms';

/**
 * SSH FS extension configuration interface (from Kelvin.vscode-sshfs).
 */
interface SshFsConfig {
    name: string;
    label?: string;
    group?: string;
    host?: string;
    port?: number;
    username?: string;
    password?: string | boolean;
    privateKeyPath?: string;
    privateKey?: string;
    passphrase?: string | boolean;
    agent?: string;
    root?: string;
    hop?: string;
    proxy?: {
        type: string;
        host: string;
        port: number;
    };
    putty?: string | boolean;
    sftpCommand?: string;
    sftpSudo?: string | boolean;
    /** ssh2 `algorithms` option (arrays or { append | prepend | remove }) */
    algorithms?: unknown;
}

/**
 * Imports connections from the SSH FS VS Code extension settings.
 */
export class SshFsImporter {
    /**
     * Import connections from sshfs.configs in VS Code settings.
     */
    async import(): Promise<ImportResult> {
        const result: ImportResult = {
            source: 'sshfs',
            imported: [],
            skipped: 0,
            errors: [],
            folders: [],
        };
        const folderPaths = new Set<string>();

        const sshfsConfig = vscode.workspace.getConfiguration('sshfs');
        const configs = sshfsConfig.get<SshFsConfig[]>('configs');

        if (!configs || configs.length === 0) {
            result.errors.push(
                vscode.l10n.t(
                    'No SSH FS configurations found. Make sure the SSH FS extension is installed and has saved connections.'
                )
            );
            return result;
        }

        const passwords = new Map<string, string>();

        for (const config of configs) {
            try {
                if (!config.host) {
                    result.skipped++;
                    continue;
                }

                const connection: Omit<ConnectionConfig, 'id' | 'sortOrder'> = {
                    name: config.label || config.name,
                    protocol: 'sftp' as ConnectionProtocol,
                    host: config.host,
                    port: config.port || DEFAULT_PORTS.sftp,
                    username: config.username || '',
                    authMethod: this._detectAuthMethod(config),
                    remotePath: config.root || '/',
                    keepaliveInterval: 10,
                    os: 'linux',
                };

                // Private key path
                if (config.privateKeyPath) {
                    connection.privateKeyPath = config.privateKeyPath;
                }

                // Agent (PuTTY mode means Pageant)
                if (config.agent) {
                    connection.agent = config.agent;
                } else if (config.putty) {
                    connection.agent = 'pageant';
                }

                if (config.privateKey && !config.privateKeyPath) {
                    result.errors.push(
                        vscode.l10n.t('Connection "{0}": an inline private key cannot be imported; select a private key file in the connection settings.', connection.name)
                    );
                }
                if (config.hop) {
                    result.errors.push(
                        vscode.l10n.t('Connection "{0}": the "hop" setting was not imported; configure a jump host in the connection settings.', connection.name)
                    );
                }

                // Algorithms (passed to ssh2 by SSH FS as-is)
                if (config.algorithms !== undefined) {
                    const { algorithms, dropped } = sanitizeAlgorithmSettings(config.algorithms);
                    connection.algorithms = algorithms;
                    if (dropped.length > 0) {
                        result.errors.push(
                            vscode.l10n.t('Connection "{0}": ignored unsupported SSH algorithm settings: {1}', connection.name, dropped.join('; '))
                        );
                    }
                }

                // Password (if stored as string — SSH FS may store `true` meaning "prompt")
                if (typeof config.password === 'string' && config.password) {
                    passwords.set(`${connection.folderId ?? ''}::${connection.name}`, config.password);
                }

                // Proxy
                if (config.proxy) {
                    connection.proxy = {
                        type: config.proxy.type as 'socks4' | 'socks5' | 'http',
                        host: config.proxy.host,
                        port: config.proxy.port,
                    };
                }

                // Group ("Parent.Child") → folder path
                const segments = (config.group ?? '')
                    .split('.')
                    .map((segment) => segment.trim().replace(/[\/\\]/g, '-'))
                    .filter((segment) => segment.length > 0);
                if (segments.length > 0) {
                    for (let i = 0; i < segments.length; i++) {
                        const folderPath = segments.slice(0, i + 1).join('/');
                        if (!folderPaths.has(folderPath)) {
                            folderPaths.add(folderPath);
                            result.folders!.push({
                                path: folderPath,
                                name: segments[i],
                                parentPath: i > 0 ? segments.slice(0, i).join('/') : undefined,
                            });
                        }
                    }
                    connection.folderId = segments.join('/');
                }

                result.imported.push(connection as ConnectionConfig);
            } catch (err) {
                result.errors.push(
                    vscode.l10n.t('Failed to import SSH FS config "{0}": {1}', config.name, String(err))
                );
                result.skipped++;
            }
        }

        // Attach passwords
        (result as ImportResult & { passwords?: Map<string, string> }).passwords = passwords;

        return result;
    }

    private _detectAuthMethod(config: SshFsConfig): ConnectionConfig['authMethod'] {
        if (config.agent || config.putty) {
            return 'agent';
        }
        if (config.privateKeyPath || config.privateKey) {
            return 'key';
        }
        return 'password';
    }
}
