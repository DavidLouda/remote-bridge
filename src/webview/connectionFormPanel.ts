import * as vscode from 'vscode';
import * as crypto from 'crypto';
import { ConnectionConfig, ConnectionProtocol, DEFAULT_PORTS, secretKeyForPassword, secretKeyForPassphrase, secretKeyForProxyPassword, secretKeyForJumpPassword, secretKeyForJumpPassphrase } from '../types/connection';
import { ConnectionManager } from '../services/connectionManager';
import { ConnectionPool } from '../services/connectionPool';
import { buildSsh2Algorithms, normalizeAlgorithmSettings } from '../utils/sshAlgorithms';
import { formatAlgorithmProblems } from '../utils/sshAlgorithmMessages';
import { SshAdapter } from '../adapters/sshAdapter';
import { FtpAdapter } from '../adapters/ftpAdapter';
import { generateId } from '../utils/uriParser';

/**
 * Manages a webview panel for adding / editing a connection.
 * Singleton — only one panel can be open at a time.
 */
export class ConnectionFormPanel {
    public static readonly viewType = 'remoteBridge.connectionForm';

    private static _instance: ConnectionFormPanel | undefined;
    private readonly _panel: vscode.WebviewPanel;
    private readonly _disposables: vscode.Disposable[] = [];

    // Data to prefill when the webview signals "ready"
    private _pendingPrefill: Record<string, unknown> | null = null;

    // ID of the connection being edited (null when creating new)
    private _editingId: string | null = null;

    // Set once the panel is disposed; async handlers must not post to a dead webview
    private _disposed = false;

    private constructor(
        panel: vscode.WebviewPanel,
        private readonly _extensionUri: vscode.Uri,
        private readonly _connectionManager: ConnectionManager,
        private readonly _connectionPool: ConnectionPool,
        private readonly _secrets: vscode.SecretStorage
    ) {
        this._panel = panel;

        // Set the HTML
        this._panel.webview.html = this._getHtml();

        // Handle messages from the webview
        this._panel.webview.onDidReceiveMessage(
            (msg) => {
                this._handleMessage(msg).catch(() => undefined);
            },
            null,
            this._disposables
        );

        // Clean up when closed
        this._panel.onDidDispose(
            () => this._dispose(),
            null,
            this._disposables
        );
    }

    // ─── Public factory methods ─────────────────────────────────

    /**
     * Open the form for a NEW connection.
     */
    static openForNew(
        extensionUri: vscode.Uri,
        connectionManager: ConnectionManager,
        connectionPool: ConnectionPool,
        secrets: vscode.SecretStorage
    ): void {
        const panel = ConnectionFormPanel._getOrCreatePanel(
            extensionUri,
            connectionManager,
            connectionPool,
            secrets,
            vscode.l10n.t('New Connection')
        );

        panel._editingId = null;
        panel._pendingPrefill = {
            protocol: 'ssh',
            port: DEFAULT_PORTS.ssh,
            authMethod: 'password',
            remotePath: '/',
            keepaliveInterval: 10,
            username: process.env.USER || process.env.USERNAME || '',
        };
        // If webview is already ready, send immediately
        panel._trySendPrefill();
    }

    /**
     * Open the form for EDITING an existing connection.
     */
    static openForEdit(
        extensionUri: vscode.Uri,
        connectionManager: ConnectionManager,
        connectionPool: ConnectionPool,
        secrets: vscode.SecretStorage,
        connection: ConnectionConfig
    ): void {
        const panel = ConnectionFormPanel._getOrCreatePanel(
            extensionUri,
            connectionManager,
            connectionPool,
            secrets,
            vscode.l10n.t('Edit Connection — {0}', connection.name)
        );

        panel._editingId = connection.id;
        panel._pendingPrefill = { ...connection };
        panel._trySendPrefill();
    }

    // ─── Panel lifecycle ────────────────────────────────────────

    private static _getOrCreatePanel(
        extensionUri: vscode.Uri,
        connectionManager: ConnectionManager,
        connectionPool: ConnectionPool,
        secrets: vscode.SecretStorage,
        title: string
    ): ConnectionFormPanel {
        // If already open, reveal & update
        if (ConnectionFormPanel._instance) {
            ConnectionFormPanel._instance._panel.title = title;
            ConnectionFormPanel._instance._panel.reveal(vscode.ViewColumn.One);
            // Reset the HTML so the form is fresh
            ConnectionFormPanel._instance._panel.webview.html =
                ConnectionFormPanel._instance._getHtml();
            return ConnectionFormPanel._instance;
        }

        const panel = vscode.window.createWebviewPanel(
            ConnectionFormPanel.viewType,
            title,
            vscode.ViewColumn.One,
            {
                enableScripts: true,
                retainContextWhenHidden: true,
                localResourceRoots: [vscode.Uri.joinPath(extensionUri, 'media')],
            }
        );

        ConnectionFormPanel._instance = new ConnectionFormPanel(
            panel,
            extensionUri,
            connectionManager,
            connectionPool,
            secrets
        );

        return ConnectionFormPanel._instance;
    }

    private _dispose(): void {
        this._disposed = true;
        ConnectionFormPanel._instance = undefined;
        for (const d of this._disposables) {
            d.dispose();
        }
    }

    // ─── Message handler ────────────────────────────────────────

    private async _handleMessage(msg: Record<string, unknown>): Promise<void> {
        switch (msg.type) {
            case 'ready':
                this._trySendPrefill();
                this._sendLabels();
                break;

            case 'save':
                await this._handleSave(
                    msg.data as Record<string, unknown>,
                    msg.editingId as string | null
                );
                break;

            case 'test':
                await this._handleTest(msg.data as Record<string, unknown>);
                break;

            case 'detectHome':
                await this._handleDetectHome(msg.data as Record<string, unknown>);
                break;

            case 'browseKey':
                await this._handleBrowseKey();
                break;

            case 'cancel':
                this._panel.dispose();
                break;
        }
    }

    /** Post to the webview, ignoring failures when the panel was closed in the meantime. */
    private async _safePost(message: unknown): Promise<void> {
        if (this._disposed) {
            return;
        }
        try {
            await this._panel.webview.postMessage(message);
        } catch {
            // Panel disposed while the request was in flight
        }
    }

    // ─── Save ───────────────────────────────────────────────────

