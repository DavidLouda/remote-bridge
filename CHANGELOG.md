# Changelog

All notable changes to the **Remote Bridge** extension will be documented in this file.

The format is based on [Keep a Changelog](https://keepachangelog.com/en/1.1.0/),
and this project adheres to [Semantic Versioning](https://semver.org/spec/v2.0.0.html).

## [Unreleased]

### Added
- **Open a connection from a link or script** — `vscode://DavidLouda.remote-bridge/open?connection=<name>` connects to a saved connection (same as **Connect** in the Connections panel), and `&path=<remote path>` opens a file in an editor or a folder (in the current window if it is empty, otherwise in a new one). The connection is named by its name or ID. From the command line: `code --open-url "vscode://DavidLouda.remote-bridge/open?connection=prod&path=/var/www"`. Since any web page can open such a link, Remote Bridge always asks before connecting and shows the connection and path; with a master password, you unlock first. Requested in [#30](https://github.com/DavidLouda/remote-bridge/issues/30) — thanks to [@luckman212](https://github.com/luckman212) for the suggestion.
- **illumos as a connection OS** — new per-connection Operating System option. Shell commands are adapted to illumos' native (non-GNU) tools: `grep` without GNU long options or `-m`, `cp -Rp` instead of `cp -a`, and mode-preserving writes via `cp -p` instead of `chmod --reference`. Server-side search already worked via the `busybox` probe fallback, whose `grep -rnHs` is valid on illumos. Known limitation: the Copilot `#remoteSearch` content search cannot filter by file glob server-side on illumos (no `grep --include`), so `namePattern`/`excludePattern` are not honoured there; the Search view still filters client-side.

## [3.7.2] - 2026-12-07

### Added
- **Reset a forgotten master password** — new command **Remote Bridge: Reset Forgotten Master Password**, offered only while connections are locked: from the `⋯` menu, the *Forgot the master password?* link in the locked Connections panel, or the **Forgot Password?** button after the third wrong password. After a confirmation it deletes the saved connections, folders and their passwords on this device and turns the master password off, so you can start over. Encrypted backups are kept; if you remember the old password later, set a master password again and use **Restore from Backup**. With connection sync on, the confirmation warns that the reset may also remove the synced connections on your other devices. Nothing changes unless you run the command. Requested in [#29](https://github.com/DavidLouda/remote-bridge/issues/29) — thanks to [@luckman212](https://github.com/luckman212) for the suggestion.

## [3.7.1] - 2026-12-04

### Security
- **Updated FTP library** — `basic-ftp` 6.2.6 fixes CR/LF command injection through credentials and directory names, a crash when a password contains control characters, and several ways a malicious FTP server could exhaust memory or CPU (unbounded control responses and directory listings, slow listing and PASV parsers). Directory listings larger than 40 MB are now refused. Passive mode works as before: the PASV fallback uses only the port from the reply and connects to the control host, so servers behind NAT that report a private address keep working.
- **Updated proxy library** — `socks` 2.8.11 with `ip-address` 10.7.7.
- **Updated XML parser for the FileZilla importer** — `fast-xml-parser` 5.12.1 (entity expansion limits and parser hardening; entity processing stays disabled for imports).

### Fixed
- **FTPS through a proxy** — data connections resume the most recent TLS session, so servers that issue single-use TLS 1.3 session tickets and require session reuse accept them.

## [3.7.0] - 2026-12-04

### Added
- **File permissions on hover** — hovering over a file or folder in the Explorer view now displays its Unix permissions (e.g. `644 (rw-r--r--)` or `755 (rwxr-xr-x)`) using a file decoration tooltip. On systems that do not support POSIX permissions (such as Windows, unless emulated by the server), the tooltip is gracefully skipped.

### Security
- **SSH host key verification (on by default)** — Remote Bridge now remembers each SSH server's host key fingerprint on the first connection, silently and without any prompt (stored on this machine, also for jump hosts; loopback addresses such as `localhost` are not checked unless reached through a proxy). Nothing changes while a server keeps its key. If a known server later presents a different key — including a key of a different type — the connection is refused and a *host key mismatch* warning offers **Trust New Key** (expected after a server reinstall; otherwise it may indicate a man-in-the-middle attack). Already known key types are negotiated first, so servers with several key types do not cause false warnings. Set `remoteBridge.security.hostKeyVerification` to `off` to restore the previous behaviour.
- **Sensitive settings are no longer workspace-overridable** — `security.syncConnections` and `files.temporaryWritePermission` can only be set in user settings, so a cloned repository cannot enable them.
- **FTP command injection** — remote paths containing CR/LF or other control characters are rejected before they reach the FTP control channel.
- **FTP passive mode** — the PASV fallback always connects to the control host and uses only the port from the reply, preventing FTP bounce and data redirection.
- **Locking really locks** — locking the master password now also disconnects active sessions, clears the cache, hides the status bar item and refreshes the connections tree; while locked, connections are not served from memory and edits are refused with a clear message.
- **Change Master Password while locked** — the command now unlocks the store first, so it can no longer overwrite all connections with an empty store.
- **Removing the master password no longer leaks secrets or loses data** — saved passwords are no longer written to the unencrypted store, and the operation aborts without changes (with an error instead of a false success) if the encrypted store cannot be decrypted.
- **SSH config export is injection-safe** — hosts, proxy/jump hosts, users and paths are validated and quoted; entries containing line breaks or shell metacharacters are skipped. The JSON import also strips line breaks from these fields.
- **INI importers** — section and key names such as `[__proto__]` or `[constructor]` in WinSCP, PuTTY or Total Commander files can no longer pollute or overwrite built-in objects.
- **Import preview** uses a cryptographically random CSP nonce instead of `Math.random`.
- **Hardened the `runCommand` filter** — it looks at the command word after `;`, `&&`, pipes and `sh -c`, blocks more write and read commands without Full SSH Access, and handles `rm` flag order and `--no-preserve-root`. The filter is documented as best-effort; every command still asks for confirmation.
- **Command confirmation shows the exact command** — it is displayed in a fenced code block that backticks in the command cannot break out of.
- **Chat tools stay inside the workspace** — read and search tools resolve symlinks and refuse targets outside the workspace root on restricted connections; on Windows servers, drive-letter paths work and `..\` traversal can no longer escape the root.
- **AI file tools cannot freeze the extension host** — regex patterns that could backtrack catastrophically (for example `(a+)+$`) are matched as literal text on FTP, and very long lines are only partly tested.
- **AI file search no longer treats a leading `-` as an option** — relative paths get a `./` prefix and grep gets `-e ... --`, so a path such as `-delete` or a pattern such as `--no-cache` cannot be parsed as a find/grep/sed/tail option.

### Fixed
- **Symlinks to folders** — SSH and FTP links that point to a directory are reported as folders and can be expanded in the Explorer; broken links and links to folders are deleted as links instead of failing with "file not found".
- **Interrupted SSH commands** — a command whose connection drops mid-run is no longer reported as exit code 0, so deletes and copies cannot silently look successful.
- **Dead SFTP channel** — when the SFTP subsystem closes while the SSH connection stays up, the connection is dropped and reconnected instead of hanging every file operation.
- **SSH channel refusal** — a refused extra channel (for example `MaxSessions`) is no longer treated as a lost connection, which stops needless reconnect churn.
- **SFTP-only servers** — recursive delete and copy fall back to SFTP when the server cannot run commands.
- **HTTP proxy errors** — a proxy that refuses the CONNECT tunnel (407, 403, ...) now reports that error instead of a confusing SSH protocol failure.
- **Proxy together with a jump host** — the combination is rejected with a clear error instead of silently bypassing the proxy; JSON import ignores the jump host with a warning in that case.
- **Keyboard-interactive login** — taking longer than 30 seconds to answer a prompt no longer aborts the connection.
- **SSH terminal** — starts at the real panel size, no longer garbles multi-byte characters split across chunks, no longer leaks a shell when closed while connecting, keeps connection errors visible instead of closing the tab, and is no longer dropped by the idle timeout while you type.
- **FTP proxy is honoured** — connections through a SOCKS/HTTP proxy use the tunnel for both control and data connections instead of silently dialling the server directly.
- **FTPS implicit TLS** — FTPS on port 990 uses implicit TLS (other ports keep explicit AUTH TLS), so default-port and imported implicit-FTPS sites connect instead of timing out.
- **FTP anonymous login** — an empty username logs in as anonymous, so imported FileZilla anonymous sites connect.
- **FTP folders and permissions** — creating folders no longer fails with "not found" on vsftpd, "permission denied" and "directory not empty" replies are no longer reported as "file not found" or cached as nonexistent, paths below a symlinked folder (for example `/www` on shared hosting) are no longer reported as missing, and **Change Permissions** reports a failure when the server rejects `SITE CHMOD`.
- **FTP connection loss** — a connection reset, control timeout or unexpected server close updates the status to Disconnected and triggers the transparent reconnect and retry; connection loss and denied listings are no longer read as "file does not exist", and rename no longer clobbers a target after a denied listing.
- **FTP keepalive** — NOOP keepalives are sent close to the configured interval instead of up to twice as late.
- **FTP saves and copies** — a failure after the temporary write-permission chmod restores the original read-only mode, the default new-file mode is applied only to files that were actually new, and copying a read-only directory no longer fails halfway.
- **FTP partial reads** — reading a range of a large file no longer downloads and buffers the whole remainder.
- **Content cache size accounting** — expired or overwritten cache entries release their size, so the cache no longer shrinks to a single file over time, and an oversized file no longer flushes it.
- **Stale Explorer after delete, rename or save** — deleting or renaming a folder, or saving into a new folder, invalidates cached children, not-found markers and parent listings, so the Explorer no longer shows deleted files or hides new ones.
- **Special characters in remote paths** — folders and files containing `#`, `?` or `%` are addressed correctly in workspace folders and in change notifications.
- **New files appear in the Explorer** — creating a file by saving reports it as created and refreshes the parent folder.
- **File watcher** — overlapping polls, repeated *Created* events on the first poll and polling stopping for a minute after a single error are fixed, and disposing one of several watchers of a folder no longer stops the others.
- **Connection pool** — `maxConnections` is respected when several connections connect at once, and a failed connect is remembered for 15 seconds instead of redialling (and re-prompting) on every file operation; Connect from the tree still retries immediately.
- **Connection status display** — the Connecting and Error states show in the tree and status views, and a cancelled or superseded connect attempt no longer overwrites the status of a newer connection.
- **Permissions tooltip** — the permissions-on-hover feature no longer writes fabricated stats into the shared cache.
- **Memory use** — stat, directory and not-found caches and internal mutation tracking are now bounded.
- **Delete Folder removes nested content** — deleting a folder also deletes its subfolders, all their connections and secrets, live sessions, caches, workspace files and recent entries, instead of leaving them orphaned and invisible.
- **Editing a connection** — renaming to an already used name is rejected, duplicating repeatedly creates numbered copies, and changing host, port, user, authentication, proxy or jump host disconnects the live session so the next use reconnects with the new settings.
- **Safer master password changes and sync** — saving no longer writes data encrypted with a stale key after the password was changed elsewhere, changing the password no longer discards edits made during key derivation, and the silent key-strength upgrade is skipped while connection sync is enabled so other devices are not locked out.
- **Sync fixes** — local changes are merged with newly synced data instead of overwriting it, a merge that legitimately empties the store is applied, merged state is pushed back when it differs from the synced blob, secrets of connections deleted on another device are cleaned up, and the 60 s poll no longer forces a full Settings Sync cycle.
- **Backups** — restored connections get fresh timestamps and tombstones so Settings Sync does not delete or overwrite them again, a restart no longer overwrites the day's first daily backup, and weekly backups are promoted on the correct weekday in all time zones.
- **Faster bulk import** — importing many connections saves the store once instead of once per connection.
- **Master password prompt** — it no longer blocks activation, so remote workspace folders and commands are available while the prompt is open; open remote folders reconnect and refresh after unlocking.
- **Delete and Disconnect** — deleting a connection removes its workspace folder from the window and rewrites shared workspace files instead of deleting them, and multi-select Disconnect disconnects all selected connections before removing their folders, so an extension host restart no longer skips the rest.
- **Workspace files** — Connect with several servers keeps already open remote folders, reconnecting keeps existing workspace settings, tasks and extra folders, and different connections with the same host and path no longer overwrite each other's file.
- **Drag and drop** — dropping connections onto another connection keeps them in that connection's folder instead of moving them to the root.
- **Active Sessions and status bar** — connection names are escaped in the Active Sessions tooltip, and names containing codicon syntax no longer inject icons.
- **Export dialogs** — the default save location is the home folder instead of the drive root.
- **Free-form `@bridge` prompts work** — the default chat handler calls the language model with the Remote Bridge tools instead of printing a static hint.
- **`runCommand` limits and accuracy** — it has a 120 s timeout, ends the remote command on Stop, caps output at 100 KB, and no longer blocks harmless commands such as `rm -rf /var/www/old` or `grep reboot`; PowerShell commands such as `Restart-Computer` are blocked on Windows servers.
- **Chat tools never fall back to a different server** — an unknown or ambiguous connection name is an error instead of silently using another connection.
- **Chat tool paths and `/ls`** — relative paths on a `/` workspace root and percent-encoded `remote-bridge://` URIs resolve correctly; `/ls` shows symlinked directories as folders, shows sizes of 1 TB or more correctly, and caps very large listings at 500 entries.
- **AI readFile and searchFiles** — `endLine` without `startLine` reads from line 1; results are size-capped (long lines cut, 100,000 characters per result, files over 20 MB not downloaded in full); missing or unreadable files and directories are reported as errors instead of "No matches"; line numbers are correct for files without a trailing newline; `excludePattern` honours bare folder names on SSH and FTP; searching inside a folder named `node_modules` or `.git` works; FTP content search skips binary files and reports a cut-short scan; and line-range reads and search work on Windows servers.
- **Remote Search on huge files** — match positions are converted incrementally and capped at 100 per line, and long lines keep only a bounded window around the first match, so single-line megabyte files no longer freeze the view.
- **Remote Search include globs and ignore rules** — folder names such as `src`, `src/utils` or `**/utils` search the files below the folder with ripgrep and grep, `/src/**` and `src/` work with the grep fallback, ripgrep no longer applies parent and global ignore files (matching VS Code), anchored excludes such as `vendor/**` no longer exclude that folder name at every depth, and an unbalanced `{` or `[` in a glob is matched literally.
- **Remote Search with grep fallback** — JavaScript-style `\d`, `\s` and `\w` are translated for POSIX grep, and tab characters can be searched for.
- **Remote Search reliability** — a temporary probe failure is retried after 30 seconds instead of disabling the search for 10 minutes, cancelling while connecting stops the search, exactly `maxResults` matches are no longer reported as truncated, a lost connection shows an interruption warning instead of a permission warning, and Refresh uses the current connection settings (a deleted connection shows an error).
- **PuTTY import** — sessions are found in the Windows registry again, custom ports, keepalive and agent forwarding are read correctly, a `user@host` HostName is split into username and host, and a single unreadable or dangling entry in `~/.putty/sessions` no longer aborts the import.
- **FileZilla import** — numeric-looking values (user `0042`, passwords like `1e10`) are kept as text, XML entities such as `&amp;` are decoded, key files and anonymous logon are imported correctly, plain FTP is no longer forced to TLS, and implicit-FTPS sites are skipped with a warning.
- **WinSCP import** — folders (`%2F`) are created, percent-encoded user names, directories and key file paths are decoded, `PasswordPlain` is used as-is, non-ASCII passwords are decoded as UTF-8, and a failed master-password decryption produces a warning.
- **Total Commander and WinSCP FTPS import** — explicit-TLS sites keep port 21 instead of being rewritten to 990, a repeated `default=` entry no longer imports a site twice, and undecodable saved passwords are reported.
- **JSON import and export** — jump-host passwords and passphrases are exported with "Include Passwords" and kept on import, ports (1-65535) and file modes (0-7777) are validated, and imported jump-host credentials are saved.
- **SSH config import and export** — `%h`/`%r`/`%d` tokens are expanded, every alias of a `Host` block that derives its HostName from the alias is imported, `ProxyCommand` and multi-hop `ProxyJump` are reported instead of silently dropped, duplicate host names get a numeric suffix on export, and SOCKS4 proxies use `nc -X 4`.
- **SSH FS import** — groups become folders, PuTTY mode uses Pageant, and inline keys and `hop` settings are reported.
- **Import files with a BOM or UTF-16** — JSON, SSH config and other imports read UTF-8 files with a BOM and UTF-16 files saved by PowerShell or Notepad.
- **Import preview** — saved passwords, passphrases and proxy passwords are kept when you confirm, and folders of deselected connections are no longer created.
- **Connection form** — an FTP connection with *Use TLS* keeps it checked when edited, a keep-alive interval of 0 can be saved (the field accepts up to 86400), a ticked *Use Proxy* or *Use Jump Host* without host or valid port shows an error instead of connecting directly, and stale secrets of a disabled auth method, proxy or jump host are removed when editing.
- **Test Connection and Detect** use the proxy and jump host secrets typed in the form, also for new connections.
- **Connection form styling and closing** — inline styles blocked by the form's CSP moved to the stylesheet, and closing the form during Test, Detect or Save no longer causes an unhandled error.

### Changed
- **Minimum VS Code version** is now 1.95 (`engines.vscode` `^1.95.0`), which the Language Model Tools API the extension uses needs; older versions failed to activate.
- **AI tool descriptions corrected** — `runCommand` and the Full SSH Access setting describe command filtering as best-effort with a confirmation prompt rather than a hard block, and the `readFile` preview length is stated as 50 lines.
- **Chat participant description** is now translated in all supported languages.
- **Smaller published package** — releases are built minified, without the dangling sourcemap reference.
- **Cleanup** — removed the broken `lint` script and an unused Import submenu declaration.

## [3.6.0] - 2026-10-08

### Added
- **Search Remote Files (server-side search)** — a new command and **Remote Search** view run the search directly on the server over SSH: `rg` (ripgrep) when it is installed, otherwise `grep` (GNU/BSD, with a BusyBox fallback). Results stream in grouped by file with highlighted matches, and clicking a line opens the file at the match. Supports match case, regular expressions, whole word, include/exclude globs (`*.yml, src/**, !vendor/**`) and honours `files.exclude`, `search.exclude` and `search.useIgnoreFiles`. Available from the Command Palette, the view, a connection's context menu and **Search in Remote Folder (Server-Side)** in the Explorer. Cancelling stops the process on the server; `remoteBridge.search.maxResults` (default 5000) limits long searches. FTP, SFTP-only servers and Windows servers fall back to VS Code's built-in search. Requested in [#22](https://github.com/DavidLouda/remote-bridge/issues/22).
- **Add to Current Workspace** — connect and add a server's folder to the workspace of the current window (a folder, an untitled workspace or your own `.code-workspace`) instead of opening a Remote Bridge workspace, so several websites can live in one workspace. Available in the connection context menu and the status-bar quick pick; the new `remoteBridge.workspace.connectBehavior` setting makes it the default for **Connect**. Requested in [#21](https://github.com/DavidLouda/remote-bridge/issues/21).
- **Custom SSH algorithms per connection** — a new SSH-only section in the connection form (Advanced) for key exchange, ciphers, host key types and MACs in OpenSSH syntax (`+name` add, `-name` remove, `^name` prefer, or an exact list), e.g. `+diffie-hellman-group-exchange-sha1` and `+3des-cbc` for legacy servers. Values are validated against the algorithms ssh2 supports in the running VS Code. Also imported from Remote Bridge JSON, SSH FS and `~/.ssh/config`, and exported to SSH config. Requested in [#19](https://github.com/DavidLouda/remote-bridge/issues/19).
- **SSH config import follows `Include`** — included files are read like OpenSSH does (several paths per directive, `~` and `${VAR}`, relative paths against `~/.ssh`, wildcards, nesting up to 16 levels; loops and non-regular files are reported). Requested in [#23](https://github.com/DavidLouda/remote-bridge/issues/23) — thanks to [@pledou](https://github.com/pledou) for the first implementation in [#24](https://github.com/DavidLouda/remote-bridge/pull/24) / [#25](https://github.com/DavidLouda/remote-bridge/pull/25).
- **SSH config import maps more options** — `IdentityAgent` (agent authentication), `ProxyJump` aliases resolved against the same config (host, user, port and key of the jump host; `ProxyJump none` is ignored) and the algorithm options above. Related to [#2](https://github.com/DavidLouda/remote-bridge/issues/2).

### Fixed
- **AI `runCommand` no longer hangs on commands that read stdin** — stdin is closed right after the command starts, so `cat` without a file, `mysql` or `sudo` prompts get EOF instead of waiting for the 120 s timeout.
- **Connection stayed "disconnected" after Disconnect → restart → Connect** — the manual-disconnect flag was stored for the workspace in which Disconnect ran, and Connect from another window reopened that workspace with the old flag still applied, so every file and folder failed with *Connection is disconnected*. A connection whose folder is present in the workspace again is now treated as reconnected on purpose, and the Explorer is refreshed after Connect. Reported in [#20](https://github.com/DavidLouda/remote-bridge/issues/20).
- **`$SSH_AUTH_SOCK` in the agent field** — agent socket and private key paths now expand `$VAR`, `${VAR}`, `%VAR%` (Windows) and `~` when connecting, so values imported from SSH FS work. An empty agent field uses `$SSH_AUTH_SOCK` and, on Windows, falls back to the OpenSSH agent pipe; a missing agent now gives a clear error. Reported in [#17](https://github.com/DavidLouda/remote-bridge/issues/17).
- **Connection options could not be cleared when editing** — unticking *Full SSH Access*, removing the proxy or jump host, switching the OS back to Linux, or changing the auth method away from key/agent kept the old value.
- **Uncaught SSH errors after connecting** — a transport error after a successful connect (e.g. `ECONNRESET` when the server drops the connection), also on the jump host, was an unhandled error event in the extension host.
- **Dropped SSH connections are reported** — when the server closed the connection cleanly or the keepalive timed out, the connection kept showing as connected in the tree, status bar and Active Sessions.
- **Disconnect removes every folder of the connection** — a connection added to the workspace more than once kept its other folders.
- **Manual-disconnect flags were wiped while the connection store was locked** — pruning ran against the empty list of a locked master-password store.
- **SSH config import** — `Host` lines with several patterns (`Host prod prod.example.com`, `Host * !x`) were imported as `[object Object],…`; one connection per block is now created. Directive names are matched case-insensitively.
- **Remote command output with multi-byte characters** — UTF-8 characters split across SSH data chunks were garbled; commands that read stdin no longer hang.
- **`#remoteSearch` hid grep errors** — an invalid pattern was reported as *No matches* because the exit code came from `head`.
- **Workspace folder updates** — several folders are added in a single `updateWorkspaceFolders` call (multi-select Connect), and folder renames no longer issue overlapping calls.

### Security
- **SSH config import no longer runs commands** — `Match exec` blocks (executed through a shell by the `ssh-config` library while computing host options) and `CanonicalizeHostName` (DNS lookups) are ignored with a warning.
- **PowerShell quoting** — typographic single quotes (U+2018–U+201B), which PowerShell treats like `'`, are now escaped in commands for Windows servers.
- **Importers refuse non-regular files** — device files or FIFOs (e.g. `/dev/zero`) can no longer stall an import.

## [3.5.0] - 2026-04-24

### Added
- **Live connection filtering** — the Connections view now includes a search action that opens a small search box and filters saved connections live while preserving matching folder branches.
- **Remote Bridge JSON import** — `.json` exports from Remote Bridge can now be imported back, including folders and stored secrets when present.
- **Import preview** — every import flow (PuTTY, WinSCP, FileZilla, SSH config, sshfs, Total Commander, Remote Bridge JSON) now opens a preview where you can review and uncheck individual entries before they are written. Duplicates (same protocol/host/port/user as an existing connection) are flagged and unchecked by default but can be re-checked to import anyway.
- **Recent connections in the status-bar Quick Pick** — the status-bar Quick Pick now groups entries into *Connected*, *Recent* (last 5 successfully connected, machine-local, not synced) and *All*. Recency is tracked in `globalState` and is intentionally excluded from the encrypted sync blob.
- **Watcher backoff for very large directories** — the file watcher now skips polling cycles for directories whose listing exceeds `remoteBridge.watch.largeDirThreshold` (default 1000 entries) and emits a one-time warning per watcher instead of pounding the server every poll interval.

### Security
- **PBKDF2 iterations raised to 600 000** — encryption of the connection store now uses 600 000 PBKDF2-SHA512 iterations (OWASP 2023 baseline). Existing stores encrypted with the previous 100 000-iteration parameter continue to decrypt and are silently re-encrypted with the new parameter the next time the store is saved. No re-entry of the master password is required.
- **Credentials are masked in performance logs** — `Authorization`, `Cookie`, password and key tokens that may appear in log payloads are redacted before being written to the *Remote Bridge* Output Channel.
- **CRLF injection guard for HTTP proxy CONNECT** — proxy username and password are stripped of `\r`, `\n` and `\0` before the Basic credential is built, preventing header smuggling against the upstream proxy.
- **Private key file size cap (1 MB)** — SSH private keys loaded from disk (main connection and jump host) are now rejected if larger than 1 MB to prevent accidental loading of arbitrary large files.
- **XML External Entity (XXE) defense in FileZilla import** — FileZilla import now disables XML entity processing so a malicious sitemanager file cannot trigger entity expansion.
- **Import file size caps (10 MB default, 1 MB per PuTTY session)** — importers now refuse oversized input files to bound memory usage on hostile inputs.
- **INI parser bounds** — INI-based importers (PuTTY, Total Commander) cap the number of sections, keys per section and line length to mitigate pathological inputs.
- **Grep binary-match notices are stripped from AI tool output** — `searchFiles` and `readFile` now filter `Binary file X matches` lines before returning grep output to the language model, eliminating an information-leak surface from arbitrary remote files.

### Fixed
- **FTP/FTPS Save survives server idle timeout** — when the FTP server closes the control connection unexpectedly (FIN packet after idle, broken pipe), the failing operation is now retried once on a freshly reconnected client instead of bubbling up as `Unable to write file (Error: Client is closed because Server sent FIN packet …)`. Reported in [#13](https://github.com/DavidLouda/remote-bridge/issues/13).
- **SSH/SFTP transient transport drops are retried once** — `ECONNRESET`, `EPIPE`, `Channel open failure` and similar transport-level errors mid-operation now trigger a single transparent reconnect-and-retry for user-initiated reads, writes, renames, copies and folder creates, matching the FTP behaviour above.
- **WinSCP import is now correct** — protocol detection and default ports now match WinSCP, and unsupported protocols are skipped with a warning.
- **Imported secrets are preserved in folders** — passwords and other imported credentials are no longer lost during folder mapping.
- **Manual disconnect now blocks background reconnects** — clicking Disconnect in the Remote Bridge panel keeps the session intentionally disconnected, including when remote tabs remain open or the workspace is restored, until you explicitly use Connect again.
- **FTP working directory no longer leaks across operations** — `writeFile` now restores the FTP CWD to `/` even when the upload fails, preventing subsequent operations from running in the wrong directory after a failed save.
- **FTP creates intermediate folders** — `createDirectory` now walks the path segments (mkdir -p semantics), so creating a deep folder no longer fails with "no such directory" on servers that don't auto-create parents.
- **Save into a fresh subfolder works** — when a file is saved to a path whose parent directory doesn't yet exist, the parent is created automatically (best-effort) before the upload.
- **SSH copy preserves file mode** — non-recursive copies now reconcile the destination's permission bits to match the source after copy, on servers where `cp` doesn't preserve the mode reliably.
- **SSH rename surfaces the right path on collision** — when rename fails because the target already exists, the error now references the target path rather than the source.
- **SSH writeFile no longer leaves stale chmod state** — temporary mode changes used to overcome read-only files are now tracked explicitly and only restored when actually applied.
- **Cache stays consistent after delete** — deleting a remote path now bumps the mutation version immediately, so a watcher refresh interleaved with the delete cannot re-cache the stale listing.
- **SSH error mapping is more precise** — common SSH/SFTP failures now map to more specific VS Code filesystem errors instead of generic `Unavailable` responses.
- **FTP `removeDir` errors are mapped to filesystem errors** — failures during recursive directory removal now surface as proper VS Code filesystem errors instead of raw FTP exceptions.
- **SSH connect leaks no listeners on failure** — connect-time `ready`/`error`/`keyboard-interactive` listeners are removed when the promise settles, so retried connections don't accumulate handlers.
- **FTP disconnect drains pending operations** — closing the connection now rejects queued operations with a clear "FTP connection closed" message instead of leaving callers hanging.
- **Recursive SSH delete stops at symlinks** — symlinks are unlinked rather than traversed, and a depth cap (32) protects against pathological symlink cycles on misbehaving servers.
- **AI tools validate line numbers and time out long commands** — invalid line-number inputs are rejected early and long remote exec calls now time out instead of hanging indefinitely.
- **Search is bounded** — the FTP recursive search fallback is now bounded by depth and directory count, skips symlinks, and treats overly long regex input as literal text.
- **Search truncation is now reported to the AI** — when FTP recursive search hits its safety limits, the response now includes an explicit `⚠️ Search truncated` warning instead of looking complete.
- **Connection form validates input** — protocol must be `ssh`/`sftp`/`ftp`/`ftps`; host strings have control characters stripped; ports are clamped to `1-65535`; keepalive interval is clamped to `0-86400` s; proxy and jump-host fields are validated symmetrically.
- **Tree-view drag-and-drop validates IDs** — drop payloads referencing connections or folders that no longer exist (race with delete) are rejected instead of silently corrupting the store.
- **Markdown injection in tooltips is escaped** — connection name, host, username and remote path values rendered into hover tooltips are now Markdown-escaped, so a maliciously named connection cannot inject formatting or links.
- **Quick Pick labels are sanitized** — codicon syntax (`$(name)`) in user-controlled connection fields is neutralised before rendering in the status-bar Quick Pick.
- **Status-bar action errors are surfaced** — failures from `executeCommand` triggered through the status bar are caught and shown as a localized notification instead of disappearing as silent extension-host rejections.
- **Connection form message handler validates payloads** — the webview now ignores `postMessage` payloads that are not plain objects with a string `type`.
- **Saved workspace JSON is validated before use** — invalid workspace folder lists and non-string `uri` entries are rejected defensively instead of being trusted.
- **SSH terminal cleans up listeners** — closing an SSH terminal now removes all stream listeners before ending the channel and guards `setWindow` with a runtime feature check.
- **Sync service stops the push debounce on dispose** — disposing the sync service now also cancels the pending debounced push.
- **Connection pool refuses use after dispose** — `getAdapter` throws immediately on a disposed pool instead of starting new connections during shutdown; idle-disconnect failures are logged.
- **Extension `deactivate` tears down services in order** — shutdown disposal is now ordered and guarded so one cleanup failure cannot block the rest.
- **Daily and manual backups are written atomically** — backup files are now written to a sibling temp file and renamed into place, and concurrent backup writes are serialized through an internal mutex.
- **Backups are flushed on extension shutdown** — `deactivate()` now waits briefly for pending backup writes to finish, reducing the chance of partial writes on a fast quit.
- **Cross-device merge breaks parent-folder cycles** — when sync picks a remote folder version that would create an `A→B→A` parent loop, the cycle is detected during merge and the offending `parentId` is cleared.
- **Importer key-path normalization** — PuTTY/SSH-config private key paths are stripped of surrounding quotes and `~/` is expanded; keys outside the user's home directory raise a warning (PuTTY) or error (SSH config).

## [3.4.3] - 2026-04-18

### Fixed
- **FTP/FTPS folder deletion is more reliable** — deleting folders from the Explorer now uses the parent directory listing as the primary source of file type detection during delete operations, avoiding servers that incorrectly accept `SIZE` on directories and then fail with `550 Could not remove file: Is a directory`.

## [3.4.2] - 2026-04-18

### Added
- **SSH/SFTP Remote Path detection** — the connection form now includes a Detect button next to Remote Path that resolves the accessible login directory automatically for SSH/SFTP connections. The detection prefers the SFTP session's current directory and falls back to shell-based discovery only when needed.

## [3.4.1] - 2026-04-17

### Fixed
- **FTP Explorer now prioritizes user browsing over background traffic** — FTP queueing now distinguishes user reads from probe and watch activity, so folder expansion is less likely to wait behind background listings.
- **FTP startup probe bootstrap is less intrusive** — root preload for probe-path inference now runs through a dedicated low-priority path instead of competing with normal Explorer browsing.
- **FTP/FTPS idle sessions stay alive more reliably** — the existing per-connection `keepaliveInterval` setting now also drives FTP `NOOP` keepalive, reducing unnecessary reconnects after short idle periods.
- **FTP passive transfers are more robust behind NAT and misconfigured servers** — the transfer strategy is cached per connection and passive-mode host selection now falls back to the control host when the server returns an unusable PASV address.

## [3.4.0] - 2026-04-16

### Added
- **Debug mode** — new `remoteBridge.debug` setting (default: `false`). When enabled, the extension writes detailed performance, sync, and connection logs to the *Remote Bridge* Output Channel. FTP/FTPS connections additionally log the full FTP protocol dialogue. Useful for diagnosing connection issues, cache behaviour, and file system provider performance.

### Fixed
- **AI search now uses extended regular expressions** — `remoteSearch` grep commands switched from BRE to ERE (`grep -E`), so patterns with `|`, `(`, `)` work as expected. Previously, the AI agent's regex patterns (e.g. alternation with `|` or escaped parentheses) caused `grep: Unmatched ( or \(` errors on the server, forcing the agent to fall back to slower plain-text searches.

## [3.3.1] - 2026-04-04

### Fixed
- **Explorer folder expansion is faster** — watched folders now refresh the in-memory listing cache, so reopening them avoids an unnecessary extra roundtrip.
- **FTP file and directory operations are more reliable** — `stat`, `mkdir`, and existence checks no longer change the FTP working directory, preventing stale state that could cause timeouts, "file already exists" errors, or server disconnects.
- **FTP startup is faster after reopening a workspace** — opening the FTP root skips a redundant probe, and auto-reconnected workspaces now prewarm the root listing cache.

## [3.3.0] - 2026-04-02

### Added
- **Per-connection default permissions for new files and directories** — the connection form now includes a permission matrix for newly created files and directories. Leave all boxes unchecked to keep the server default (`umask`); otherwise the selected Unix mode is applied on create for SSH/SFTP and FTP/FTPS connections.

### Fixed
- **Copy now preserves permissions** — duplicating files and directories through the VS Code file system provider now keeps the source mode instead of falling back to the server default. SSH/SFTP uses native remote copy, FTP/FTPS performs a recursive copy and reapplies source permissions.
- **Configured permission defaults can now be cleared when editing a connection** — removing all permission checkboxes correctly resets the stored per-connection default instead of silently keeping the previous mode.

## [3.2.0] - 2026-03-31

### Added
- **Jump Host (ProxyJump) support** *(Beta — currently under testing)* — connect to servers that are only accessible through a bastion / jump host using standard SSH port forwarding. Configure per connection in **Advanced → Use Jump Host (ProxyJump)**. Supported authentication methods on the jump host: Password, Private Key, SSH Agent. Jump host passwords and passphrases are stored in VS Code SecretStorage. Mutually exclusive with Proxy.
- **SSH Config import — ProxyJump** — importing `~/.ssh/config` entries with `ProxyJump` now maps them to a Jump Host configuration automatically (first hop only for multi-hop chains).

## [3.1.1] - 2026-03-31

### Fixed
- **False-positive dangerous-command block** — shell comment lines (lines starting with `#`) are now stripped before checking commands against the dangerous-keyword list. Previously a multi-line script whose comment contained words like `reboot` or `shutdown` (e.g. `# Device needs reboot to apply firmware`) was incorrectly blocked, even though the actual command (e.g. `sed -n '…p' /file.py`) was completely harmless.
- **Full SSH Access — agent mode awareness** — the AI agent now receives a note in `remoteRun` results indicating that Full SSH Access is active, so it no longer self-limits write/read commands based on static assumptions. `remoteRead` and `remoteSearch` tool descriptions clarified to mention Full SSH Access path bypass. "Path outside workspace root" errors now include a hint about enabling Full SSH Access.
- **Agent skill — `remote-bridge://` URI guidance** — the skill now explicitly instructs the agent to use `remote-bridge://` URIs when creating or editing files, preventing accidental creation of local files instead of remote ones.

## [3.1.0] - 2026-03-20

### Added
- **Full SSH Access per connection** — new per-connection option in the Advanced section of the connection form (SSH/SFTP only). When enabled, the AI agent (`@bridge`) can read, search, and run commands anywhere on the server — not just within the configured workspace root. Enables server administration tasks such as installing packages (`apt install`, `composer`, `npm`), editing system configuration files (`/etc/nginx/nginx.conf`, `/etc/cron.d/…`), managing services, and inspecting logs outside the project directory. Destructive commands (`halt`, `shutdown`, `reboot`, `rm -rf /`, `mkfs`, `dd`, fork bombs, `iptables -F`) remain blocked regardless of this setting.
- **Temporary Write Permission** — new opt-in setting `remoteBridge.files.temporaryWritePermission` (default `false`). When enabled, saving a read-only remote file (owner-write bit not set) automatically and temporarily elevates permissions (`chmod u+w`) before the write and restores the original mode in a `finally` block afterward — even if the write fails. Supported for SSH/SFTP (via SFTP `chmod`) and FTP/FTPS (via `SITE CHMOD`). On FTP servers that do not support `SITE CHMOD`, a clear error is shown instead of silently failing. The `writeAppend` shell helper gains the same guard for SSH connections.

## [3.0.0] - 2026-03-17

After two releases of growing the AI toolset to 15 dedicated tools, it became clear that more tools is not always better — the agent would get tangled choosing between them and occasionally fight the extension's own safety rails. Version 3.0 strips it back to three universal, always-on tools and enforces what the agent should and should not do at the code level.

### Added
- **Proxy support** — SOCKS4, SOCKS5, and HTTP CONNECT proxy for SSH/SFTP and FTP/FTPS connections. Configure per connection in the connection form. Passwords stored in VS Code SecretStorage. Note: for FTP/FTPS, only the control connection is tunnelled through HTTP CONNECT proxy; SOCKS4/5 works fully for both.
- **Change Permissions** — right-click any file or folder → **Change Permissions** to set Unix permissions in octal (e.g. `755`). Current mode is pre-filled and shown in symbolic notation (e.g. `rw-r--r--`). Supports SSH/SFTP and FTP/FTPS. Also available via the Command Palette.
- **Dangerous command protection** — `#remoteRun` hard-blocks destructive commands (`halt`, `shutdown`, `reboot`, `rm -rf /`, `mkfs`, `dd`, fork bombs, `iptables -F` and others) before they reach the server.
- **Read/search command redirection** — `#remoteRun` blocks `grep`, `cat`, `head`, `tail`, `find` and similar, directing the agent to `#remoteRead` / `#remoteSearch` instead.
- **Agent skill** — built-in orchestration skill teaches the model when and how to use each tool correctly.
- **`#remoteRead` improvements** — new `maxResults` parameter (default: 50); large files show a 50-line preview with an explicit prompt to use `search` instead of falling back to grep via `#remoteRun`.

### Changed
- **AI toolset reduced from 15 to 3** — only `#remoteRead`, `#remoteSearch`, and `#remoteRun` remain, all always-on. `remoteBridge.ai.enabled` removed. `#remoteSearch` now covers both content search (grep) and file-name search (find). Active connection is auto-detected — `#remoteConnections` removed.
- **Chat participant renamed `@remote` → `@bridge`** — eliminates the VS Code reserved-name warning.

### Fixed
- **Shell injection removed** — unused MySQL helper functions deleted; one of them (`mysqlExecInline`) contained a SQL injection vulnerability (SQL interpolated into an unquoted bash string).
- **Path validation hardened** — `file:///` check made case-insensitive; Windows UNC paths blocked; control characters in paths rejected.
- **Shell escaping** — single quotes in grep patterns and file globs now properly escaped; `find` grouping operators fixed; numeric parameters (`maxResults`, `contextLines`) clamped to prevent negative values producing invalid shell syntax.
- **Glob correctness** — `*` no longer crosses directory separators; `[!pattern]` negation now correctly produces `[^pattern]`.
- **`excludePattern` in content search** — previously ignored in `#remoteSearch` grep mode; now maps to `--exclude-dir` / `-Exclude` on all platforms.
- **Blocked commands skip confirmation** — commands matching a blocking rule are rejected before the "Execute on server?" dialog is shown. `dd of=` (disk write) added to the block list alongside `dd if=`.
- **SSH keepalive `0` now correctly disables keepalive** — previously `keepaliveInterval: 0` was coerced to the default `10000 ms` due to a falsy `||` fallback.
- **Redundant SSH connection timeout removed** — the manual `setTimeout` safety wrapper inside the SSH connect promise duplicated `ssh2`'s own `readyTimeout: 30000` and could in rare cases produce a confusing second error after the library had already rejected the promise.

## [2.0.0] - 2026-03-11

### Added
- **Encrypted local backups** — the connection store is automatically backed up on every save when master password encryption is active (AES-256-GCM, same encryption as the live store; never synced). Retention: 7 daily + 4 weekly backups in VS Code's local global storage. New `Remote Bridge: Create Backup` command for on-demand backups and `Remote Bridge: Restore from Backup` (Command Palette or `⋯` overflow menu) to restore a selected backup by date and type; prompts for the old password if the backup was created with a different one.
- **Export Connections** — new `Remote Bridge: Export Connections` command (Command Palette or `⋯` overflow menu). Two formats: **JSON** (all connections and folder structure; optionally includes passwords with a security warning) or **SSH Config** (SSH/SFTP only; FTP/FTPS connections are skipped with a count in the result).
- **Configurable TLS certificate verification for FTPS** — new `Allow self-signed TLS certificates` checkbox in the connection form for FTP/FTPS connections. Default is full TLS verification — a security improvement over the previous behaviour where verification was always disabled. Enable only for servers with self-signed or invalid certificates; existing FTPS connections that relied on this must be edited to opt in.
- **Getting Started walkthrough** — a new interactive walkthrough (Command Palette → *Get Started*) guides new users through adding their first connection, setting up master password encryption, enabling cross-device sync, and importing from other SSH clients.
- **Master password onboarding hint** — after adding the very first connection without master password encryption active, a one-time notification suggests enabling it and explains the benefits (AES-256-GCM encryption, automatic backups, cross-device sync).
- **Master password UX** — the overflow menu and Command Palette now show `Set Master Password` only when encryption is off and `Change Master Password` only when it is on. Two new commands: `Lock Connections` (clears the decryption key from memory) and `Unlock Connections` (prompts for the master password). When connections are locked, the panel shows a *Connections are locked* message with an inline Unlock link instead of the empty-state UI.
- *(Beta)* **Connection sync** — new `remoteBridge.security.syncConnections` setting (default: `false`) bundles the encrypted store into VS Code Settings Sync so connections (including passwords) synchronize across devices. Requires master password; the same password must be used on every device. Connections are merged by timestamp (newer edit wins; local wins on tie); deletions are tracked as tombstones for 30 days. New `Remote Bridge: Sync Connections Now` command for a manual reload. On a fresh install, *Set Master Password* detects synced data and redirects to an unlock prompt rather than creating a new incompatible key; if a store encrypted with a different password arrives, the extension immediately prompts to unlock with the new one. The store is never overwritten with an empty result during transient decryption failures.

### Fixed
- **File permissions reset on save** — reported by [@dimuchios84](https://github.com/dimuchios84). SFTP's `createWriteStream()` and FTP's `uploadFrom()` do not preserve existing file permissions — files with stricter modes (e.g. 644) were reset to the server's default (typically 666) on every write. The adapter now reads the current mode before writing and restores it afterward: SFTP uses the `mode` option on `createWriteStream()`; FTP issues `SITE CHMOD` after upload (silently ignored if the server does not support it). New files are unaffected. Fix applies to both editor saves and AI tool operations.
- **File permissions reset on partial edit (macOS servers)** — insert, replace, and delete line operations on macOS remote servers did not restore the original permissions after the in-place rewrite (BSD `chmod` does not support `--reference`). The macOS shell commands now save the mode with `stat -f '%Lp'` before the operation and restore it with `chmod` afterward.

## [1.1.1] - 2026-03-09

### Fixed
- **Auto-port on protocol change** — switching the protocol in the connection form now automatically updates the port to its default value (SSH/SFTP → 22, FTP → 21, FTPS → 990) when adding a new connection. Manually entered ports are still preserved. Editing an existing connection also keeps the saved port unchanged.

## [1.1.0] - 2026-03-09

In practice, the dedicated AI tools (readFile, writeFile, searchFiles…) turned out to complicate the agent's work more than they helped — the agent would get stuck trying to use them even when a simple SSH command would be faster and more reliable. Starting with this version, AI tools are **disabled by default**. The agent still has full access via `runCommand` and `listConnections` and can call `cat`, `grep`, `sed`, `find`, `mysql`, and anything else over SSH — and it does so surprisingly well. If you prefer the dedicated tool approach, you can re-enable them in settings (`remoteBridge.ai.enabled`).

### Changed
- **AI tools disabled by default** — new `remoteBridge.ai.enabled` setting (default: `false`). 15 dedicated AI tools (file operations, database, search) are now opt-in. Without them the agent accesses servers through `runCommand` using native SSH commands, which in practice produces more reliable results. Enable in settings if you prefer the dedicated tool approach.
- `connectionName` is now auto-detected from the single active connection — no longer required on any tool

### Added
- **Import from FileZilla** — reads `sitemanager.xml` (auto-detected on Windows, Linux, and macOS); supports FTP, SFTP, and FTPS; decodes Base64-stored passwords; skips master-password-encrypted (`encoding="crypt"`) passwords with a warning; preserves Site Manager folder hierarchy
- **Import from PuTTY** — reads sessions from the Windows registry (`HKCU\Software\SimonTatham\PuTTY\Sessions`) on Windows and from `~/.putty/sessions/` on Linux/macOS; SSH only (telnet/serial/raw skipped with a warning); auth method inferred from `PublicKeyFile` and `AgentFwd` fields; private key path preserved
- **Import from Total Commander** — reads the built-in FTP plugin config `wcx_ftp.ini` from `%APPDATA%\GHISLER\`; supports FTP and FTPS; port parsed from the `host:port` field; passwords de-obfuscated (XOR cipher with `user@host` key)
- **File decorations in Explorer** — when AI tools are enabled, file changes made by the agent are tracked with colored badges in the VS Code Explorer:
  - **M** (yellow) — modified/edited
  - **A** (green) — added/created
  - **R** (teal) — renamed or moved
  - **D** (red) — deleted
  Badges propagate to parent folders for M/A changes so you can see at a glance which directory subtrees were affected. Tooltips are fully localized.
- **`getChangedFiles` LM tool** (`#remoteChanges`) — returns a badge-annotated list of all files changed during the current session (`[M]`, `[A]`, `[R]`, `[D]` with connection ID and path); designed for producing a change summary before finishing a task
- **`clearDecorations` LM tool** + **`remoteBridge.clearDecorations` command** — reset session change tracking and remove all Explorer badges
- **`writeFile` improvements** — `search`/replace mode (find and replace first occurrence, returns surrounding context for verification); `replaceAll` to replace all occurrences; `insertPosition` (`before`/`after`) to insert content relative to existing text without removing it; `append` mode to add content at end of file server-side
- **MySQL tools** — optional `user`, `password`, and `host` parameters on all three MySQL tools; passwords passed securely via `MYSQL_PWD` environment variable (hidden from process list)
- Shared `iniParser` utility extracted from the WinSCP importer — now used by the PuTTY and Total Commander importers

## [1.0.1] - 2026-03-04

### Fixed
- Test Connection button now correctly uses stored credentials when editing an existing connection
- Localized "Testing…" label in the connection form
- Corrected repository URL in package metadata

### Changed
- Added overview table to README for quick feature reference
- Added `THIRD-PARTY-LICENSES.md` with full license texts of production dependencies
- Updated copyright year to 2026

## [1.0.0] - 2026-03-03

Initial public release.

### Added
- Multi-protocol remote file system access: SSH, SFTP, FTP, FTPS
- Native VS Code workspace folder integration with auto-reconnect
- Interactive SSH terminal with full PTY support
- Connection manager with folders, drag & drop, multi-select, duplicate, and import (SSH config, WinSCP, SSH FS)
- Passwords and passphrases stored securely in VS Code SecretStorage
- Optional AES-256-GCM master password with auto-lock
- MySQL/MariaDB integration via SSH (query, modify, schema browser)
- GitHub Copilot chat participant `@bridge` with 15 LM tools for file operations, commands, and SQL
- Per-connection OS setting (Linux, macOS, Windows/PowerShell)
- File and directory listing cache with configurable TTL
- Connection pooling with idle timeout
- Localization in 12 languages: English, Czech, German, French, Spanish, Polish, Hungarian, Slovak, Ukrainian, Chinese (Simplified), Korean, Japanese

### Fixed
- Test Connection button now correctly falls back to SecretStorage when password/passphrase fields are empty (editing existing connections)
