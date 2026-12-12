# basalt-connect

`basalt-connect` gives the programs on your computer a local address,
`http://127.0.0.1:18080/v1`, for the basalt server (Qwen4-35B-A3B). The server
runs behind Cloudflare Access, so you log in once with your Google account. The
login lasts about a month.

It does not contain any passwords or tokens. You get two things separately:

- permission for your Google account (the server owner adds your email);
- the basalt API key, which you keep in a private file (see section 4).

## 1. Install cloudflared

basalt-connect uses Cloudflare's `cloudflared` for the login and the connection.
Install it so it is in your PATH, or put it in the same folder as `basalt-connect`.

| Platform | Command |
|---|---|
| Windows | `winget install --id Cloudflare.cloudflared`, or download `cloudflared-windows-amd64.exe` from <https://github.com/cloudflare/cloudflared/releases/latest> and rename it to `cloudflared.exe`. On Windows on ARM, use the amd64 build. |
| macOS | `brew install cloudflared`, or download the `.tgz` from the releases page |
| Linux | the `.deb` or `.rpm` from the releases page, or the single `cloudflared-linux-<arch>` binary renamed to `cloudflared` |

You don't need a Cloudflare account.

## 2. Install basalt-connect

Pick the file for your computer, rename it to `basalt-connect` (`basalt-connect.exe`
on Windows), and put it in a folder that is in your PATH.

| Computer | File |
|---|---|
| Windows x64 / ARM | `basalt-connect-windows-amd64.exe` / `basalt-connect-windows-arm64.exe` |
| Mac with Apple Silicon / Intel | `basalt-connect-darwin-arm64` / `basalt-connect-darwin-amd64` |
| Linux x64 / ARM64 | `basalt-connect-linux-amd64` / `basalt-connect-linux-arm64` |

Check the download against `SHA256SUMS`:

- macOS / Linux: `shasum -a 256 -c SHA256SUMS --ignore-missing`
- Windows: `Get-FileHash .\basalt-connect-windows-amd64.exe` and compare the hash by eye.

The binaries are not code-signed, so the first run needs one extra step:

- **macOS** blocks downloaded binaries. Run `xattr -d com.apple.quarantine basalt-connect`,
  or right-click the file in Finder and choose Open.
- **Windows** SmartScreen may warn. Choose "More info", then "Run anyway".
- **macOS / Linux**: `chmod +x basalt-connect`.

## 3. Use it

```
basalt-connect
```

The first time, a browser opens. Log in with your Google account, and then the
forwarder runs until you press Ctrl+C. Use `http://127.0.0.1:18080/v1` with your
basalt API key from any OpenAI-compatible client.

Other commands:

| Command | What it does |
|---|---|
| `basalt-connect login` | Log in only. `--force` replaces a token that is still valid. |
| `basalt-connect start` | Run the forwarder in the background and return. |
| `basalt-connect ensure` | Same as `start`, but never opens a browser. If you need to log in, it exits with code 2. It is meant for hooks such as Claude Code's SessionStart. |
| `basalt-connect stop` | Stop the background forwarder. |
| `basalt-connect status` | Show the login expiry, the forwarder, and whether the server has loaded the model. |
| `basalt-connect logout` | Stop the forwarder and delete the local login. |
| `basalt-connect version` | Show the versions of basalt-connect and cloudflared. |

Options:

- `--port N` (or `BASALT_PORT`) uses another local port.
- `--host NAME` (or `BASALT_HOST`) uses another server.

The forwarder listens on `127.0.0.1` only. That cannot be changed, because the
port carries your login.

Exit codes:

| Code | Meaning |
|---|---|
| 0 | OK |
| 1 | Error |
| 2 | Login needed |
| 3 | Port in use |
| 4 | cloudflared not found |

The background forwarder's log is in your user cache folder: `~/.cache/basalt-connect/`
on Linux, `~/Library/Caches/basalt-connect/` on macOS, and
`%LocalAppData%\basalt-connect\` on Windows. `status` shows the exact path.

## 4. opencode

1. Save the basalt API key in a file that only you can read:
   - macOS / Linux:
     ```
     mkdir -p ~/.config/basalt-connect
     printf '%s' 'THE-KEY' > ~/.config/basalt-connect/api-key
     chmod 600 ~/.config/basalt-connect/api-key
     ```
   - Windows: create `%USERPROFILE%\.config\basalt-connect\api-key` with
     the key as its only content.
2. Copy `opencode.example.json` to `~/.config/opencode/opencode.json`, or merge
   it into the file you already have. It reads the key from that file
   (`{file:~/.config/basalt-connect/api-key}`), so the config itself contains
   no secret.
3. Start the forwarder (`basalt-connect start`) and run opencode. The model is
   `basalt/Qwen4-35B-A3B`.

The server handles one request at a time, so opencode's background requests
wait their turn.

## The login expires

The login lasts about 30 days from your Google login. When fewer than 3 days
are left, `basalt-connect` tells you the date. After it expires, run
`basalt-connect login` and log in with Google again.

`login --force` gets a new token right away, but while your browser is still
logged in to Cloudflare Access it only shows an "Approve" page, and the new token
expires at the same time as the old one. It is useful when the token file was
lost, not for extending the login.