    private async _handleSave(
        data: Record<string, unknown>,
        editingId: string | null
    ): Promise<void> {
        try {
            const configData = this._mapFormToConfig(data);

            // Secrets of sections that are off (other auth method, no proxy, no jump host)
            // are not stored; when editing they are cleared ('' deletes the stored secret).
            const unused = editingId ? '' : undefined;
            const password = configData.authMethod === 'password'
                ? data.password as string | undefined
                : unused;
            const passphrase = configData.authMethod === 'key' && configData.hasPassphrase
                ? data.passphrase as string | undefined
                : unused;

            // Extract proxy password — store in SecretStorage, not in config
            let proxyPassword: string | undefined = configData.proxy ? undefined : unused;
            if (configData.proxy?.password) {
                proxyPassword = configData.proxy.password;
            }
            if (configData.proxy) {
                delete configData.proxy.password;
            }

            // Extract jump host secrets from form data
            const jumpData = data.jumpHost as Record<string, unknown> | undefined;
            const jumpPassword = configData.jumpHost?.authMethod === 'password'
                ? jumpData?.password as string | undefined
                : unused;
            const jumpPassphrase = configData.jumpHost?.authMethod === 'key' && configData.jumpHost.hasPassphrase
                ? jumpData?.passphrase as string | undefined
                : unused;

            if (editingId) {
                // Edit existing
                await this._connectionManager.updateConnection(
                    editingId,
                    configData,
                    password,
                    passphrase,
                    proxyPassword,
                    jumpPassword,
                    jumpPassphrase
                );
            } else {
                // Create new
                await this._connectionManager.addConnection(
                    configData,
                    password,
                    passphrase,
                    proxyPassword,
                    jumpPassword,
                    jumpPassphrase
                );
            }

            await this._safePost({
                type: 'saveResult',
                success: true,
                labels: { saveBtn: vscode.l10n.t('Save') },
            });

            // Close the panel after save
            this._panel.dispose();

            vscode.window.showInformationMessage(
                editingId
                    ? vscode.l10n.t('Connection updated successfully.')
                    : vscode.l10n.t('Connection added successfully.')
            );
        } catch (err) {
            const message = err instanceof Error ? err.message : String(err);
            await this._safePost({
                type: 'saveResult',
                success: false,
                message: vscode.l10n.t('Failed to save: {0}', message),
                labels: { saveBtn: vscode.l10n.t('Save') },
            });
        }
    }

    // ─── Test Connection ────────────────────────────────────────

    private async _handleTest(data: Record<string, unknown>): Promise<void> {
        const editingId = this._editingId;
        try {
            await this._withTempAdapter(data, editingId, async () => undefined);

            await this._safePost({
                type: 'testResult',
                success: true,
                message: vscode.l10n.t('Connection successful!'),
                labels: { testBtn: vscode.l10n.t('Test Connection') },
            });
        } catch (err) {
            const message = err instanceof Error ? err.message : String(err);
            await this._safePost({
                type: 'testResult',
                success: false,
                message: vscode.l10n.t('Connection failed: {0}', message),
                labels: { testBtn: vscode.l10n.t('Test Connection') },
            });
        }
    }

    private async _handleDetectHome(data: Record<string, unknown>): Promise<void> {
        const editingId = this._editingId;
        try {
            const protocol = data.protocol as ConnectionProtocol;
            if (protocol !== 'ssh' && protocol !== 'sftp') {
                throw new Error(vscode.l10n.t('Home directory detection is only available for SSH/SFTP connections.'));
            }

            const detectedPath = await this._withTempAdapter(data, editingId, async (adapter) => {
                if (!(adapter instanceof SshAdapter)) {
                    throw new Error(vscode.l10n.t('Home directory detection is only available for SSH/SFTP connections.'));
                }
                return adapter.detectHomeDirectory();
            });

            await this._safePost({
                type: 'detectHomeResult',
                success: true,
                path: detectedPath,
                message: vscode.l10n.t('Home directory detected: {0}', detectedPath),
                labels: { detectHomeBtn: vscode.l10n.t('Detect') },
            });
        } catch (err) {
            const message = err instanceof Error ? err.message : String(err);
            await this._safePost({
                type: 'detectHomeResult',
                success: false,
                message: vscode.l10n.t('Home directory detection failed: {0}', message),
                labels: { detectHomeBtn: vscode.l10n.t('Detect') },
            });
        }
    }

    private async _withTempAdapter<T>(
        data: Record<string, unknown>,
        editingId: string | null,
        handler: (adapter: SshAdapter | FtpAdapter) => Promise<T>
    ): Promise<T> {
        const adapter = await this._createTempAdapter(data, editingId);
        try {
            await adapter.connect();
            return await handler(adapter);
        } finally {
            await adapter.disconnect().catch(() => undefined);
            adapter.dispose();
        }
    }

    private async _createTempAdapter(data: Record<string, unknown>, editingId: string | null): Promise<SshAdapter | FtpAdapter> {
        const protocol = data.protocol as ConnectionProtocol;
        const typedProxy = data.proxy as Record<string, unknown> | undefined;
        const typedJump = data.jumpHost as Record<string, unknown> | undefined;
        // Values typed in the form win over stored secrets (the stored ones are only a fallback).
        let password = (data.password as string) || '';
        let passphrase = (data.passphrase as string) || '';
        let proxyPassword = (typedProxy?.password as string) || '';
        let jumpPassword = (typedJump?.password as string) || '';
        let jumpPassphrase = (typedJump?.passphrase as string) || '';

        // editingId is captured when the request started: the panel may be re-used
        // for another connection while the secret lookups below are pending.
        if (editingId) {
            if (!password) {
                password = (await this._secrets.get(secretKeyForPassword(editingId))) ?? '';
            }
            if (!passphrase) {
                passphrase = (await this._secrets.get(secretKeyForPassphrase(editingId))) ?? '';
            }
            if (!proxyPassword) {
                proxyPassword = (await this._secrets.get(secretKeyForProxyPassword(editingId))) ?? '';
            }
            if (!jumpPassword) {
                jumpPassword = (await this._secrets.get(secretKeyForJumpPassword(editingId))) ?? '';
            }
            if (!jumpPassphrase) {
                jumpPassphrase = (await this._secrets.get(secretKeyForJumpPassphrase(editingId))) ?? '';
            }
        }

        const tempConfig: ConnectionConfig = {
            id: `temp-${generateId()}`,
            sortOrder: 0,
            ...this._mapFormToConfig(data),
        };

        const getPassword = async () => password;
        const getPassphrase = async () => passphrase;
        const getProxyPassword = async () => proxyPassword || undefined;
        const getJumpPassword = async () => jumpPassword || undefined;
        const getJumpPassphrase = async () => jumpPassphrase || undefined;

        if (protocol === 'ssh' || protocol === 'sftp') {
            return new SshAdapter(tempConfig, getPassword, getPassphrase, getProxyPassword, undefined, getJumpPassword, getJumpPassphrase);
        }

        return new FtpAdapter(tempConfig, getPassword, getProxyPassword);
    }

