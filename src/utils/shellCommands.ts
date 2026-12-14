import { RemoteOS } from '../types/connection';

/**
 * Centralised OS-aware shell command builder.
 *
 * Every tool that needs to execute a shell command on the remote server
 * should delegate to this module so that Linux / macOS / Windows /
 * illumos differences are handled in a single place.
 *
 * Convention: all public functions take `os` as the **last** parameter
 * and default to `'linux'` when undefined.
 *
 * illumos is POSIX with System V roots, not GNU: its native grep has no
 * GNU long options (`--color`, `--include`, `--exclude-dir`, `--null`)
 * and no `-m`, its native cp has no `-a`, and its chmod has no
 * `--reference`. Its find does support `-maxdepth`, its mktemp does
 * support `-p` (but `$TMPDIR` overrides `-p`), and on OmniOS/OpenIndiana
 * `/usr/bin/stat` is GNU coreutils. Functions below branch for
 * `'illumos'` only where the Linux form would fail; everything else
 * shares the Linux/POSIX form.
 */

// ─── Path escaping ──────────────────────────────────────────────────

/**
 * Escape a path for safe inclusion in a shell command.
 *
 * - Linux / macOS: wraps in single quotes, escaping embedded `'`.
 * - Windows (PowerShell): wraps in single quotes, doubling embedded `'`.
 */
export function esc(path: string, os: RemoteOS = 'linux'): string {
    if (/[\x00-\x1f\x7f]/.test(path)) {
        throw new Error(`Path contains invalid control characters: ${JSON.stringify(path)}`);
    }
    if (os === 'windows') {
        // SFTP drive form '/C:/dir' -> 'C:/dir' (PowerShell cannot resolve the leading slash)
        path = path.replace(/^\/([A-Za-z]:)(?=\/|$)/, '$1');
        return `'${escapePowerShellQuotes(path)}'`;
    }
    return `'${path.replace(/'/g, "'\\''")}'`;
}

/**
 * Escape text for the inside of a PowerShell single-quoted string.
 * PowerShell treats the typographic quotes U+2018–U+201B as single quotes
 * too, so each of them must be doubled like `'` or a value such as
 * `a’; Remove-Item …` would end the string early.
 */
