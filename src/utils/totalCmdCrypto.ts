/**
 * Deobfuscates Total Commander FTP plugin passwords.
 *
 * Total Commander stores FTP passwords with a simple XOR cipher — the official
 * documentation explicitly notes that this is NOT encryption ("it's impossible
 * by principle to store a password in an unrecoverable way in an unattended
 * client"), so no master‑password or Blowfish step is needed.
 *
 * Algorithm (reverse‑engineered from the TC source and community docs):
 *   1. Decode Base64 → bytes
 *   2. XOR each byte with the repeating key derived from the characters of
 *      `username@hostname` (cycling through the key bytes).
 *
 * Returns an empty string when the input is empty or cannot be decoded.
 */
export function deobfuscateTotalCmdPassword(
    obfuscated: string,
    username: string,
    hostname: string
): string {
    if (!obfuscated) {
        return '';
    }

    try {
        const key = `${username}@${hostname}`;
        const data = Buffer.from(obfuscated, 'base64');
        const result = Buffer.allocUnsafe(data.length);

        for (let i = 0; i < data.length; i++) {
            result[i] = data[i] ^ key.charCodeAt(i % key.length);
        }

        // Validate: a wrongly decoded value is not valid UTF-8 / contains control characters
        const text = new TextDecoder('utf-8', { fatal: true }).decode(result);
        // eslint-disable-next-line no-control-regex
        return /[\u0000-\u001F\u007F]/.test(text) ? '' : text;
    } catch {
        return '';
    }
}