    // ─── Browse key ─────────────────────────────────────────────

    private async _handleBrowseKey(): Promise<void> {
        const result = await vscode.window.showOpenDialog({
            title: vscode.l10n.t('Select Private Key'),
            canSelectMany: false,
            openLabel: vscode.l10n.t('Select'),
            filters: {
                // eslint-disable-next-line @typescript-eslint/naming-convention
                [vscode.l10n.t('Key files')]: ['pem', 'key', 'ppk', 'pub', ''],
                // eslint-disable-next-line @typescript-eslint/naming-convention
                [vscode.l10n.t('All files')]: ['*'],
            },
        });

        if (result && result.length > 0) {
            await this._safePost({
                type: 'keySelected',
                path: result[0].fsPath,
            });
        }
    }

    // ─── Map form data → ConnectionConfig ───────────────────────

    private _mapFormToConfig(
        data: Record<string, unknown>
    ): Omit<ConnectionConfig, 'id' | 'sortOrder'> {
        const protocol = data.protocol as ConnectionProtocol;
        // Whitelist: any other value is rejected so persisted configs stay sane.
        const ALLOWED_PROTOCOLS: ConnectionProtocol[] = ['ssh', 'sftp', 'ftp', 'ftps'];
        if (!ALLOWED_PROTOCOLS.includes(protocol)) {
            throw new Error(vscode.l10n.t('Invalid protocol: {0}', String(protocol)));
        }

        // Sanitize host: strip CR/LF/NUL so request injection is impossible if
        // the value is later interpolated into a URL or proxy CONNECT line.
        const hostRaw = (data.host as string ?? '').trim();
        const host = hostRaw.replace(/[\r\n\0]/g, '');
        if (!host) {
            throw new Error(vscode.l10n.t('Host is required'));
        }

        // Validate port range (TCP). Fall back to the protocol default when missing.
        const portInput = Number(data.port);
        const port = Number.isInteger(portInput) && portInput >= 1 && portInput <= 65535
            ? portInput
            : DEFAULT_PORTS[protocol];

        // Keepalive: 0 disables; otherwise clamp to a sane range (max 1 day).
        const keepaliveRaw = Number(data.keepaliveInterval);
        const keepaliveInterval = Number.isFinite(keepaliveRaw) && keepaliveRaw >= 0 && keepaliveRaw <= 86_400
            ? Math.trunc(keepaliveRaw)
            : 10;

        // Every option the form controls is listed explicitly (undefined when
        // not set): updateConnection merges into the stored connection, so a
        // missing key would keep the previous value instead of clearing it.
        const config: Omit<ConnectionConfig, 'id' | 'sortOrder'> = {
            name: (data.name as string).trim(),
            protocol,
            host,
            port,
            username: (data.username as string) || '',
            authMethod: data.authMethod as ConnectionConfig['authMethod'],
            remotePath: (data.remotePath as string) || '/',
            keepaliveInterval,
            privateKeyPath: undefined,
            hasPassphrase: undefined,
            agent: undefined,
            secure: undefined,
            allowSelfSigned: undefined,
            fullSshAccess: undefined,
            os: undefined,
            proxy: undefined,
            jumpHost: undefined,
            algorithms: undefined,
        };

        // Auth-specific
        if (config.authMethod === 'key') {
            config.privateKeyPath = (data.privateKeyPath as string) || undefined;
            config.hasPassphrase = !!data.hasPassphrase;
        }

        if (config.authMethod === 'agent') {
            config.agent = (data.agent as string) || undefined;
        }

        // FTP-specific
        if (protocol === 'ftp' || protocol === 'ftps') {
            config.secure = !!data.secure;
            if (data.allowSelfSigned) {
                config.allowSelfSigned = true;
            }
        }

        // SSH/SFTP-specific
        if (protocol === 'ssh' || protocol === 'sftp') {
            if (data.fullSshAccess) {
                config.fullSshAccess = true;
            }
            const algorithms = normalizeAlgorithmSettings(data.algorithms);
            if (algorithms) {
                const { problems } = buildSsh2Algorithms(algorithms);
                if (problems.length > 0) {
                    throw new Error(formatAlgorithmProblems(problems));
                }
                config.algorithms = algorithms;
            }
        }

        // Operating system
        const os = data.os as string;
        if (os === 'macos' || os === 'windows' || os === 'illumos') {
            config.os = os;
        }
        // 'linux' is the default — no need to store explicitly

        // Proxy
        if (data.proxy && typeof data.proxy === 'object') {
            const p = data.proxy as Record<string, unknown>;
            if (!p.host || !p.port) {
                throw new Error(vscode.l10n.t('Proxy host and a valid proxy port are required.'));
            }
            const proxyPortInput = Number(p.port);
            if (!Number.isInteger(proxyPortInput) || proxyPortInput < 1 || proxyPortInput > 65535) {
                throw new Error(vscode.l10n.t('Invalid proxy port: {0}', String(p.port)));
            }
            const proxyType = p.type as 'socks4' | 'socks5' | 'http';
            if (proxyType !== 'socks4' && proxyType !== 'socks5' && proxyType !== 'http') {
                throw new Error(vscode.l10n.t('Invalid proxy type: {0}', String(p.type)));
            }
            config.proxy = {
                type: proxyType,
                host: (p.host as string).replace(/[\r\n\0]/g, ''),
                port: proxyPortInput,
                username: (p.username as string) || undefined,
                password: (p.password as string) || undefined,
            };
        }

        // Jump Host (SSH/SFTP only, mutually exclusive with proxy)
        if ((protocol === 'ssh' || protocol === 'sftp') && data.jumpHost && typeof data.jumpHost === 'object') {
            const j = data.jumpHost as Record<string, unknown>;
            if (!j.host || !j.port) {
                throw new Error(vscode.l10n.t('Jump host and a valid jump port are required.'));
            }
            const jumpPortInput = Number(j.port);
            if (!Number.isInteger(jumpPortInput) || jumpPortInput < 1 || jumpPortInput > 65535) {
                throw new Error(vscode.l10n.t('Invalid jump host port: {0}', String(j.port)));
            }
            const jumpAuthMethod = (j.authMethod as string) || 'password';
            config.jumpHost = {
                host: (j.host as string).trim().replace(/[\r\n\0]/g, ''),
                port: jumpPortInput,
                username: (j.username as string) || '',
                authMethod: jumpAuthMethod as ConnectionConfig['authMethod'],
            };
            if (jumpAuthMethod === 'key') {
                config.jumpHost.privateKeyPath = (j.privateKeyPath as string) || undefined;
                config.jumpHost.hasPassphrase = !!j.hasPassphrase;
            }
            if (jumpAuthMethod === 'agent') {
                config.jumpHost.agent = (j.agent as string) || undefined;
            }
        }

        // File / directory permissions. Keep explicit undefined so edits can clear previous values.
        config.newFileMode = typeof data.newFileMode === 'number' && data.newFileMode > 0
            ? data.newFileMode
            : undefined;
        config.newDirectoryMode = typeof data.newDirectoryMode === 'number' && data.newDirectoryMode > 0
            ? data.newDirectoryMode
            : undefined;

        return config;
    }