export function escapePowerShellQuotes(value: string): string {
    return value.replace(/['\u2018\u2019\u201A\u201B]/g, '$&$&');
}

/**
 * Defensive integer validator for shell command builders. Every numeric
 * argument that is interpolated into a shell template (sed/PowerShell line
 * ranges, head/tail counts) MUST pass through this so the wire never sees
 * `NaN`, negative numbers, floats or absurdly large values.
 */
function ensureInt(value: number, name: string, max: number = 10_000_000): number {
    if (!Number.isFinite(value) || !Number.isInteger(value) || value < 1 || value > max) {
        throw new Error(`Invalid ${name}: must be an integer between 1 and ${max}, got ${value}`);
    }
    return value;
}

/**
 * Make a (possibly relative) path safe to use as a command argument: a
 * relative path that starts with '-' would otherwise be parsed as an option
 * by find / grep / sed / tail. Absolute paths are returned unchanged.
 */
function argPath(path: string, os: RemoteOS = 'linux'): string {
    if (os === 'windows' || path.startsWith('/')) {
        return path;
    }
    return path.startsWith('./') ? path : `./${path}`;
}

/** Shell fragment that counts lines (also counts a last line without trailing newline). */
function lineCountExpr(p: string): string {
    return `$(awk 'END{print NR}' < ${p})`;
}

/** Fragment that fails with a clear message when the search root is missing/unreadable. */
function rootCheck(p: string): string {
    return `[ -r ${p} ]`;
}

const ROOT_MISSING_FALLBACK = (p: string): string =>
    `(printf 'Path not found or not readable: %s\\n' ${p} >&2; exit 2)`;

// ─── Tool output limits ─────────────────────────────────────────────

export const MAX_TOOL_OUTPUT_CHARS = 100_000;
export const MAX_TOOL_LINE_CHARS = 2_000;

/**
 * Cap text returned to the language model: over-long lines (minified JS/CSS,
 * JSON blobs) are cut and the whole text is limited to a character budget,
 * with a notice so the model can narrow its request.
 */
export function capToolOutput(text: string): string {
    const notes: string[] = [];
    let linesCut = false;
    let out = text.split('\n').map((line) => {
        if (line.length > MAX_TOOL_LINE_CHARS) {
            linesCut = true;
            return `${line.slice(0, MAX_TOOL_LINE_CHARS)} ... [line truncated, ${line.length} chars total]`;
        }
        return line;
    }).join('\n');
    if (linesCut) {
        notes.push(`lines longer than ${MAX_TOOL_LINE_CHARS} characters were cut`);
    }
    if (out.length > MAX_TOOL_OUTPUT_CHARS) {
        out = out.slice(0, MAX_TOOL_OUTPUT_CHARS);
        notes.push(`output limited to ${MAX_TOOL_OUTPUT_CHARS} characters`);
    }
    return notes.length > 0
        ? `${out}\n\n[Output truncated: ${notes.join('; ')}. Narrow the request (smaller line range, more specific search).]`
        : out;
}

// ─── Safe client-side regex (FTP fallbacks) ─────────────────────────

/** Longest line that is ever tested against a client-side regex. */
export const MAX_REGEX_LINE_CHARS = 10_000;

function escapeRegex(value: string): string {
    return value.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

/**
 * Heuristic detector for patterns that can backtrack catastrophically:
 * a group that contains a quantifier or alternation and is itself quantified
 * (`(a+)+`, `(a|aa)*`), or any backreference.
 */
function isRiskyRegex(p: string): boolean {
    const stack: boolean[] = [];
    let inClass = false;
    const unboundedBrace = (i: number): boolean => /^\{\d*,\d*\}/.test(p.slice(i));
    for (let i = 0; i < p.length; i++) {
        const c = p[i];
        if (c === '\\') {
            if (/[1-9k]/.test(p[i + 1] ?? '')) { return true; }
            i++;
            continue;
        }
        if (inClass) { if (c === ']') { inClass = false; } continue; }
        if (c === '[') { inClass = true; continue; }
        if (c === '(') { stack.push(false); continue; }
        if (c === '|' || c === '+' || c === '*' || (c === '{' && unboundedBrace(i))) {
            if (stack.length > 0) { stack[stack.length - 1] = true; }
            continue;
        }
        if (c === ')') {
            const inner = stack.pop() ?? false;
            const next = p[i + 1];
            if (inner && (next === '+' || next === '*' || (next === '{' && unboundedBrace(i + 1)))) {
                return true;
            }
            if (inner && stack.length > 0) { stack[stack.length - 1] = true; }
        }
    }
    return false;
}

/**
 * Build a RegExp from an LLM-supplied pattern. Patterns that are very long or
 * could backtrack catastrophically are downgraded to a literal substring
 * match (RegExp.test is synchronous and cannot be interrupted). Returns null
 * when the pattern is not a valid regex at all.
 */
export function buildSafeRegex(pattern: string, flags: string): RegExp | null {
    const literal = pattern.length > 200 || isRiskyRegex(pattern);
    try {
        return new RegExp(literal ? escapeRegex(pattern) : pattern, flags);
    } catch {
        return null;
    }
}

// ─── current directory detection ───────────────────────────────────

export function detectCurrentDirectory(os: RemoteOS = 'linux'): string {
    if (os === 'windows') {
        return 'Write-Output (Get-Location).ProviderPath';
    }
    return 'pwd -P';
}

// ─── rm -rf ─────────────────────────────────────────────────────────

export function rmRecursive(path: string, os: RemoteOS = 'linux'): string {
    const p = esc(path, os);
    if (os === 'windows') {
        return `Remove-Item -Recurse -Force -LiteralPath ${p}`;
    }
    return `rm -rf ${p}`;
}

// ─── Partial read (line range) ──────────────────────────────────────

export function readPartial(
    path: string,
    startLine: number,
    endArg: string, // number as string, or '$'
    os: RemoteOS = 'linux'
): string {
    ensureInt(startLine, 'startLine');
    if (endArg !== '$') {
        ensureInt(Number(endArg), 'endLine');
    }
    const p = esc(argPath(path, os), os);
    if (os === 'windows') {
        // @() keeps single-line / empty files as arrays; Select-Object clamps
        // out-of-range ranges instead of indexing past the end.
        const skip = startLine - 1;
        const first = endArg === '$' ? '' : ` -First ${Number(endArg) - startLine + 1}`;
        return `$lines = @(Get-Content -LiteralPath ${p}); $lines.Count; $lines | Select-Object -Skip ${skip}${first}`;
    }
    // Linux & macOS share the same commands
    return `_t=${lineCountExpr(p)} && echo "$_t" && sed -n '${startLine},${endArg}p' ${p}`;
}

// ─── Write helpers (insert / replace / delete lines) ────────────────

/**
 * Build a command that inserts `content` AFTER `startLine`.
 * Expects the caller to pipe `content` via stdin (execWithStdin).
 */
export function writeInsert(
    path: string,
    startLine: number,
    os: RemoteOS = 'linux'
): string {
    ensureInt(startLine, 'startLine');
    const p = esc(path, os);
    if (os === 'windows') {
        // PowerShell: read all lines, splice, write back. Content comes from stdin.
        return `$lines = @(Get-Content -LiteralPath ${p}); $new = @($input); $lines = $lines[0..${startLine - 1}] + $new + $lines[${startLine}..($lines.Count-1)]; $lines | Set-Content -LiteralPath ${p}`;
    }
    if (os === 'macos') {
        // macOS: mktemp without -p; use BSD stat -f '%Lp' instead of --reference
        return `perms=$(stat -f '%Lp' ${p}) && tmpf=$(mktemp) && trap 'rm -f "$tmpf"' EXIT && head -n ${startLine} ${p} > "$tmpf" && cat >> "$tmpf" && tail -n +${startLine + 1} ${p} >> "$tmpf" && chmod "$perms" "$tmpf" 2>/dev/null; mv "$tmpf" ${p}`;
    }
    if (os === 'illumos') {
        // illumos mktemp supports -p, but chmod --reference is GNU-only, so
        // carry the mode with cp -p instead: mktemp creates the file mode
        // 0600, cp -p overwrites it with the original's mode, and the
        // truncating redirections below keep that mode. If cp -p fails the
        // chain aborts rather than silently losing the mode.
        return `tmpf=$(mktemp -p "$(dirname ${p})") && trap 'rm -f "$tmpf"' EXIT && cp -p ${p} "$tmpf" && head -n ${startLine} ${p} > "$tmpf" && cat >> "$tmpf" && tail -n +${startLine + 1} ${p} >> "$tmpf" && mv "$tmpf" ${p}`;
    }
    // Linux
    return `tmpf=$(mktemp -p "$(dirname ${p})") && trap 'rm -f "$tmpf"' EXIT && head -n ${startLine} ${p} > "$tmpf" && cat >> "$tmpf" && tail -n +${startLine + 1} ${p} >> "$tmpf" && chmod --reference=${p} "$tmpf" 2>/dev/null; mv "$tmpf" ${p}`;
}

/**
 * Build a command that deletes lines [startLine..endLine] (1-based, inclusive).
 * No stdin required.
 */
export function writeDelete(
    path: string,
    startLine: number,
    endLine: number,
    os: RemoteOS = 'linux'
): string {
    ensureInt(startLine, 'startLine');
    ensureInt(endLine, 'endLine');
    if (endLine < startLine) {
        throw new Error(`endLine (${endLine}) must be >= startLine (${startLine})`);
    }
    const p = esc(path, os);
    if (os === 'windows') {
        return `$lines = @(Get-Content -LiteralPath ${p}); $lines = $lines[0..${startLine - 2}] + $lines[${endLine}..($lines.Count-1)]; $lines | Set-Content -LiteralPath ${p}`;
    }
    if (os === 'macos') {
        return `perms=$(stat -f '%Lp' ${p}) && tmpf=$(mktemp) && trap 'rm -f "$tmpf"' EXIT && head -n ${startLine - 1} ${p} > "$tmpf" && tail -n +${endLine + 1} ${p} >> "$tmpf" && chmod "$perms" "$tmpf" 2>/dev/null; mv "$tmpf" ${p}`;
    }
    if (os === 'illumos') {
        // mktemp -p works; chmod --reference does not — carry the mode with cp -p (see writeInsert).
        return `tmpf=$(mktemp -p "$(dirname ${p})") && trap 'rm -f "$tmpf"' EXIT && cp -p ${p} "$tmpf" && head -n ${startLine - 1} ${p} > "$tmpf" && tail -n +${endLine + 1} ${p} >> "$tmpf" && mv "$tmpf" ${p}`;
    }
    return `tmpf=$(mktemp -p "$(dirname ${p})") && trap 'rm -f "$tmpf"' EXIT && head -n ${startLine - 1} ${p} > "$tmpf" && tail -n +${endLine + 1} ${p} >> "$tmpf" && chmod --reference=${p} "$tmpf" 2>/dev/null; mv "$tmpf" ${p}`;
}

/**
 * Build a command that replaces lines [startLine..endLine] with content from stdin.
 * Expects the caller to pipe new content via stdin (execWithStdin).
 */
export function writeReplace(
    path: string,
    startLine: number,
    endLine: number,
    os: RemoteOS = 'linux'
): string {
    ensureInt(startLine, 'startLine');
    ensureInt(endLine, 'endLine');
    if (endLine < startLine) {
        throw new Error(`endLine (${endLine}) must be >= startLine (${startLine})`);
    }
    const p = esc(path, os);
    if (os === 'windows') {
        return `$lines = @(Get-Content -LiteralPath ${p}); $new = @($input); $lines = $lines[0..${startLine - 2}] + $new + $lines[${endLine}..($lines.Count-1)]; $lines | Set-Content -LiteralPath ${p}`;
    }
    if (os === 'macos') {
        return `perms=$(stat -f '%Lp' ${p}) && tmpf=$(mktemp) && trap 'rm -f "$tmpf"' EXIT && head -n ${startLine - 1} ${p} > "$tmpf" && cat >> "$tmpf" && tail -n +${endLine + 1} ${p} >> "$tmpf" && chmod "$perms" "$tmpf" 2>/dev/null; mv "$tmpf" ${p}`;
    }
    if (os === 'illumos') {
        // mktemp -p works; chmod --reference does not — carry the mode with cp -p (see writeInsert).
        return `tmpf=$(mktemp -p "$(dirname ${p})") && trap 'rm -f "$tmpf"' EXIT && cp -p ${p} "$tmpf" && head -n ${startLine - 1} ${p} > "$tmpf" && cat >> "$tmpf" && tail -n +${endLine + 1} ${p} >> "$tmpf" && mv "$tmpf" ${p}`;
    }
    return `tmpf=$(mktemp -p "$(dirname ${p})") && trap 'rm -f "$tmpf"' EXIT && head -n ${startLine - 1} ${p} > "$tmpf" && cat >> "$tmpf" && tail -n +${endLine + 1} ${p} >> "$tmpf" && chmod --reference=${p} "$tmpf" 2>/dev/null; mv "$tmpf" ${p}`;
}

// ─── grep / search ──────────────────────────────────────────────────

/**
 * Strip "Binary file ... matches" notices from grep stdout.
 *
 * `grep -I` already skips binary files on GNU grep, but BSD/POSIX grep
 * variants (e.g. on some BusyBox or macOS-without-`-I` setups) may still
 * emit a "Binary file FOO matches" line on stdout for binary matches.
 * This filter is a defensive backstop so the LM never sees those notices
 * mixed into its match output.
 */
export function filterGrepBinaryNotices(stdout: string): string {
    if (!stdout) { return stdout; }
    return stdout
        .split('\n')
        .filter((line) => !/^Binary file .* matches\s*$/i.test(line) && !/^.*: binary file matches\s*$/i.test(line))
        .join('\n');
}

export function grepSearch(
    pattern: string,
    path: string,
    fileGlob: string | undefined,
    os: RemoteOS = 'linux',
    contextLines: number = 0,
    caseSensitive: boolean = false,
    maxResults: number = 100,
    excludePattern?: string
): string {
    maxResults = Math.max(1, Math.min(Math.trunc(maxResults) || 100, 100_000));
    contextLines = Math.max(0, Math.min(Math.trunc(contextLines) || 0, 1000));
    const escapedPattern = os === 'windows'
        ? escapePowerShellQuotes(pattern)
        : pattern.replace(/'/g, "'\\''");
    const p = esc(argPath(path, os), os);

    if (os === 'windows') {
        // PowerShell Select-String
        let cmd = `Get-ChildItem -LiteralPath ${p} -Recurse`;
        if (fileGlob) {
            cmd += ` -Filter '${escapePowerShellQuotes(fileGlob)}'`;
        }
        if (excludePattern) {
            cmd += ` -Exclude '${escapePowerShellQuotes(excludePattern)}'`;
        }
        const csFlag = caseSensitive ? '-CaseSensitive ' : '';
        const ctxFlag = contextLines > 0 ? `-Context ${contextLines},${contextLines} ` : '';
        cmd += ` -File | Select-String ${csFlag}${ctxFlag}-Pattern '${escapedPattern}' | Select-Object -First ${maxResults}`;
        if (contextLines > 0) {
            cmd += ` | ForEach-Object { $_.ToString() }`;
        } else {
            cmd += ` | ForEach-Object { "$($_.Path):$($_.LineNumber):$($_.Line)" }`;
        }
        return cmd;
    }
    if (os === 'illumos') {
        // illumos /usr/bin/grep is the native grep: no GNU long options
        // (--color, --include, --exclude-dir) and no --null. -I, -n, -E,
        // -C and -w are all supported. find picks the files instead, with
        // the semantics of GNU grep's --include / --exclude-dir (base-name
        // globs; symlinks are not followed), and never prunes the search
        // root itself. /dev/null makes grep print the file name even when
        // find passes a single file.
        let grep = 'grep -n -E -I';
        if (!caseSensitive) {
            grep += ' -i';
        }
        if (contextLines > 0) {
            grep += ` -C ${contextLines}`;
        }
        let cmd = `find ${p}`;
        if (excludePattern) {
            const rootGlob = argPath(path, os).replace(/[\\*?[]/g, '\\$&').replace(/'/g, "'\\''");
            cmd += ` \\( ! -path '${rootGlob}' -type d -name '${excludePattern.replace(/'/g, "'\\''")}' \\) -prune -o`;
        }
        cmd += ' -type f';
        if (fileGlob) {
            cmd += ` -name '${fileGlob.replace(/'/g, "'\\''")}'`;
        }
        cmd += ` -exec ${grep} -e '${escapedPattern}' /dev/null {} + | head -n ${maxResults}`;
        // head's exit code hides grep failures, so check the root explicitly
        return `${rootCheck(p)} && ${cmd} || ${ROOT_MISSING_FALLBACK(p)}`;
    }
    // Linux & macOS
    let cmd = `grep -rn -E -I --color=never`;
    if (!caseSensitive) {
        cmd += ' -i';
    }
    if (contextLines > 0) {
        cmd += ` -C ${contextLines}`;
    }
    if (fileGlob) {
        cmd += ` --include='${fileGlob.replace(/'/g, "'\\''")}'`;
    }
    if (excludePattern) {
        cmd += ` --exclude-dir='${excludePattern.replace(/'/g, "'\\''")}'`;
    }
    // -e / -- so a pattern or path starting with '-' is never parsed as an option
    cmd += ` -e '${escapedPattern}' -- ${p} | head -n ${maxResults}`;
    // head's exit code hides grep failures, so check the root explicitly
    return `${rootCheck(p)} && ${cmd} || ${ROOT_MISSING_FALLBACK(p)}`;
}

// ─── grep in single file (readFile search mode) ─────────────────────

export function grepInFile(
    pattern: string,
    path: string,
    contextLines: number = 3,
    os: RemoteOS = 'linux',
    maxResults: number = 50
): string {
    maxResults = Math.max(1, Math.min(Math.trunc(maxResults) || 50, 100_000));
    contextLines = Math.max(0, Math.min(Math.trunc(contextLines) || 0, 1000));
    const escapedPattern = os === 'windows'
        ? escapePowerShellQuotes(pattern)
        : pattern.replace(/'/g, "'\\''");
    const p = esc(argPath(path, os), os);

    if (os === 'windows') {
        const ctxFlag = contextLines > 0 ? `-Context ${contextLines},${contextLines} ` : '';
        // Line count first, then per-line matches ("path:line:text"); exit 1 when nothing matches.
        return `$ErrorActionPreference = 'Stop'; @(Get-Content -LiteralPath ${p}).Count; $m = @(Select-String -LiteralPath ${p} ${ctxFlag}-Pattern '${escapedPattern}' | Select-Object -First ${maxResults}); if ($m.Count -eq 0) { exit 1 }; $m | ForEach-Object { $_.ToString() }`;
    }
    if (os === 'illumos') {
        // No -m on illumos grep. A quiet grep first exits with grep's own
        // status (1 = no match, 2 = error) like the Linux form; awk then does
        // what GNU -m does: after maxResults matches ("N:" lines) it prints up
        // to contextLines more lines as trailing context ("N-", a later match
        // included) and stops, so context lines and "--" separators do not
        // use up the limit. Only old-awk features (no -v, sub or gsub), so
        // any awk on illumos runs it.
        let grep = 'grep -n -E -I';
        if (contextLines > 0) {
            grep += ` -C ${contextLines}`;
        }
        const cap = `{ if (c >= ${maxResults}) { if ($0 !~ /^[0-9]+[-:]/ || t >= ${contextLines}) exit; if ($0 ~ /^[0-9]+:/) { i = index($0, ":"); print substr($0, 1, i - 1) "-" substr($0, i + 1) } else print; t = t + 1; next } if ($0 ~ /^[0-9]+:/) c = c + 1; print }`;
        return `_t=${lineCountExpr(p)} && echo "$_t" && { grep -q -E -I -e '${escapedPattern}' -- ${p}; _rc=$?; [ "$_rc" -eq 0 ] || exit "$_rc"; } && ${grep} -e '${escapedPattern}' -- ${p} | awk '${cap}'`;
    }
    // Linux & macOS: line count + grep with context
    let cmd = `_t=${lineCountExpr(p)} && echo "$_t" && grep -n -E -I --color=never`;
    if (contextLines > 0) {
        cmd += ` -C ${contextLines}`;
    }
    cmd += ` -m ${maxResults} -e '${escapedPattern}' -- ${p}`;
    return cmd;
}

// ─── tail (readFile tail mode) ──────────────────────────────────────

export function tailRead(
    path: string,
    lines: number,
    os: RemoteOS = 'linux'
): string {
    ensureInt(lines, 'tail lines', 1_000_000);
    const p = esc(argPath(path, os), os);
    if (os === 'windows') {
        return `$lines = @(Get-Content -LiteralPath ${p}); $lines.Count; $lines | Select-Object -Last ${lines}`;
    }
    return `_t=${lineCountExpr(p)} && echo "$_t" && tail -n ${lines} ${p}`;
}

// ─── append (writeFile append mode) ─────────────────────────────────

/**
 * Build a command that appends stdin content to the end of a file.
 * Expects the caller to pipe content via stdin (execWithStdin).
 * When `temporaryWrite` is true, the owner-write bit is added before appending
 * and the original permissions are restored afterward.
 */
export function writeAppend(
    path: string,
    os: RemoteOS = 'linux',
    temporaryWrite: boolean = false
): string {
    const p = esc(path, os);
    if (os === 'windows') {
        if (temporaryWrite) {
            return `$_ro = (Get-Item -LiteralPath ${p}).IsReadOnly; Set-ItemProperty -LiteralPath ${p} -Name IsReadOnly -Value $false; $input | Add-Content -LiteralPath ${p}; if ($_ro) { Set-ItemProperty -LiteralPath ${p} -Name IsReadOnly -Value $true }`;
        }
        return `$input | Add-Content -LiteralPath ${p}`;
    }
    if (temporaryWrite) {
        if (os === 'illumos') {
            // GNU stat -c works on OmniOS/OpenIndiana (/usr/bin/stat is GNU
            // coreutils there); elsewhere it fails and the mode restore is
            // skipped rather than blocking the append.
            return `_perms=$(stat -c '%a' ${p} 2>/dev/null); if [ -n "$_perms" ]; then chmod u+w ${p}; fi; cat >> ${p}; if [ -n "$_perms" ]; then chmod "$_perms" ${p} 2>/dev/null; fi`;
        }
        if (os === 'macos') {
            return `_perms=$(stat -f '%Lp' ${p}) && chmod u+w ${p} && cat >> ${p}; chmod "$_perms" ${p} 2>/dev/null`;
        }
        return `_perms=$(stat -c '%a' ${p}) && chmod u+w ${p} && cat >> ${p}; chmod "$_perms" ${p} 2>/dev/null`;
    }
    return `cat >> ${p}`;
}

// ─── stat (permissions) ─────────────────────────────────────────────

export function statPermissions(path: string, os: RemoteOS = 'linux'): string {
    const p = esc(path, os);
    if (os === 'windows') {
        return `(Get-Acl -LiteralPath ${p}).AccessToString`;
    }
    if (os === 'macos') {
        return `stat -f '%Sp %Su:%Sg' ${p} 2>/dev/null || ls -ld ${p} 2>/dev/null | head -1`;
    }
    // Linux & illumos: on OmniOS/OpenIndiana /usr/bin/stat is GNU coreutils,
    // so -c works; elsewhere the ls -ld fallback covers a missing stat.
    return `stat -c '%A %U:%G' ${p} 2>/dev/null || ls -ld ${p} 2>/dev/null | head -1`;
}

// ─── cp (copy) ──────────────────────────────────────────────────────

export function copyCmd(
    src: string,
    dst: string,
    recursive: boolean,
    os: RemoteOS = 'linux'
): string {
    const s = esc(src, os);
    const d = esc(dst, os);
    if (os === 'windows') {
        return recursive
            ? `Copy-Item -LiteralPath ${s} -Destination ${d} -Recurse -Force`
            : `Copy-Item -LiteralPath ${s} -Destination ${d} -Force`;
    }
    // Native illumos cp has no -a (GNU-only); -Rp is the portable form,
    // same as macOS.
    const flag = recursive
        ? (os === 'macos' || os === 'illumos' ? '-Rp' : '-a')
        : '-p';
    return `cp ${flag} ${s} ${d} 2>&1`.replace(/  +/g, ' ');
}

// ─── find (file search by name) ─────────────────────────────────────

export function findCmd(
    path: string,
    namePattern: string,
    limit: number,
    os: RemoteOS = 'linux',
    type?: 'file' | 'directory',
    excludePattern?: string
): string {
    limit = Math.max(1, limit);
    const startPath = argPath(path, os);
    const p = esc(startPath, os);
    if (os === 'windows') {
        const pat = escapePowerShellQuotes(namePattern);
        let cmd = `Get-ChildItem -LiteralPath ${p} -Recurse -Depth 10 -Filter '${pat}' -ErrorAction SilentlyContinue`;
        if (type === 'file') {
            cmd += ' -File';
        } else if (type === 'directory') {
            cmd += ' -Directory';
        }
        cmd += ` | Select-Object -First ${limit} -ExpandProperty FullName`;
        return cmd;
    }
    // illumos find supports -maxdepth (and -path/-prune/-name/-type), so it
    // shares the Linux form below; only cp/grep/chmod need their own branch.
    const escapedPattern = namePattern.replace(/'/g, "'\\''");
    // Never prune the search root itself (e.g. path '/app/node_modules'): `-path` is a
    // glob, so glob characters in the root are escaped.
    const rootGlob = startPath.replace(/[\\*?[]/g, '\\$&').replace(/'/g, "'\\''");
    let pruneNames = '-name .git -o -name node_modules -o -name .svn -o -name __pycache__ -o -name .DS_Store';
    if (excludePattern) {
        const escapedExclude = excludePattern.replace(/'/g, "'\\''");
        // Bare names ('node_modules', '2026') match the entry name; patterns with '/' match the path
        pruneNames += excludePattern.includes('/')
            ? ` -o -path '${escapedExclude}'`
            : ` -o -name '${escapedExclude}'`;
    }
    const pruneList = `\\( ! -path '${rootGlob}' \\( ${pruneNames} \\) \\) -prune`;
    let typeFilter = '';
    if (type === 'file') {
        typeFilter = ' -type f';
    } else if (type === 'directory') {
        typeFilter = ' -type d';
    }
    // find errors stay hidden (unreadable subdirectories), but a missing/unreadable root is reported
    return `${rootCheck(p)} && find ${p} -maxdepth 10 ${pruneList} -o${typeFilter} -name '${escapedPattern}' -print 2>/dev/null | head -n ${limit} || ${ROOT_MISSING_FALLBACK(p)}`;
}
