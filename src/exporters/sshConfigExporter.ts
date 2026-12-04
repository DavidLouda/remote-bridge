import { ConnectionConfig } from '../types/connection';
import {
    ALGORITHM_CATEGORIES,
    OPENSSH_ALGORITHM_KEYWORDS,
    formatAlgorithmSpec,
    parseAlgorithmSpec,
} from '../utils/sshAlgorithms';

export interface SshConfigExportResult {
    content: string;
    exported: number;
    skipped: number;
}

// Values end up in a file read by OpenSSH (and ProxyCommand goes through a shell),
// so only conservative host / user tokens are written; anything else skips the host.
const SAFE_HOST = /^[A-Za-z0-9_.:%\[\]-]+$/;
const SAFE_USER = /^[A-Za-z0-9_.$@+\\\-]+$/;

function isSafeHost(value: string): boolean {
    return SAFE_HOST.test(value) && !value.startsWith('-');
}

function isSafeUser(value: string): boolean {
    return SAFE_USER.test(value) && !value.startsWith('-');
}

/** Quote a path for ssh_config; undefined when it cannot be represented safely. */
function quotePath(value: string): string | undefined {
    if (/[\r\n\0"]/.test(value)) {
        return undefined;
    }
    return /\s/.test(value) ? `"${value}"` : value;
}

export class SshConfigExporter {
    export(connections: ConnectionConfig[]): SshConfigExportResult {
        const lines: string[] = [
            `# SSH Config — exported by Remote Bridge on ${new Date().toISOString()}`,
            '',
        ];

        let exported = 0;
        let skipped = 0;
        const usedAliases = new Set<string>();

        for (const conn of connections) {
            if (conn.protocol !== 'ssh' && conn.protocol !== 'sftp') {
                skipped++;
                continue;
            }

            const baseAlias = (conn.name || conn.host).replace(/\s+/g, '-').replace(/[^\w\-_.]/g, '');
            if (!baseAlias) {
                skipped++;
                continue;
            }

            // Validate every value before writing anything for this host.
            const keyPath = conn.privateKeyPath ? quotePath(conn.privateKeyPath) : undefined;
            const isPageant = !!conn.agent && conn.agent.toLowerCase() === 'pageant';
            const agentPath = conn.agent && !isPageant ? quotePath(conn.agent) : undefined;
            const defaultPath = conn.remotePath && conn.remotePath !== '/' ? conn.remotePath : undefined;
            const port = Number(conn.port);
            const proxyPort = conn.proxy ? Number(conn.proxy.port) : 0;
            const jumpPort = conn.jumpHost ? Number(conn.jumpHost.port) : 0;
            const unsafe =
                !isSafeHost(conn.host) ||
                !Number.isInteger(port) ||
                (conn.username !== '' && !isSafeUser(conn.username)) ||
                (!!conn.privateKeyPath && keyPath === undefined) ||
                (!!conn.agent && !isPageant && agentPath === undefined) ||
                (defaultPath !== undefined && /[\r\n\0]/.test(defaultPath)) ||
                (!!conn.proxy && (!isSafeHost(conn.proxy.host) || !Number.isInteger(proxyPort))) ||
                (!!conn.jumpHost &&
                    (!isSafeHost(conn.jumpHost.host) ||
                        !Number.isInteger(jumpPort) ||
                        (conn.jumpHost.username !== '' && !isSafeUser(conn.jumpHost.username))));
            if (unsafe) {
                skipped++;
                continue;
            }

            // Names that collapse to the same alias get a numeric suffix.
            let hostAlias = baseAlias;
            for (let suffix = 2; usedAliases.has(hostAlias.toLowerCase()); suffix++) {
                hostAlias = `${baseAlias}-${suffix}`;
            }
            usedAliases.add(hostAlias.toLowerCase());

            lines.push(`Host ${hostAlias}`);
            lines.push(`    HostName ${conn.host}`);
            lines.push(`    Port ${port}`);
            lines.push(`    User ${conn.username}`);

            if (keyPath) {
                lines.push(`    IdentityFile ${keyPath}`);
            }

            if (conn.agent) {
                if (isPageant) {
                    lines.push(`    # Agent: Pageant (Windows)`);
                } else {
                    lines.push(`    IdentityAgent ${agentPath}`);
                }
            }

            if (conn.proxy) {
                if (conn.proxy.type === 'socks4') {
                    lines.push(`    ProxyCommand nc -X 4 -x ${conn.proxy.host}:${proxyPort} %h %p`);
                } else if (conn.proxy.type === 'socks5') {
                    lines.push(`    ProxyCommand nc -x ${conn.proxy.host}:${proxyPort} %h %p`);
                } else if (conn.proxy.type === 'http') {
                    lines.push(`    ProxyCommand nc -X connect -x ${conn.proxy.host}:${proxyPort} %h %p`);
                }
            }

            if (conn.jumpHost) {
                const jumpUser = conn.jumpHost.username ? `${conn.jumpHost.username}@` : '';
                lines.push(`    ProxyJump ${jumpUser}${conn.jumpHost.host}:${jumpPort}`);
            }

            for (const category of ALGORITHM_CATEGORIES) {
                const spec = parseAlgorithmSpec(conn.algorithms?.[category] ?? '');
                if (spec) {
                    lines.push(`    ${OPENSSH_ALGORITHM_KEYWORDS[category]} ${formatAlgorithmSpec(spec)}`);
                }
            }

            if (conn.keepaliveInterval > 0) {
                lines.push(`    ServerAliveInterval ${conn.keepaliveInterval}`);
            }

            if (defaultPath !== undefined) {
                lines.push(`    # DefaultPath: ${defaultPath}`);
            }

            lines.push('');
            exported++;
        }

        return {
            content: lines.join('\n'),
            exported,
            skipped,
        };
    }
}