    // ─── Send prefill data ──────────────────────────────────────

    private _trySendPrefill(): void {
        if (this._pendingPrefill) {
            this._panel.webview.postMessage({
                type: 'prefill',
                data: this._pendingPrefill,
            });
        }
    }

    // ─── Send labels for localization ───────────────────────────

    private _sendLabels(): void {
        const labels: Record<string, string> = {
            formTitle: this._panel.title,
            saveBtn: vscode.l10n.t('Save'),
            testBtn: vscode.l10n.t('Test Connection'),
            detectHomeBtn: vscode.l10n.t('Detect'),
            detectHomeTitle: vscode.l10n.t('Detect the home or login directory automatically'),
            testingBtn: vscode.l10n.t('Testing…'),
            detectingHomeBtn: vscode.l10n.t('Detecting…'),
            cancelBtn: vscode.l10n.t('Cancel'),
            browseKeyBtn: vscode.l10n.t('Browse…'),

            sectionBasic: vscode.l10n.t('Basic'),
            sectionAuth: vscode.l10n.t('Authentication'),
            sectionAdvanced: vscode.l10n.t('Advanced'),

            labelName: vscode.l10n.t('Connection Name'),
            labelProtocol: vscode.l10n.t('Protocol'),
            labelHost: vscode.l10n.t('Host'),
            labelPort: vscode.l10n.t('Port'),
            labelUsername: vscode.l10n.t('Username'),
            labelAuthMethod: vscode.l10n.t('Authentication Method'),
            labelPassword: vscode.l10n.t('Password'),
            labelPrivateKey: vscode.l10n.t('Private Key Path'),
            labelHasPassphrase: vscode.l10n.t('Key has a passphrase'),
            labelPassphrase: vscode.l10n.t('Passphrase'),
            labelAgent: vscode.l10n.t('Agent Socket / Pageant'),
            labelRemotePath: vscode.l10n.t('Remote Path'),
            labelKeepalive: vscode.l10n.t('Keep-alive Interval (seconds)'),
            labelSecure: vscode.l10n.t('Use TLS (FTPS)'),
            labelAllowSelfSigned: vscode.l10n.t('Allow self-signed TLS certificates'),
            hintAllowSelfSigned: vscode.l10n.t('Disable certificate verification. Use only for servers with self-signed certificates.'),
            labelFullSshAccess: vscode.l10n.t('Full SSH Access'),
            hintFullSshAccess: vscode.l10n.t('Allow the AI agent to read, search, and run commands outside the workspace root. Useful for server administration (installing packages, editing config files, managing services). Command filtering is best-effort and every command still asks for confirmation.'),
            labelUseProxy: vscode.l10n.t('Use Proxy'),
            labelProxyType: vscode.l10n.t('Proxy Type'),
            labelProxyHost: vscode.l10n.t('Proxy Host'),
            labelProxyPort: vscode.l10n.t('Proxy Port'),
            labelProxyUsername: vscode.l10n.t('Proxy Username'),
            labelProxyPassword: vscode.l10n.t('Proxy Password'),
            labelOs: vscode.l10n.t('Operating System'),

            labelUseJumpHost: vscode.l10n.t('Use Jump Host (ProxyJump)'),
            hintUseJumpHost: vscode.l10n.t('Connect through a bastion / jump server using SSH port forwarding. Cannot be combined with proxy.'),
            labelJumpHost: vscode.l10n.t('Jump Host'),
            labelJumpPort: vscode.l10n.t('Jump Port'),
            labelJumpUsername: vscode.l10n.t('Jump Username'),
            labelJumpAuthMethod: vscode.l10n.t('Jump Auth Method'),
            labelJumpPassword: vscode.l10n.t('Jump Password'),
            labelJumpPrivateKey: vscode.l10n.t('Jump Private Key Path'),
            labelJumpHasPassphrase: vscode.l10n.t('Jump key has a passphrase'),
            labelJumpPassphrase: vscode.l10n.t('Jump Passphrase'),
            labelJumpAgent: vscode.l10n.t('Jump Agent Socket'),

            sectionPermissions: vscode.l10n.t('Default Permissions'),
            labelNewFileMode: vscode.l10n.t('New File Permissions'),
            hintNewFileMode: vscode.l10n.t('Unix permissions applied when creating new files. Leave all unchecked to use the server default (umask).'),
            labelNewDirectoryMode: vscode.l10n.t('New Directory Permissions'),
            hintNewDirectoryMode: vscode.l10n.t('Unix permissions applied when creating new directories. Leave all unchecked to use the server default (umask).'),
            labelOwner: vscode.l10n.t('Owner'),
            labelGroup: vscode.l10n.t('Group'),
            labelOther: vscode.l10n.t('Other'),
            labelRead: vscode.l10n.t('Read'),
            labelWrite: vscode.l10n.t('Write'),
            labelExecute: vscode.l10n.t('Execute'),
            labelPermissionsNone: vscode.l10n.t('(server default)'),

            hintRemotePath: vscode.l10n.t('Default directory opened when connecting'),
            hintRemotePathSsh: vscode.l10n.t('Default directory opened when connecting. For SSH/SFTP, use Detect to fill the home or login directory automatically.'),
            hintAgent: vscode.l10n.t('Path to SSH agent socket (empty = $SSH_AUTH_SOCK; environment variables such as $VAR are expanded), or "pageant" on Windows'),
            hintPassword: vscode.l10n.t('Stored securely in VS Code SecretStorage'),
            hintOs: vscode.l10n.t('Determines which shell commands are used for remote operations'),

            nameError: vscode.l10n.t('Connection name is required'),
            hostError: vscode.l10n.t('Host is required'),
            portError: vscode.l10n.t('Enter a valid port (1–65535)'),
            proxyHostError: vscode.l10n.t('Proxy host and a valid proxy port are required.'),
            jumpHostError: vscode.l10n.t('Jump host and a valid jump port are required.'),

            optSsh: 'SSH',
            optSftp: 'SFTP',
            optFtp: 'FTP',
            optFtps: 'FTPS',
            optPassword: vscode.l10n.t('Password'),
            optKey: vscode.l10n.t('Private Key'),
            optAgent: vscode.l10n.t('SSH Agent'),
            optKeyboard: vscode.l10n.t('Keyboard Interactive'),
            optSocks4: 'SOCKS4',
            optSocks5: 'SOCKS5',
            optHttp: 'HTTP',
            ...this._algorithmLabels(),
        };

        this._panel.webview.postMessage({ type: 'setLabels', labels });
    }

