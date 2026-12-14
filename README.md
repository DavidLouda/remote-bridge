# Remote Bridge

[![Visual Studio Marketplace](https://img.shields.io/visual-studio-marketplace/v/DavidLouda.remote-bridge?label=VS%20Marketplace)](https://marketplace.visualstudio.com/items?itemName=DavidLouda.remote-bridge)
[![License: MIT](https://img.shields.io/badge/License-MIT-blue.svg)](LICENSE)

Work with remote file systems over **SSH**, **SFTP**, **FTP**, and **FTPS** directly in VS Code — as if they were local.

![Remote Bridge](https://raw.githubusercontent.com/DavidLouda/remote-bridge/master/resources/Info.jpg)

## Overview

| | |
|---|---|
| **Protocols** | SSH, SFTP, FTP, FTPS |
| **Auth** | Password, private key (PPK/PEM), SSH agent, FTPS/TLS |
| **Proxy** | SOCKS4, SOCKS5, HTTP CONNECT — per-connection, credentials in SecretStorage |
| **Jump Host (Beta)** | SSH ProxyJump / bastion host — per-connection, supports Password / Private Key / SSH Agent auth |
| **File system** | Native VS Code Explorer integration — open remote folders as workspace folders, or add them to your current workspace |
| **Remote search** | Server-side full-text search (ripgrep or grep over SSH) with streamed results — no need to browse or cache folders first |
| **Terminal** | Interactive SSH shell with full PTY and window resize support |
| **Connection manager** | Folders, drag & drop, multi-select, duplicate, import preview with per-entry selection, import from Remote Bridge JSON / `~/.ssh/config` / WinSCP / SSH FS / FileZilla / PuTTY / Total Commander, export to JSON / SSH Config |
| **Security** | Passwords in VS Code SecretStorage; optional AES-256-GCM master password encryption; optional cross-device sync via VS Code Settings Sync |
| **AI (Copilot)** | `@bridge` chat participant + 3 built-in tools (`#remoteRun`, `#remoteRead`, `#remoteSearch`); opt-in **Full SSH Access** mode per connection for server administration |
| **Multi-OS** | Per-connection OS setting — Linux, macOS, illumos, Windows (PowerShell) |
| **Localization** | 12 languages: EN, CS, DE, FR, ES, PL, HU, SK, UK, ZH-CN, KO, JA |

## Features

### 🔌 Multi-Protocol Support
- **SSH / SFTP** — Full file system access, terminal, and command execution via `ssh2`
- **FTP / FTPS** — Secure and plain FTP file browsing and transfers via `basic-ftp`

### 🖥️ Multi-OS Support
- Each connection has an **Operating System** setting — **Linux** (default), **macOS**, **illumos**, or **Windows**
- All shell commands (`stat`, `grep`, `find`, `cp`, `rm`, file read/write, MySQL…) are automatically adapted to the target OS
- Linux, macOS & illumos use POSIX tools; Windows uses PowerShell equivalents (`Get-ChildItem`, `Select-String`, `Copy-Item`, etc.). illumos uses its native (non-GNU) `grep`/`cp`/`chmod`, so long-option forms are avoided there.
- Centralized in a single `shellCommands` module — easy to extend

### 📂 Native VS Code Integration
- Open remote directories as **workspace folders** — use the built-in Explorer, Search, and Editor
- Connecting to a server automatically creates a named **`.code-workspace` file** and opens it — the window title shows the server hostname (e.g. `example.com (Workspace)`)
- Or use **Add to Current Workspace** to add the server's folder next to the folders you already have open (several websites in one workspace, like SSH FS) — set `remoteBridge.workspace.connectBehavior` to `addToCurrentWorkspace` to make it the default for **Connect**
- When VS Code reopens the workspace file, **auto-reconnect** re-establishes the connection transparently
- `FileSystemProvider` on the `remote-bridge://` scheme — transparent to all VS Code features
- File content and directory listing **cache** with configurable TTL
- **Connection pooling** with idle timeout for optimal performance

### 🔎 Remote Search
- **Search Remote Files** runs the search **on the server** — `rg` (ripgrep) when installed, otherwise `grep` — so it is fast even for folders that were never opened or cached
- Results stream into the **Remote Search** view, grouped by file with highlighted matches; click a line to open the file at the match
- Match case, regular expression and whole word toggles; include/exclude globs such as `*.yml, src/**, !vendor/**`; `files.exclude`, `search.exclude` and `search.useIgnoreFiles` are honoured
- Start it from the Command Palette, the Remote Search view, a connection's context menu, or right-click a remote folder in the Explorer → **Search in Remote Folder (Server-Side)**
- Cancelling stops the process on the server. FTP, SFTP-only servers (no shell) and Windows servers fall back to VS Code's built-in search

### 🗂 Connection Manager
- Organize connections into **folders** with drag-and-drop support
- **Multi-select** connections for bulk **delete** or **Move to Folder**
- **Duplicate**, **edit**, and **delete** connections from the sidebar
- **Import** from:
  - Remote Bridge JSON export
  - `~/.ssh/config` (including `Include` directives)
  - WinSCP (including encrypted passwords with master password)
  - SSH FS VS Code extension
  - FileZilla Site Manager (FTP, SFTP, FTPS; Base64 passwords decoded)
  - PuTTY (Windows registry or `~/.putty/sessions/`; SSH only)
  - Total Commander FTP plugin (`wcx_ftp.ini`; FTP and FTPS)
- Every importer opens a **preview** where you can review and uncheck individual entries before anything is written. Duplicate targets are flagged and unchecked by default.
- **Export** to JSON (all connections, re-importable; optional password inclusion) or SSH Config (SSH/SFTP connections)
- **Open from a link or script** — `vscode://DavidLouda.remote-bridge/open?connection=<name>&path=<path>` opens a saved connection, folder or file (see [Opening Connections from Links and Scripts](#opening-connections-from-links-and-scripts))

### 🔐 Security
- Individual passwords stored securely in **VS Code SecretStorage**
- Optional **master password** to encrypt the entire connection store (AES-256-GCM + PBKDF2)
- Optional **connection sync** — sync encrypted connections (including passwords) across devices via VS Code Settings Sync (requires master password)
- Automatic **daily encrypted backups** — stored locally, never synced, with 7-day / 4-week retention
- **Proxy support** — route connections through a SOCKS4, SOCKS5, or HTTP CONNECT proxy, configured per connection. Proxy credentials stored in VS Code SecretStorage alongside other secrets.

### 🪵 Diagnostics
- Optional **debug mode** — enable `remoteBridge.debug` to log performance timing, sync events, cache diagnostics, connection-pool activity, and FTP protocol dialogue to the **Remote Bridge** Output Channel.

### 🖥️ SSH Terminal
- Open an **interactive SSH shell** directly in the VS Code integrated terminal
- Full PTY support with window resizing

### 🤖 AI Integration (GitHub Copilot)

Chat participant `@bridge` with commands:
- `/connect` — Connect to a server
- `/ls` — List remote files
- `/status` — Show connection status

**Tools (always-on, no configuration required):**

| Tool | Reference | Description |
|------|-----------|-------------|
| Run Remote Command | `#remoteRun` | Execute shell commands on remote servers (SSH only) |
| Read Remote File | `#remoteRead` | Read file contents with efficient partial reads (line range, tail, search/grep within file with regex) |
| Search / Find | `#remoteSearch` | Search file contents (grep) or find files by name (glob) — works on SSH and FTP |

**Built-in safety rails:**
- **Dangerous commands blocked** — `halt`, `shutdown`, `reboot`, `rm -rf /`, `mkfs`, `dd`, fork bombs and similar are rejected with a message asking the user to run them manually.
- **Read/search commands redirected** — `grep`, `cat`, `head`, `tail`, `find` and similar are blocked and the agent is directed to use `#remoteRead` / `#remoteSearch` instead.
- **SSH write commands blocked** — `echo >`, `sed -i`, `tee`, `python3 -c` are blocked; file editing uses VS Code's native tools on `remote-bridge://` workspace files.

**Full SSH Access mode** (opt-in per connection): when enabled in the connection's Advanced settings, the agent can read, search, and write using direct shell commands anywhere on the server. Destructive commands are filtered on a best-effort basis and every command still asks for confirmation. Intended for server administration tasks where the workspace-only restriction would be too limiting.

> **Note:** All Remote Bridge tools are available **only in Agent mode**, the Copilot mode where the model autonomously executes multi-step tasks. In Ask, Edit, and Plan modes the tools are not invoked and will not appear. The `@bridge` chat participant and its commands (`/connect`, `/ls`, `/status`) work in any chat mode.

> **Editing remote files:** Open them via the Explorer and use VS Code's built-in file editing tools on `remote-bridge://` workspace files — the same as editing any local file.

### 🌐 Localization

Fully localized in 12 languages:

| Language | Code |
|----------|------|
| English | `en` (default) |
| Czech | `cs` |
| German | `de` |
| French | `fr` |
| Spanish | `es` |
| Polish | `pl` |
| Hungarian | `hu` |
| Slovak | `sk` |
| Ukrainian | `uk` |
| Chinese (Simplified) | `zh-cn` |
| Korean | `ko` |
| Japanese | `ja` |

VS Code automatically selects the localization matching your display language.

## Requirements

- **VS Code** `1.95.0` or later
- For SSH/SFTP connections: an accessible SSH server
- For FTP/FTPS: an accessible FTP server

## Installation

### From Marketplace
Search for **"Remote Bridge"** in the VS Code Extensions view (`Ctrl+Shift+X`).

### From VSIX
```bash
code --install-extension remote-bridge-<version>.vsix
```

## Quick Start

1. Open the command palette (`Ctrl+Shift+P`) → type **"Remote Bridge: Add Connection"**
2. Fill in the connection details — see [Connection Form](#connection-form) below
3. Open the command palette → **"Remote Bridge: Show Connections"** to open the sidebar
4. Click **Connect** — the remote directory opens as a named workspace and the server name appears in the status bar
5. If you connected over SSH or SFTP, right-click → **Open SSH Terminal** for an interactive shell

> **Tip:** If your activity bar is visible (left edge of VS Code), you'll also see a **Remote Bridge** icon there for quick access to the sidebar.

## Usage Guide

### Connection Form

When adding or editing a connection, you'll see a form with these sections:

![New Connection Form](https://raw.githubusercontent.com/DavidLouda/remote-bridge/master/resources/screen_new_connection.png)

**Basic Settings:**
| Field | Description |
|-------|-------------|
| Connection Name | A friendly name for your connection |
| Protocol | `SSH`, `SFTP`, `FTP`, or `FTPS` |
| Host | Hostname or IP address of the server |
| Port | Port number (auto-filled when switching protocol: SSH/SFTP → 22, FTP → 21, FTPS → 990) |
| Username | Your login username |
| Remote Path | Starting directory on the server (default: `/`). For SSH/SFTP, use **Detect** to auto-fill the accessible home/login directory when needed. |
| Operating System | Target OS — `Linux`, `macOS`, `illumos`, or `Windows` (affects shell commands) |

**Authentication:**
| Method | Description |
|--------|-------------|
| Password | Enter password manually (stored in VS Code SecretStorage) |
| Private Key | Path to your SSH private key file (with optional passphrase) |
| SSH Agent | Uses `ssh-agent` / Pageant for key management. Leave the socket field empty to use `$SSH_AUTH_SOCK`; environment variables such as `$SSH_AUTH_SOCK`, `${XDG_RUNTIME_DIR}/ssh-agent.socket` (or `%VAR%` on Windows) and a leading `~` are expanded when connecting — in agent and private key paths alike |

**Advanced (optional):**
- **Proxy** — route the connection through a SOCKS4, SOCKS5, or HTTP CONNECT proxy; set host, port, and optional credentials
- Keep-alive interval
- TLS/FTPS toggle (for FTP connections)
- **Allow self-signed TLS certificates** (FTPS only) — disables certificate verification; use only for servers with self-signed or invalid certs. The default is strict verification.
- **Jump Host (ProxyJump)** (SSH/SFTP only, Beta) — connect through a bastion / jump host using SSH port forwarding. Supports Password, Private Key, and SSH Agent authentication on the jump host. Cannot be combined with Proxy.
- **Custom SSH algorithms** (SSH/SFTP only) — for legacy servers that need key exchange, cipher, host key or MAC algorithms that are not offered by default. Uses OpenSSH syntax: `+name` adds to the defaults, `-name` removes (wildcards allowed), `^name` moves to the front, and a plain comma-separated list replaces the defaults. Example: key exchange `+diffie-hellman-group-exchange-sha1`, ciphers `+3des-cbc`. Not applied to the jump host.
- **Full SSH Access** (SSH/SFTP only) — allows the AI agent (`@bridge`) to read, search, and run commands outside the configured workspace root. Useful for server administration tasks: installing packages, editing system config files, managing services. Command filtering is best-effort and every command still asks for confirmation.
- **Default permissions** — configure per-connection Unix permissions for newly created files and directories using a checkbox matrix. Leave all boxes unchecked to use the server default (`umask`).

> **Tip:** Some shared hostings deny browsing `/` over SFTP even though login succeeds. In that case, use **Detect** next to **Remote Path** to fill the session's accessible home or login directory automatically.

> **Note:** For FTP/FTPS over an HTTP CONNECT proxy, only the control connection is tunnelled. SOCKS4/5 proxies tunnel all traffic fully.

### Sidebar Overview

The Remote Bridge sidebar has three sections:

- **Connections** — All your saved connections, optionally organized in folders
- **Active Sessions** — Currently open connections with transfer statistics
- **Remote Search** — Results of server-side searches (**Search Remote Files**)

![Connection Manager](https://raw.githubusercontent.com/DavidLouda/remote-bridge/master/resources/screen_connections.png)

**Toolbar buttons** (top of the Connections view):
| Button | Action |
|--------|--------|
| ➕ | Add Connection |
| 📁 | Add Folder |
| 🔄 | Refresh |
| 🔍 | Search saved connections and live-filter the tree |
| ⋯ (overflow menu) | Import, Export, Set/Change/Remove Master Password, Lock/Unlock Connections, Reset Forgotten Master Password (while locked), Backup/Restore |

### Working with Connections

**Right-click context menu on a connection:**

| Action | Description |
|--------|-------------|
| **Connect** | Connect and open the remote directory as a named workspace (or add it to the current one, see `remoteBridge.workspace.connectBehavior`) |
| **Add to Current Workspace** | Connect and add the remote directory to the workspace of the current window |
| **Search Remote Files** | Search file contents on the server (SSH/SFTP only) |
| **Disconnect** | Close the connection |
| **Open SSH Terminal** | Open an interactive SSH shell (SSH/SFTP only) |
| **Edit Connection** | Modify connection settings |
| **Duplicate Connection** | Create a copy of this connection |
| **Delete Connection** | Remove the connection permanently |
| **Move to Folder** | Move selected connection(s) to a folder (available on multi-select) |

> **Tip:** Hold `Ctrl`/`Cmd` or `Shift` to select multiple connections, then right-click for bulk **Delete** or **Move to Folder**.

### Browsing Remote Files

![Remote Workspace](https://raw.githubusercontent.com/DavidLouda/remote-bridge/master/resources/screen_window.png)

After clicking **Connect**, VS Code creates a named `.code-workspace` file for the server (stored in the extension's global storage directory) and reloads the window. The workspace title shows the hostname, e.g. `example.com (Workspace)`. When you reopen VS Code with this workspace, the extension automatically reconnects.

The remote server appears as a folder in VS Code's Explorer. You can:

- **Browse** directories like local files
- **Open and edit** files — changes are saved back to the server automatically
- **Create / rename / delete** files and folders via the Explorer context menu
- **Change Permissions** — right-click any file or folder → **Change Permissions** to set Unix permissions in octal format (e.g. `755`). The current mode is pre-filled and shown in symbolic notation (e.g. `rw-r--r--`). Works on SSH/SFTP and FTP/FTPS.
- **Preserve permissions on duplicate/copy** — copied remote files and folders keep the source permissions when the server/protocol supports reading and applying Unix modes.
- **Apply default permissions on create** — newly created files and directories use the per-connection defaults from the connection form when configured; otherwise the server default (`umask`) is used.
- **Temporary write permission on save** — when `remoteBridge.files.temporaryWritePermission` is enabled, saving a read-only remote file temporarily adds owner write permission and restores the original mode afterward. Supported on SSH/SFTP and FTP/FTPS.
- **Drag & drop** files (upload/download is handled transparently)
- **Search** across remote files on the server with **Search Remote Files** (see [Remote Search](#-remote-search)), or with VS Code's built-in search (`Ctrl+Shift+F`), which reads the files through the file system provider

All files are accessed via the `remote-bridge://` URI scheme, so they work seamlessly with VS Code extensions, syntax highlighting, IntelliSense, and Git diff.

### Status Bar

The Remote Bridge status bar item (bottom-left) shows:
- `$(plug) Remote Bridge` — no active connections
- `$(plug) example.com` — the name of the currently connected server
- `$(plug) server1.example.com, server2.example.com` — multiple active connections, comma-separated

Click the status bar item to open a quick-pick grouped into **Connected**, **Recent**, and **All** connections. The **Recent** group keeps the last 5 successfully connected entries on the current machine and is not synced across devices.

### SSH Terminal

Right-click a connected SSH/SFTP connection → **Open SSH Terminal** to get a full interactive shell session inside VS Code's integrated terminal. Supports:

- Full PTY with proper window resizing
- Works with `bash`, `zsh`, `fish`, and other shells
- Multiple simultaneous terminal sessions

### Using with GitHub Copilot

If you have GitHub Copilot Chat, type `@bridge` to interact with your servers:

```
@bridge /connect my-server
@bridge /ls /var/www
@bridge Show me the nginx config
@bridge Find all .log files larger than 100MB
@bridge Why is the site returning 502? Check nginx and php-fpm logs.
```

You can also reference tools directly with `#` in Copilot Chat — for example, type `#remoteRead` and Copilot will use it to read files when relevant.

The `#remoteRead` tool supports regex search within files (parameter `search`), including alternation: e.g. `search: "img|overflow|max-width"` searches for any of those patterns in a single server-side grep pass.

### Command Palette

All commands are accessible via `Ctrl+Shift+P` (or `Cmd+Shift+P` on Mac):

| Command | Description |
|---------|-------------|
| Remote Bridge: Add Connection | Open the connection form |
| Remote Bridge: Import Connections | Import from Remote Bridge JSON, SSH Config, WinSCP, SSH FS, FileZilla, PuTTY, or Total Commander |
| Remote Bridge: Export Connections | Export connections to JSON (re-importable) or SSH Config format |
| Remote Bridge: Set Master Password | Encrypt all connections with a master password (shown when encryption is off) |
| Remote Bridge: Change Master Password | Change the current master password (shown when encryption is on) |
| Remote Bridge: Remove Master Password | Decrypt and remove the master password |
| Remote Bridge: Reset Forgotten Master Password | Delete all saved connections on this device and turn the master password off (shown only while locked) |
| Remote Bridge: Lock Connections | Clear the decryption key from memory |
| Remote Bridge: Unlock Connections | Prompt for the master password to unlock the panel |
| Remote Bridge: Restore from Backup | Restore connections from an encrypted local backup |
| Remote Bridge: Create Backup | Manually create an encrypted backup of current connections |
| Remote Bridge: Show Connections | Focus the Remote Bridge sidebar |
| Remote Bridge: Search Connections | Open a small search box and live-filter the saved connections tree |
| Remote Bridge: Change Permissions | Set file or folder permissions in octal format (active when a remote file or folder is selected in the Explorer) |
| Remote Bridge: Search Remote Files | Search file contents on the server (ripgrep / grep over SSH); results appear in the **Remote Search** view |

### Opening Connections from Links and Scripts

Scripts, shortcuts and other apps can open a saved connection with a link:

| Link | What it does |
|------|--------------|
| `vscode://DavidLouda.remote-bridge/open?connection=prod` | Same as **Connect** on the connection named `prod` |
| `vscode://DavidLouda.remote-bridge/open?connection=prod&path=/etc/nginx/nginx.conf` | Connects and opens the file in an editor |
| `vscode://DavidLouda.remote-bridge/open?connection=prod&path=/var/www` | Connects and opens the folder: in the current window if it is empty, otherwise in a new window |

- `connection` is the connection's name (not case-sensitive) or its ID.
- `path` is optional. A path without a leading `/` starts at the connection's remote path.
- Percent-encode spaces and other special characters (a space is `%20`). Names and paths that contain `&` are not supported.

From the command line:

```bash
code --open-url "vscode://DavidLouda.remote-bridge/open?connection=prod&path=/var/www"
```

You can also hand the link to the system: `open "vscode://…"` on macOS, `Start-Process "vscode://…"` in PowerShell, `xdg-open "vscode://…"` on Linux. VS Code Insiders uses `vscode-insiders://`.

Any web page can open such a link too, so Remote Bridge always asks before it connects and shows the connection and path. VS Code itself may also ask whether Remote Bridge may open the link. With a master password, you unlock first.

## Importing Connections

All importers are accessible via: command palette → **Remote Bridge: Import Connections** (or the `⋯` overflow menu in the sidebar).

Every import flow first opens an **import preview** where you can review and uncheck individual entries. Connections that already match an existing protocol/host/port/user combination are flagged as duplicates and start unchecked by default.

### JSON (Remote Bridge)
Reads `.json` files previously exported by **Remote Bridge: Export Connections**. Folder hierarchy is restored automatically. If the export included secrets, connection passwords, key passphrases, and proxy passwords are restored as well.

### SSH Config
Reads `~/.ssh/config` and imports one connection per named `Host` block (wildcard-only blocks such as `Host *` are applied as defaults). `Include` directives are followed — relative paths resolve against `~/.ssh`, wildcards are expanded, and nesting is limited to 16 levels. `IdentityFile`, `IdentityAgent`, `ProxyJump` (first hop; aliases are resolved against the same config) and `KexAlgorithms` / `Ciphers` / `HostKeyAlgorithms` / `MACs` are mapped. For safety, `Match exec` blocks and `CanonicalizeHostName` are ignored — they would run commands or DNS lookups during the import.

### WinSCP
Reads `WinSCP.ini` (auto-detected at `%APPDATA%\WinSCP.ini` or manually selected). Supports master-password-protected configurations.

### SSH FS
Reads settings from the [SSH FS](https://marketplace.visualstudio.com/items?itemName=Kelvin.vscode-sshfs) extension.

### FileZilla
Reads `sitemanager.xml` (auto-detected at `%APPDATA%\FileZilla\sitemanager.xml` on Windows, `~/.config/filezilla/sitemanager.xml` on Linux/macOS). Imports FTP, SFTP, and FTPS connections. Passwords stored as Base64 are decoded automatically. Passwords encrypted with a FileZilla master password (`encoding="crypt"`) cannot be decrypted and are skipped with a warning. Folder groups from the Site Manager are preserved.

### PuTTY
On Windows, reads sessions from the registry (`HKCU\Software\SimonTatham\PuTTY\Sessions`). On Linux/macOS, reads session files from `~/.putty/sessions/`. Only SSH sessions are imported; other protocols (Telnet, Serial, Raw) are skipped with a warning. The private key path is preserved where set. PuTTY does not store passwords — you will need to enter them after import.

### Total Commander
Reads the built-in FTP plugin configuration from `%APPDATA%\GHISLER\wcx_ftp.ini` (Windows only, or manually selected). Imports FTP and FTPS connections. Passwords are de-obfuscated automatically (XOR cipher — note: this is obfuscation, not encryption).

## Exporting Connections

Command Palette → **Remote Bridge: Export Connections** (or the `⋯` overflow menu in the sidebar).

Choose the export format:

### JSON (Remote Bridge)
Exports all connections and folder structure to a `.json` file that can be re-imported into Remote Bridge. You will be asked whether to include passwords — if included, they are stored as plain text in the file, so keep it secure.

### SSH Config
Exports SSH and SFTP connections to a standard `~/.ssh/config`-compatible file, including `ProxyJump` and custom algorithms. FTP/FTPS connections are automatically skipped (they are not supported by the SSH Config format). The output can be appended to or used as your SSH config file.

## Master Password

You can encrypt all stored connections with a master password:

1. Command Palette → **Remote Bridge: Set Master Password**
2. Enter a password (minimum 8 characters)
3. Your connections are now encrypted with AES-256-GCM

Once encryption is active, the Command Palette and the `⋯` overflow menu show **Change Master Password** instead of Set. Changing requires the current password first, then the new password twice.

**Locking and unlocking:**  
Use **Lock Connections** to clear the decryption key from memory (connections become inaccessible until unlocked). When locked, the Connections panel shows a *Connections are locked* message with an inline **Unlock** link — click it or run **Unlock Connections** from the Command Palette to re-enter the password.

To remove encryption entirely:  
Command Palette → **Remote Bridge: Remove Master Password**

**Forgot the master password?**  
The master password is never stored, so it cannot be recovered and the encrypted connections cannot be decrypted without it. To start over, click **Reset it** under *Connections are locked*, choose **Forgot Password?** after the third wrong password, or run **Remote Bridge: Reset Forgotten Master Password**. After a confirmation, the saved connections, folders and their passwords on this device are deleted and the master password is turned off. Encrypted backups are kept: if you remember the old password later, set a master password again and run **Restore from Backup**, which asks for the backup's password. Backups keep rotating while a master password is set (see [Backups](#backups)), so restore before new daily backups replace the old ones. With connection sync on, the reset may also remove the synced connections on your other devices.

## Connection Sync

Remote Bridge can synchronize your connections — including passwords — across multiple devices using VS Code's built-in Settings Sync.

> **Requires master password.** Without it, sensitive data would travel through VS Code's sync infrastructure unencrypted. Enable master password encryption first.

**How it works:**

1. Enable **master password** (Command Palette → **Remote Bridge: Set Master Password**)
2. Enable `remoteBridge.security.syncConnections` in Settings
3. Sign into VS Code Settings Sync on all your devices
4. Set the **same master password** on every device

Your connections are encrypted with AES-256-GCM before being handed to Settings Sync. The master password itself is never synced or stored — you enter it on each device to unlock.

**Merging connections from multiple devices**

When you enable sync on a device that already has connections, Remote Bridge automatically merges them with whatever connections exist on other devices — no data is lost. The merge uses per-item timestamps and a last-write-wins rule (local wins on tie). Deletions are tracked with tombstones for 30 days so that a connection deleted on one device is not resurrected by another device's sync.

> **Note:** If your master password changes on another device, Remote Bridge detects the mismatch automatically when sync delivers the updated data and prompts you to unlock with the new password.

## Backups

Remote Bridge automatically creates an encrypted daily backup of your connections whenever the store is saved. Backups are stored locally (never synced) in VS Code's global storage and are retained for **7 days** (daily) + **4 weeks** (weekly, promoted every Monday).

Backups use the same AES-256-GCM encryption as the live store. The backup service never has access to your plaintext passwords.

**To create a manual backup:**
Command Palette → **Remote Bridge: Create Backup**

Manual backups are retained alongside automatic ones (up to 5 most recent).

**To restore a backup:**
1. Command Palette → **Remote Bridge: Restore from Backup**
2. Select a backup from the list (shown with date and type)
3. Confirm — all current connections are replaced with the backup

If the backup was created with a different master password (e.g., after a password change), you will be prompted for the old password to decrypt it.

## Configuration

| Setting | Default | Description |
|---------|---------|-------------|
| `remoteBridge.cache.ttl` | `30` | Cache TTL for file stats and directory listings (seconds) |
| `remoteBridge.cache.maxSize` | `10` | Maximum file content cache size (MB) |
| `remoteBridge.pool.idleTimeout` | `10` | Idle connection timeout (currently implemented in minutes) |
| `remoteBridge.pool.maxConnections` | `10` | Maximum concurrent connections |
| `remoteBridge.security.syncConnections` | `false` | Sync encrypted connections across devices via VS Code Settings Sync (requires master password) |
| `remoteBridge.security.hostKeyVerification` | `tofu` | SSH host key verification. `tofu` (default) remembers each server's host key silently on the first connection and refuses the connection with a warning offering **Trust New Key** if a known server later presents a different key; loopback addresses (`localhost`, `127.x.x.x`, `::1`) are not checked unless reached through a proxy. `off` disables the check (behaviour before 3.7) |
| `remoteBridge.watch.pollInterval` | `5` | File system watcher polling interval (seconds) |
| `remoteBridge.files.temporaryWritePermission` | `false` | Temporarily adds write permission to read-only remote files before saving, then restores the original permissions |
| `remoteBridge.workspace.connectBehavior` | `openRemoteBridgeWorkspace` | What **Connect** does when the window is not a Remote Bridge workspace: open a Remote Bridge workspace for the server, or `addToCurrentWorkspace` |
| `remoteBridge.search.maxResults` | `5000` | Maximum number of matches a server-side search shows before it stops |
| `remoteBridge.debug` | `false` | Enable debug logging to the **Remote Bridge** Output Channel (performance, sync, cache diagnostics, FTP protocol dialogue) |

## Architecture

```
src/
├── adapters/          # Protocol adapters (SSH, FTP)
├── chat/              # GitHub Copilot chat participant & LM tools
├── commands/          # Remote search commands
├── exporters/         # Connection exporters (JSON, SSH Config)
├── importers/         # Connection importers (SSH Config, WinSCP, SSH FS, FileZilla, PuTTY, Total Commander)
├── providers/         # FileSystemProvider, TreeView providers (connections, sessions, search results)
├── services/          # Connection manager, pool, cache, encryption
├── statusBar/         # Status bar integration
├── terminal/          # SSH terminal (PTY pseudoterminal)
├── types/             # TypeScript type definitions
├── utils/             # Shared utilities (OS-aware shell commands, URI parser, workspace file manager, WinSCP crypto, INI parser, Total Commander crypto)
├── webview/           # Connection form (webview)
└── extension.ts       # Extension entry point
```

## Development

```bash
# Install dependencies
npm install

# Build
npm run build

# Type check (esbuild does not check types; CI runs this too)
npm run typecheck

# Watch mode
npm run watch

# Package as VSIX
npm run package

# Export l10n strings
npm run l10n:export
```

## Origin Story

Once upon a time, [Kelvin Schoofs](https://github.com/SchoofsKelvin) created a wonderful extension called [SSH FS](https://github.com/SchoofsKelvin/vscode-sshfs). I liked it so much that I forked it into [SSH FS Plus](https://github.com/DavidLouda/vscode-sshfs-plus) and started adding features. Then I added more features. Then I rewrote half of it. Then I looked at the code and thought: *"You know what, let's just start from scratch."*

And so **Remote Bridge** was born — a fresh extension built from the ground up, with no legacy baggage, multi-protocol support, AI integration, and way too many shell command edge cases for three different operating systems.

I'm building this mainly for myself, because apparently that's how side projects work: you solve your own problem and accidentally write 30,000 lines of TypeScript. If you find it useful too — that's a happy accident. 🎉

## Disclaimer

Remote Bridge reads, writes, and deletes files on remote servers. While the extension is designed with care, **the author assumes no responsibility for data loss, file corruption, or any other damages** arising from its use — including but not limited to file operations performed manually, via the AI agent, or through automated workflows.

**Always maintain independent backups of your remote data before performing bulk operations, enabling AI tools, or relying on automated sync.**

This software is provided "as is" under the [MIT License](LICENSE), without warranty of any kind.

## License

[MIT](LICENSE) © David Louda

## Third-Party Licenses

See [THIRD-PARTY-LICENSES.md](THIRD-PARTY-LICENSES.md) for production dependency licenses.
