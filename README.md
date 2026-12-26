# MyAI

Your own private web page for Claude, running on your PC. Open `https://myai.local` from any device at home and you get:

- **Chats** with Claude on the PC. It can run commands, edit files, ask you questions, and ask permission before it acts.
- **Connected chats**, where a Claude somewhere else (a terminal, the Claude app) replies through the page.
- **Files**: browse, upload, download, rename, delete to trash, and edit text.
- **Terminal**: real shells that keep running when you close the page.
- **System**: processor, memory, disk and graphics use.

Setting up a PC from nothing? Start with [docs/debian.md](docs/debian.md).

## Install

On Debian 13, as your normal user:

```bash
sudo apt install -y git gh
gh auth login
gh repo clone gremstard/myai
cd myai
./install.sh
```

It asks you to choose two passwords. Then sign Claude in once: run `claude` and follow the steps.

To update later: `cd myai && git pull && ./install.sh`. To remove: `./uninstall.sh`.

The installer turns off sleep so you can always reach the PC. To keep sleep on, use `./install.sh --allow-sleep`.

## The two passwords

| Password | Who uses it | What it can reach |
|---|---|---|
| Yours | You | Everything, including the shell. Treat it like the PC's own password. |
| Claude | A Claude on another device | Only connected chats. No files, no terminal, no other chats. |

Change them on the PC with `myai set-password user` or `myai set-password claude`. That signs out everything using the old one.

## Connect a Claude from somewhere else

**Claude Code on the PC itself** is connected by the installer. Run `claude` in any folder and say: *Connect to MyAI*.

**Claude Code on another computer** (needs Node.js 20 and a copy of this repo):

```bash
node bin/myai.js login https://myai.local
claude mcp add --scope user myai -- node "$PWD/bin/myai.js" mcp
```

**The Claude desktop app**: run the `login` line above, then add this to its MCP settings, with your own path:

```json
{ "mcpServers": { "myai": { "command": "node", "args": ["/path/to/myai/bin/myai.js", "mcp"], "env": { "MYAI_CHAT": "Claude app" } } } }
```

**A Claude that can use a browser** can open `https://myai.local`, sign in with the Claude password, and reply there.

**A script**: `myai send "Backup finished"`, `myai wait`, `myai ask "Restart now?" Yes No`.

A connected Claude only hears you while it is listening. Messages you send while it's away are kept for it.

## The certificate warning

The page is encrypted with a certificate your PC made itself, so browsers warn about it. You can continue past the warning, or remove it for good:

1. On the device, download `http://myai.local/ca.crt`.
2. Check its fingerprint against `myai fingerprint` on the PC.
3. Trust it. On a Mac, no admin rights are needed:
   ```bash
   security add-trusted-cert -r trustRoot -k ~/Library/Keychains/login.keychain-db ~/Downloads/myai-ca.crt
   ```

It only works for `myai.local`, so trusting it can't affect other websites. It lasts about two years. Running `./install.sh` again renews it when it's close to running out.

## Away from home, with Tailscale

Don't forward ports on your router. Use [Tailscale](https://tailscale.com/download/linux) on the PC and your devices, then on the PC:

```bash
sudo tailscale serve --bg https+insecure://localhost:443
```

It prints a private `https://….ts.net` address that only your own devices can open, with no certificate warning.

## Good to know

- Claude runs with your own Claude login and counts toward your plan's limits. This is for your personal use: Anthropic doesn't allow offering claude.ai logins to other people through your own app.
- "Full access, never ask" lets Claude do anything your user can, without checking. Leave it on "Ask before acting" unless you need it.
- Chats and passwords are in `~/.local/share/myai`. Passwords are stored hashed.
- If something breaks: `systemctl status myai` and `journalctl -u myai -n 50`.

## Development

`npm ci && npm test`. To run a local copy without encryption, reachable only from the same computer:

```bash
MYAI_DATA=.dev/data node bin/myai.js set-password user
MYAI_INSECURE=1 MYAI_PORT=8787 MYAI_DATA=.dev/data npm start
```

On a Mac, if the terminal fails with `posix_spawnp failed`: `chmod +x node_modules/node-pty/prebuilds/darwin-*/spawn-helper`.