    /** Labels of the SSH algorithms section (raw, not HTML-escaped). */
    private _algorithmLabels(): Record<string, string> {
        return {
            labelUseAlgorithms: vscode.l10n.t('Custom SSH algorithms (legacy servers)'),
            hintUseAlgorithms: vscode.l10n.t('Only for old servers that need algorithms that are not offered by default. OpenSSH syntax: "+name" adds to the defaults, "-name" removes (wildcards allowed), "^name" moves to the front, a plain comma-separated list replaces the defaults. Empty fields keep the defaults. Not applied to the jump host.'),
            labelAlgoKex: `${vscode.l10n.t('Key exchange')} (KexAlgorithms)`,
            labelAlgoCipher: `${vscode.l10n.t('Ciphers')} (Ciphers)`,
            labelAlgoHostKey: `${vscode.l10n.t('Host key types')} (HostKeyAlgorithms)`,
            labelAlgoMac: `${vscode.l10n.t('Message authentication')} (MACs)`,
        };
    }

    /**
     * Build a map of localized strings for embedding directly in HTML.
     */
    private _getLocalizedStrings(): Record<string, string> {
        const algorithmLabels = Object.fromEntries(
            Object.entries(this._algorithmLabels()).map(([key, value]) => [key, escapeHtml(value)])
        );
        return {
            ...algorithmLabels,
            formTitle: escapeHtml(this._panel.title),
            saveBtn: escapeHtml(vscode.l10n.t('Save')),
            testBtn: escapeHtml(vscode.l10n.t('Test Connection')),
            detectHomeBtn: escapeHtml(vscode.l10n.t('Detect')),
            detectHomeTitle: escapeHtml(vscode.l10n.t('Detect the home or login directory automatically')),
            cancelBtn: escapeHtml(vscode.l10n.t('Cancel')),
            browseKeyBtn: escapeHtml(vscode.l10n.t('Browse…')),

            sectionBasic: escapeHtml(vscode.l10n.t('Basic')),
            sectionAuth: escapeHtml(vscode.l10n.t('Authentication')),
            sectionAdvanced: escapeHtml(vscode.l10n.t('Advanced')),

            labelName: escapeHtml(vscode.l10n.t('Connection Name')),
            labelProtocol: escapeHtml(vscode.l10n.t('Protocol')),
            labelHost: escapeHtml(vscode.l10n.t('Host')),
            labelPort: escapeHtml(vscode.l10n.t('Port')),
            labelUsername: escapeHtml(vscode.l10n.t('Username')),
            labelAuthMethod: escapeHtml(vscode.l10n.t('Authentication Method')),
            labelPassword: escapeHtml(vscode.l10n.t('Password')),
            labelPrivateKey: escapeHtml(vscode.l10n.t('Private Key Path')),
            labelHasPassphrase: escapeHtml(vscode.l10n.t('Key has a passphrase')),
            labelPassphrase: escapeHtml(vscode.l10n.t('Passphrase')),
            labelAgent: escapeHtml(vscode.l10n.t('Agent Socket / Pageant')),
            labelRemotePath: escapeHtml(vscode.l10n.t('Remote Path')),
            labelKeepalive: escapeHtml(vscode.l10n.t('Keep-alive Interval (seconds)')),
            labelSecure: escapeHtml(vscode.l10n.t('Use TLS (FTPS)')),
            labelAllowSelfSigned: escapeHtml(vscode.l10n.t('Allow self-signed TLS certificates')),
            hintAllowSelfSigned: escapeHtml(vscode.l10n.t('Disable certificate verification. Use only for servers with self-signed certificates.')),
            labelFullSshAccess: escapeHtml(vscode.l10n.t('Full SSH Access')),
            hintFullSshAccess: escapeHtml(vscode.l10n.t('Allow the AI agent to read, search, and run commands outside the workspace root. Useful for server administration (installing packages, editing config files, managing services). Command filtering is best-effort and every command still asks for confirmation.')),
            labelUseProxy: escapeHtml(vscode.l10n.t('Use Proxy')),
            labelProxyType: escapeHtml(vscode.l10n.t('Proxy Type')),
            labelProxyHost: escapeHtml(vscode.l10n.t('Proxy Host')),
            labelProxyPort: escapeHtml(vscode.l10n.t('Proxy Port')),
            labelProxyUsername: escapeHtml(vscode.l10n.t('Proxy Username')),
            labelProxyPassword: escapeHtml(vscode.l10n.t('Proxy Password')),
            labelOs: escapeHtml(vscode.l10n.t('Operating System')),

            labelUseJumpHost: escapeHtml(vscode.l10n.t('Use Jump Host (ProxyJump)')),
            hintUseJumpHost: escapeHtml(vscode.l10n.t('Connect through a bastion / jump server using SSH port forwarding. Cannot be combined with proxy.')),
            labelJumpHost: escapeHtml(vscode.l10n.t('Jump Host')),
            labelJumpPort: escapeHtml(vscode.l10n.t('Jump Port')),
            labelJumpUsername: escapeHtml(vscode.l10n.t('Jump Username')),
            labelJumpAuthMethod: escapeHtml(vscode.l10n.t('Jump Auth Method')),
            labelJumpPassword: escapeHtml(vscode.l10n.t('Jump Password')),
            labelJumpPrivateKey: escapeHtml(vscode.l10n.t('Jump Private Key Path')),
            labelJumpHasPassphrase: escapeHtml(vscode.l10n.t('Jump key has a passphrase')),
            labelJumpPassphrase: escapeHtml(vscode.l10n.t('Jump Passphrase')),
            labelJumpAgent: escapeHtml(vscode.l10n.t('Jump Agent Socket')),

            sectionPermissions: escapeHtml(vscode.l10n.t('Default Permissions')),
            labelNewFileMode: escapeHtml(vscode.l10n.t('New File Permissions')),
            hintNewFileMode: escapeHtml(vscode.l10n.t('Unix permissions applied when creating new files. Leave all unchecked to use the server default (umask).')),
            labelNewDirectoryMode: escapeHtml(vscode.l10n.t('New Directory Permissions')),
            hintNewDirectoryMode: escapeHtml(vscode.l10n.t('Unix permissions applied when creating new directories. Leave all unchecked to use the server default (umask).')),
            labelOwner: escapeHtml(vscode.l10n.t('Owner')),
            labelGroup: escapeHtml(vscode.l10n.t('Group')),
            labelOther: escapeHtml(vscode.l10n.t('Other')),
            labelRead: escapeHtml(vscode.l10n.t('Read')),
            labelWrite: escapeHtml(vscode.l10n.t('Write')),
            labelExecute: escapeHtml(vscode.l10n.t('Execute')),
            labelPermissionsNone: escapeHtml(vscode.l10n.t('(server default)')),

            hintRemotePath: escapeHtml(vscode.l10n.t('Default directory opened when connecting')),
            hintRemotePathSsh: escapeHtml(vscode.l10n.t('Default directory opened when connecting. For SSH/SFTP, use Detect to fill the home or login directory automatically.')),
            hintAgent: escapeHtml(vscode.l10n.t('Path to SSH agent socket (empty = $SSH_AUTH_SOCK; environment variables such as $VAR are expanded), or "pageant" on Windows')),
            hintPassword: escapeHtml(vscode.l10n.t('Stored securely in VS Code SecretStorage')),
            hintOs: escapeHtml(vscode.l10n.t('Determines which shell commands are used for remote operations')),

            nameError: escapeHtml(vscode.l10n.t('Connection name is required')),
            hostError: escapeHtml(vscode.l10n.t('Host is required')),
            portError: escapeHtml(vscode.l10n.t('Enter a valid port (1–65535)')),
            proxyHostError: escapeHtml(vscode.l10n.t('Proxy host and a valid proxy port are required.')),
            jumpHostError: escapeHtml(vscode.l10n.t('Jump host and a valid jump port are required.')),

            optPassword: escapeHtml(vscode.l10n.t('Password')),
            optKey: escapeHtml(vscode.l10n.t('Private Key')),
            optAgent: escapeHtml(vscode.l10n.t('SSH Agent')),
            optKeyboard: escapeHtml(vscode.l10n.t('Keyboard Interactive')),

            phName: escapeHtml(vscode.l10n.t('My Server')),
            phHost: escapeHtml(vscode.l10n.t('192.168.1.1 or example.com')),
            phAgent: escapeHtml(process.platform === 'win32' ? 'pageant' : '$SSH_AUTH_SOCK'),
            phKey: escapeHtml(vscode.l10n.t('~/.ssh/id_rsa')),
            phProxy: escapeHtml(vscode.l10n.t('proxy.example.com')),
        };
    }

