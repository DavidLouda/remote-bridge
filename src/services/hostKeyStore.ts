import * as vscode from 'vscode';
import { createHash } from 'crypto';
import { getSsh2AlgorithmTables } from '../utils/sshAlgorithms';

const STORAGE_KEY = 'remote-bridge.knownHostKeys';

/** After the warning was closed without a choice, wait this long before showing it again. */
const DISMISS_COOLDOWN_MS = 30_000;
/** After an explicit "Cancel", wait this long before showing the warning again. */
const CANCEL_COOLDOWN_MS = 5 * 60_000;

interface KnownHostKey {
    /** Base64 SHA-256 of the raw host key blob. */
    sha256: string;
    /** Epoch ms of the first connection (or of the last "Trust New Key"). */
    firstSeen: number;
}

/** Keyed by `host:port#keyType`. */
type KnownHostKeys = Record<string, KnownHostKey>;

/** Host key (signature) algorithms that use a given key blob type. */
const ALGORITHMS_BY_KEY_TYPE: Readonly<Record<string, readonly string[]>> = {
    'ssh-rsa': ['rsa-sha2-512', 'rsa-sha2-256', 'ssh-rsa'],
};

let _memento: vscode.Memento | undefined;
/** Hosts (`host:port`) whose mismatch warning is currently open. */
const _promptOpen = new Set<string>();
/** Hosts whose warning was closed without trusting, with the time it may be shown again. */
const _promptSnoozedUntil = new Map<string, number>();

const _onDidTrustHostKey = new vscode.EventEmitter<{ host: string; port: number }>();
/** Fired after the user trusted a changed host key. */
export const onDidTrustHostKey: vscode.Event<{ host: string; port: number }> = _onDidTrustHostKey.event;

/**
 * Give the store its (machine-local) persistence. Until this is called,
 * verification behaves as if it were switched off.
 */
export function initHostKeyStore(memento: vscode.Memento): void {
    _memento = memento;
}

/** Host key algorithm name stored at the start of the key blob (uint32 length + string). */
function keyType(key: Buffer): string {
    if (key.length >= 4) {
        const len = key.readUInt32BE(0);
        if (len > 0 && len < 64 && key.length >= 4 + len) {
            return key.toString('latin1', 4, 4 + len);
        }
    }
    return 'unknown';
}

function hostId(host: string, port: number): string {
    return `${host.toLowerCase()}:${port}`;
}

/**
 * Loopback targets (local port forwards, VMs and containers) are not checked:
 * their keys change with every rebuild and the traffic never leaves the machine
 * (or an already verified jump host tunnel). Through a proxy the name is
 * resolved on the proxy's side, so the exemption does not apply there.
 */
function isLoopback(host: string): boolean {
    const h = host.trim().toLowerCase().replace(/^\[|\]$/g, '').replace(/\.$/, '');
    return h === 'localhost'
        || h.endsWith('.localhost')
        || /^127(\.\d{1,3}){3}$/.test(h)
        || h === '::1'
        || /^(0{1,4}:){7}0{0,3}1$/.test(h)
        || /^::ffff:127(\.\d{1,3}){3}$/.test(h);
}

/** How the connection reaches the host and which host key algorithms it offers. */
export interface HostKeyCheckOptions {
    /** The connection goes through a SOCKS/HTTP proxy. */
    viaProxy?: boolean;
    /** Host key algorithms the client offers (`undefined`: ssh2's defaults). */
    offered?: readonly string[];
}

function isEnabled(host: string, viaProxy?: boolean): boolean {
    if (!_memento || (!viaProxy && isLoopback(host))) {
        return false;
    }
    const mode = vscode.workspace
        .getConfiguration('remoteBridge.security')
        .get<string>('hostKeyVerification', 'tofu');
    return mode === 'tofu';
}

function readAll(memento: vscode.Memento): KnownHostKeys {
    const stored = memento.get<KnownHostKeys>(STORAGE_KEY);
    return stored && typeof stored === 'object' ? stored : {};
}

/** Stored entries of one host, as `[keyType, entry]` pairs. */
function entriesFor(known: KnownHostKeys, hid: string): [string, KnownHostKey][] {
    const prefix = `${hid}#`;
    return Object.entries(known)
        .filter(([id]) => id.startsWith(prefix))
        .map(([id, entry]) => [id.slice(prefix.length), entry]);
}

/**
 * Host key algorithm list that negotiates an already known key type first,
 * the way OpenSSH orders HostKeyAlgorithms from known_hosts. Without this a
 * server offering several key types could be asked for one that was never
 * seen. `options.configured` is the connection's own list (it is only
 * reordered, never extended). Returns `undefined` when nothing needs to change.
 */
export function preferKnownHostKeyAlgorithms(
    host: string,
    port: number,
    options: { configured?: readonly string[]; viaProxy?: boolean } = {}
): string[] | undefined {
    const memento = _memento;
    if (!memento || !isEnabled(host, options.viaProxy)) {
        return undefined;
    }
    const types = entriesFor(readAll(memento), hostId(host, port)).map(([type]) => type);
    if (types.length === 0) {
        return undefined;
    }
    const base = options.configured ?? getSsh2AlgorithmTables().defaults.serverHostKey;
    const preferred = new Set(types.flatMap(algorithmsOf));
    const front = base.filter((name) => preferred.has(name));
    if (front.length === 0) {
        return undefined;
    }
    return [...front, ...base.filter((name) => !preferred.has(name))];
}