    // ─── Generate HTML ──────────────────────────────────────────

    private _getHtml(): string {
        const webview = this._panel.webview;
        const mediaUri = vscode.Uri.joinPath(this._extensionUri, 'media');

        const cssUri = webview.asWebviewUri(
            vscode.Uri.joinPath(mediaUri, 'connectionForm.css')
        );
        const jsUri = webview.asWebviewUri(
            vscode.Uri.joinPath(mediaUri, 'connectionForm.js')
        );

        const nonce = crypto.randomBytes(16).toString('hex');
        const s = this._getLocalizedStrings();

        return /* html */ `<!DOCTYPE html>
<html lang="${vscode.env.language}">
<head>
    <meta charset="UTF-8">
    <meta name="viewport" content="width=device-width, initial-scale=1.0">
    <meta http-equiv="Content-Security-Policy"
          content="default-src 'none';
                   style-src ${webview.cspSource};
                   script-src 'nonce-${nonce}';">
    <link rel="stylesheet" href="${cssUri}">
    <title>${s.formTitle}</title>
</head>
<body>

<h1 id="formTitle">${s.formTitle}</h1>

<!-- ─── Basic Section ──────────────────────────────────── -->
<div class="form-section">
    <h2 id="sectionBasic">${s.sectionBasic}</h2>
    <div class="form-grid">

        <div class="form-group">
            <label id="labelName" for="name">${s.labelName} <span class="required">*</span></label>
            <input type="text" id="name" placeholder="${s.phName}" required>
            <div class="validation-error" id="nameError">${s.nameError}</div>
        </div>

        <div class="form-group">
            <label id="labelProtocol" for="protocol">${s.labelProtocol}</label>
            <select id="protocol">
                <option id="optSsh" value="ssh">SSH</option>
                <option id="optSftp" value="sftp">SFTP</option>
                <option id="optFtp" value="ftp">FTP</option>
                <option id="optFtps" value="ftps">FTPS</option>
            </select>
        </div>

        <div class="form-group">
            <label id="labelHost" for="host">${s.labelHost} <span class="required">*</span></label>
            <input type="text" id="host" placeholder="${s.phHost}" required>
            <div class="validation-error" id="hostError">${s.hostError}</div>
        </div>

        <div class="form-group">
            <label id="labelPort" for="port">${s.labelPort} <span class="required">*</span></label>
            <input type="number" id="port" value="22" min="1" max="65535">
            <div class="validation-error" id="portError">${s.portError}</div>
        </div>

        <div class="form-group">
            <label id="labelUsername" for="username">${s.labelUsername}</label>
            <input type="text" id="username" placeholder="root">
        </div>

        <div class="form-group">
            <label id="labelRemotePath" for="remotePath">${s.labelRemotePath}</label>
            <div class="input-action-group">
                <input type="text" id="remotePath" value="/" placeholder="/">
                <button type="button" class="secondary" id="detectHomeBtn" title="${s.detectHomeTitle}" aria-label="${s.detectHomeTitle}">${s.detectHomeBtn}</button>
            </div>
            <div class="hint" id="hintRemotePath">${s.hintRemotePath}</div>
        </div>

        <div class="form-group">
            <label id="labelOs" for="os">${s.labelOs}</label>
            <select id="os">
                <option id="optLinux" value="linux" selected>Linux</option>
                <option id="optMacos" value="macos">macOS</option>
                <option id="optIllumos" value="illumos">illumos</option>
                <option id="optWindows" value="windows">Windows</option>
            </select>
            <div class="hint" id="hintOs">${s.hintOs}</div>
        </div>

    </div>
</div>

<!-- ─── Authentication Section ─────────────────────────── -->
<div class="form-section">
    <h2 id="sectionAuth">${s.sectionAuth}</h2>
    <div class="form-grid">

        <div class="form-group full-width">
            <label id="labelAuthMethod" for="authMethod">${s.labelAuthMethod}</label>
            <select id="authMethod">
                <option id="optPassword" value="password">${s.optPassword}</option>
                <option id="optKey" value="key">${s.optKey}</option>
                <option id="optAgent" value="agent">${s.optAgent}</option>
                <option id="optKeyboard" value="keyboard-interactive">${s.optKeyboard}</option>
            </select>
        </div>

        <!-- Password -->
        <div id="passwordSection" class="form-group full-width">
            <label id="labelPassword" for="password">${s.labelPassword}</label>
            <input type="password" id="password" placeholder="••••••••">
            <div class="hint" id="hintPassword">${s.hintPassword}</div>
        </div>

        <!-- Private Key -->
        <div id="keySection" class="hidden">
            <div class="form-grid key-grid">
                <div class="form-group full-width">
                    <label id="labelPrivateKey" for="privateKeyPath">${s.labelPrivateKey}</label>
                    <div class="file-input-group">
                        <input type="text" id="privateKeyPath" placeholder="${s.phKey}">
                        <button type="button" class="secondary" id="browseKeyBtn">${s.browseKeyBtn}</button>
                    </div>
                </div>

                <div class="form-group checkbox-group full-width">
                    <input type="checkbox" id="hasPassphrase">
                    <label id="labelHasPassphrase" for="hasPassphrase">${s.labelHasPassphrase}</label>
                </div>

                <div class="form-group full-width">
                    <label id="labelPassphrase" for="passphrase">${s.labelPassphrase}</label>
                    <input type="password" id="passphrase" placeholder="••••••••">
                </div>
            </div>
        </div>

        <!-- SSH Agent -->
        <div id="agentSection" class="form-group full-width hidden">
            <label id="labelAgent" for="agent">${s.labelAgent}</label>
            <input type="text" id="agent" placeholder="${s.phAgent}">
            <div class="hint" id="hintAgent">${s.hintAgent}</div>
        </div>

    </div>
</div>

<!-- ─── Advanced Section ───────────────────────────────── -->
<div class="form-section">
    <h2 id="sectionAdvanced">${s.sectionAdvanced}</h2>
    <div class="form-grid">

        <div class="form-group">
            <label id="labelKeepalive" for="keepaliveInterval">${s.labelKeepalive}</label>
            <input type="number" id="keepaliveInterval" value="10" min="0" max="86400">
        </div>

        <!-- FTP-only: TLS -->
        <div id="secureSection" class="form-group checkbox-group hidden">
            <input type="checkbox" id="secure">
            <label id="labelSecure" for="secure">${s.labelSecure}</label>
        </div>

        <!-- FTP-only: Allow self-signed TLS certificates -->
        <div id="allowSelfSignedSection" class="form-group checkbox-group hidden">
            <input type="checkbox" id="allowSelfSigned">
            <label id="labelAllowSelfSigned" for="allowSelfSigned">${s.labelAllowSelfSigned}</label>
            <div class="hint hint-span" id="hintAllowSelfSigned">${s.hintAllowSelfSigned}</div>
        </div>

        <!-- SSH-only: Full SSH access for agent -->
        <div id="fullSshAccessSection" class="form-group checkbox-group full-width hidden">
            <input type="checkbox" id="fullSshAccess">
            <label id="labelFullSshAccess" for="fullSshAccess">${s.labelFullSshAccess}</label>
            <div class="hint hint-span" id="hintFullSshAccess">${s.hintFullSshAccess}</div>
        </div>

        <!-- SSH-only: custom algorithms for legacy servers -->
        <div id="algorithmsSection" class="form-group checkbox-group full-width hidden">
            <input type="checkbox" id="useAlgorithms">
            <label id="labelUseAlgorithms" for="useAlgorithms">${s.labelUseAlgorithms}</label>
            <div class="hint hint-span" id="hintUseAlgorithms">${s.hintUseAlgorithms}</div>
        </div>

        <div id="algorithmsFields" class="full-width hidden">
            <div class="form-grid">
                <div class="form-group">
                    <label id="labelAlgoKex" for="algoKex">${s.labelAlgoKex}</label>
                    <input type="text" id="algoKex" placeholder="+diffie-hellman-group-exchange-sha1" spellcheck="false">
                </div>

                <div class="form-group">
                    <label id="labelAlgoCipher" for="algoCipher">${s.labelAlgoCipher}</label>
                    <input type="text" id="algoCipher" placeholder="+3des-cbc" spellcheck="false">
                </div>

                <div class="form-group">
                    <label id="labelAlgoHostKey" for="algoHostKey">${s.labelAlgoHostKey}</label>
                    <input type="text" id="algoHostKey" placeholder="+ssh-dss" spellcheck="false">
                </div>

                <div class="form-group">
                    <label id="labelAlgoMac" for="algoMac">${s.labelAlgoMac}</label>
                    <input type="text" id="algoMac" placeholder="+hmac-sha1" spellcheck="false">
                </div>
            </div>
        </div>

        <!-- Proxy -->
        <div class="form-group checkbox-group full-width">
            <input type="checkbox" id="useProxy">
            <label id="labelUseProxy" for="useProxy">${s.labelUseProxy}</label>
        </div>

        <div id="proxyFields" class="full-width hidden">
            <div class="form-grid">
                <div class="form-group">
                    <label id="labelProxyType" for="proxyType">${s.labelProxyType}</label>
                    <select id="proxyType">
                        <option id="optSocks5" value="socks5">SOCKS5</option>
                        <option id="optSocks4" value="socks4">SOCKS4</option>
                        <option id="optHttp" value="http">HTTP</option>
                    </select>
                </div>

                <div class="form-group">
                    <label id="labelProxyHost" for="proxyHost">${s.labelProxyHost}</label>
                    <input type="text" id="proxyHost" placeholder="${s.phProxy}">
                    <div class="validation-error" id="proxyHostError">${s.proxyHostError}</div>
                </div>

                <div class="form-group">
                    <label id="labelProxyPort" for="proxyPort">${s.labelProxyPort}</label>
                    <input type="number" id="proxyPort" value="1080" min="1" max="65535">
                </div>

                <div class="form-group">
                    <label id="labelProxyUsername" for="proxyUsername">${s.labelProxyUsername}</label>
                    <input type="text" id="proxyUsername">
                </div>

                <div class="form-group full-width">
                    <label id="labelProxyPassword" for="proxyPassword">${s.labelProxyPassword}</label>
                    <input type="password" id="proxyPassword">
                </div>
            </div>
        </div>

        <!-- SSH-only: Jump Host (ProxyJump) -->
        <div id="jumpHostSection" class="form-group checkbox-group full-width hidden">
            <input type="checkbox" id="useJumpHost">
            <label id="labelUseJumpHost" for="useJumpHost">${s.labelUseJumpHost}</label>
            <div class="hint hint-span" id="hintUseJumpHost">${s.hintUseJumpHost}</div>
        </div>

        <div id="jumpHostFields" class="full-width hidden">
            <div class="form-grid">
                <div class="form-group">
                    <label id="labelJumpHost" for="jumpHost">${s.labelJumpHost}</label>
                    <input type="text" id="jumpHost" placeholder="${s.phHost}">
                    <div class="validation-error" id="jumpHostError">${s.jumpHostError}</div>
                </div>

                <div class="form-group">
                    <label id="labelJumpPort" for="jumpPort">${s.labelJumpPort}</label>
                    <input type="number" id="jumpPort" value="22" min="1" max="65535">
                </div>

                <div class="form-group">
                    <label id="labelJumpUsername" for="jumpUsername">${s.labelJumpUsername}</label>
                    <input type="text" id="jumpUsername">
                </div>

                <div class="form-group">
                    <label id="labelJumpAuthMethod" for="jumpAuthMethod">${s.labelJumpAuthMethod}</label>
                    <select id="jumpAuthMethod">
                        <option value="password">${s.optPassword}</option>
                        <option value="key">${s.optKey}</option>
                        <option value="agent">${s.optAgent}</option>
                    </select>
                </div>

                <!-- Jump password -->
                <div id="jumpPasswordSection" class="form-group full-width">
                    <label id="labelJumpPassword" for="jumpPassword">${s.labelJumpPassword}</label>
                    <input type="password" id="jumpPassword">
                </div>

                <!-- Jump key -->
                <div id="jumpKeySection" class="form-group full-width hidden">
                    <label id="labelJumpPrivateKey" for="jumpPrivateKeyPath">${s.labelJumpPrivateKey}</label>
                    <input type="text" id="jumpPrivateKeyPath" placeholder="${s.phKey}">
                </div>

                <div id="jumpHasPassphraseSection" class="form-group checkbox-group full-width hidden">
                    <input type="checkbox" id="jumpHasPassphrase">
                    <label id="labelJumpHasPassphrase" for="jumpHasPassphrase">${s.labelJumpHasPassphrase}</label>
                </div>

                <div id="jumpPassphraseSection" class="form-group full-width hidden">
                    <label id="labelJumpPassphrase" for="jumpPassphrase">${s.labelJumpPassphrase}</label>
                    <input type="password" id="jumpPassphrase">
                </div>

                <!-- Jump agent -->
                <div id="jumpAgentSection" class="form-group full-width hidden">
                    <label id="labelJumpAgent" for="jumpAgent">${s.labelJumpAgent}</label>
                    <input type="text" id="jumpAgent" placeholder="${s.phAgent}">
                </div>
            </div>
        </div>

        <!-- Default file / directory permissions -->
        <div class="full-width permissions-block">
            <h3 id="sectionPermissions" class="permissions-heading">${s.sectionPermissions}</h3>

            <!-- New File Permissions -->
            <div class="form-group full-width perm-group-spaced">
                <label id="labelNewFileMode">${s.labelNewFileMode}</label>
                <div class="hint" id="hintNewFileMode">${s.hintNewFileMode}</div>
                <div class="permission-matrix" id="fileModeMatrix">
                    <span></span>
                    <span class="perm-col-header">${s.labelRead}</span>
                    <span class="perm-col-header">${s.labelWrite}</span>
                    <span class="perm-col-header">${s.labelExecute}</span>

                    <span class="perm-row-label">${s.labelOwner}</span>
                    <input type="checkbox" id="fm_ur" data-mode="file" data-bit="256">
                    <input type="checkbox" id="fm_uw" data-mode="file" data-bit="128">
                    <input type="checkbox" id="fm_ux" data-mode="file" data-bit="64">

                    <span class="perm-row-label">${s.labelGroup}</span>
                    <input type="checkbox" id="fm_gr" data-mode="file" data-bit="32">
                    <input type="checkbox" id="fm_gw" data-mode="file" data-bit="16">
                    <input type="checkbox" id="fm_gx" data-mode="file" data-bit="8">

                    <span class="perm-row-label">${s.labelOther}</span>
                    <input type="checkbox" id="fm_or" data-mode="file" data-bit="4">
                    <input type="checkbox" id="fm_ow" data-mode="file" data-bit="2">
                    <input type="checkbox" id="fm_ox" data-mode="file" data-bit="1">
                </div>
                <div class="perm-display" id="fileModeDisplay">${s.labelPermissionsNone}</div>
            </div>

            <!-- New Directory Permissions -->
            <div class="form-group full-width">
                <label id="labelNewDirectoryMode">${s.labelNewDirectoryMode}</label>
                <div class="hint" id="hintNewDirectoryMode">${s.hintNewDirectoryMode}</div>
                <div class="permission-matrix" id="dirModeMatrix">
                    <span></span>
                    <span class="perm-col-header">${s.labelRead}</span>
                    <span class="perm-col-header">${s.labelWrite}</span>
                    <span class="perm-col-header">${s.labelExecute}</span>

                    <span class="perm-row-label">${s.labelOwner}</span>
                    <input type="checkbox" id="dm_ur" data-mode="dir" data-bit="256">
                    <input type="checkbox" id="dm_uw" data-mode="dir" data-bit="128">
                    <input type="checkbox" id="dm_ux" data-mode="dir" data-bit="64">

                    <span class="perm-row-label">${s.labelGroup}</span>
                    <input type="checkbox" id="dm_gr" data-mode="dir" data-bit="32">
                    <input type="checkbox" id="dm_gw" data-mode="dir" data-bit="16">
                    <input type="checkbox" id="dm_gx" data-mode="dir" data-bit="8">

                    <span class="perm-row-label">${s.labelOther}</span>
                    <input type="checkbox" id="dm_or" data-mode="dir" data-bit="4">
                    <input type="checkbox" id="dm_ow" data-mode="dir" data-bit="2">
                    <input type="checkbox" id="dm_ox" data-mode="dir" data-bit="1">
                </div>
                <div class="perm-display" id="dirModeDisplay">${s.labelPermissionsNone}</div>
            </div>
        </div>

    </div>
</div>

<!-- ─── Status Banner ──────────────────────────────────── -->
<div id="statusBanner" class="status-banner"></div>

<!-- ─── Action Bar ─────────────────────────────────────── -->
<div class="action-bar">
    <button type="button" class="secondary" id="testBtn">${s.testBtn}</button>
    <span class="spacer"></span>
    <button type="button" class="secondary" id="cancelBtn">${s.cancelBtn}</button>
    <button type="button" class="primary" id="saveBtn">${s.saveBtn}</button>
</div>

<script nonce="${nonce}" src="${jsUri}"></script>
</body>
</html>`;
    }
}

function escapeHtml(text: string): string {
    return text
        .replace(/&/g, '&amp;')
        .replace(/</g, '&lt;')
        .replace(/>/g, '&gt;')
        .replace(/"/g, '&quot;')
        .replace(/'/g, '&#39;');
}