function algorithmsOf(type: string): readonly string[] {
    return ALGORITHMS_BY_KEY_TYPE[type] ?? [type];
}

function shortFingerprint(type: string, sha256: string): string {
    return `${type} SHA256:${sha256.replace(/=+$/, '')}`;
}

function showMismatchWarning(
    memento: vscode.Memento,
    host: string,
    port: number,
    label: string,
    expected: string,
    type: string,
    sha256: string
): void {
    const hid = hostId(host, port);
    const snoozedUntil = _promptSnoozedUntil.get(hid);
    if (_promptOpen.has(hid) || (snoozedUntil !== undefined && Date.now() < snoozedUntil)) {
        return;
    }
    _promptOpen.add(hid);
    const trust = vscode.l10n.t('Trust New Key');
    const cancel = vscode.l10n.t('Cancel');
    void Promise.resolve(vscode.window.showErrorMessage(
        vscode.l10n.t(
            'Host key mismatch for {0} ({1}:{2}). The server presented a different SSH host key than before. This is expected after the server was reinstalled or its keys were regenerated, but it can also mean that someone is intercepting the connection (man-in-the-middle). Expected {3}, received {4}.',
            label, host, String(port), expected, shortFingerprint(type, sha256)
        ),
        trust,
        cancel
    )).then(async (choice) => {
        if (choice === trust) {
            // The new key replaces everything known for this host, so stale
            // keys of other types are not trusted any more.
            const next: KnownHostKeys = {};
            for (const [id, entry] of Object.entries(readAll(memento))) {
                if (!id.startsWith(`${hid}#`)) {
                    next[id] = entry;
                }
            }
            next[`${hid}#${type}`] = { sha256, firstSeen: Date.now() };
            await memento.update(STORAGE_KEY, next);
            _promptSnoozedUntil.delete(hid);
            _onDidTrustHostKey.fire({ host, port });
        } else {
            _promptSnoozedUntil.set(hid, Date.now() + (choice === cancel ? CANCEL_COOLDOWN_MS : DISMISS_COOLDOWN_MS));
        }
    }).catch(() => undefined).then(() => {
        _promptOpen.delete(hid);
    });
}

/**
 * Silent trust-on-first-use host key check.
 *
 * - Host never seen (or a key type the client's own algorithm list could not
 *   avoid): the fingerprint is stored without asking and the key accepted.
 * - Known host, same key: accepted.
 * - Known host, different key, or a key type never seen for a host whose
 *   other key types are known: rejected right away (the handshake must not
 *   wait on UI). `onDecision` is called so the caller can report a host key
 *   mismatch rather than a generic failure, and a non-modal warning (one at a
 *   time per host, snoozed after it is closed) offers to trust the new key
 *   for the next attempt.
 */
export async function verifyHostKey(
    host: string,
    port: number,
    key: Buffer,
    label: string,
    onDecision?: () => void,
    options: HostKeyCheckOptions = {}
): Promise<boolean> {
    const memento = _memento;
    if (!memento || !isEnabled(host, options.viaProxy)) {
        return true;
    }

    const hid = hostId(host, port);
    const type = keyType(key);
    const sha256 = createHash('sha256').update(key).digest('base64');
    const entries = entriesFor(readAll(memento), hid);
    const sameType = entries.find(([t]) => t === type);

    // First use of the host, or of a key type while the client could not have
    // negotiated any known one (its own HostKeyAlgorithms list excludes them):
    // remember the key silently. Only a server that avoids a known type the
    // client offered, or presents a different key of the same type, is refused.
    const offered = options.offered ?? getSsh2AlgorithmTables().defaults.serverHostKey;
    const knownTypeOffered = entries.some(([t]) => algorithmsOf(t).some((name) => offered.includes(name)));
    if (entries.length === 0 || (!sameType && !knownTypeOffered)) {
        try {
            await memento.update(STORAGE_KEY, { ...readAll(memento), [`${hid}#${type}`]: { sha256, firstSeen: Date.now() } });
        } catch {
            // Persisting is best-effort; the connection itself is not affected.
        }
        return true;
    }
    if (sameType && sameType[1].sha256 === sha256) {
        return true;
    }

    try {
        onDecision?.();
    } catch {
        // A caller callback must never break the handshake.
    }

    const [expectedType, expectedEntry] = sameType ?? entries[0];
    showMismatchWarning(memento, host, port, label, shortFingerprint(expectedType, expectedEntry.sha256), type, sha256);
    return false;
}

/** Error surfaced to the user when a connection was refused because the host key changed. */
export function hostKeyMismatchError(host: string, port: number, label: string): Error {
    const snoozedUntil = _promptSnoozedUntil.get(hostId(host, port));
    if (snoozedUntil !== undefined && Date.now() < snoozedUntil && !_promptOpen.has(hostId(host, port))) {
        let time: string;
        try {
            time = new Date(snoozedUntil).toLocaleTimeString(vscode.env?.language);
        } catch {
            time = new Date(snoozedUntil).toLocaleTimeString();
        }
        return new Error(
            vscode.l10n.t('Host key mismatch for {0} ({1}:{2}): the connection was refused because the server\'s SSH host key changed. The host key warning was closed; it is offered again when you connect after {3}.', label, host, String(port), time)
        );
    }
    return new Error(
        vscode.l10n.t('Host key mismatch for {0} ({1}:{2}): the connection was refused because the server\'s SSH host key changed. If the change is expected, choose "Trust New Key" in the host key warning and connect again.', label, host, String(port))
    );
}
