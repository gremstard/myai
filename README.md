# MyAI

Your own private web page for Claude, running on your PC. Open `https://myai.local` from any device at home and you get:

- **Chats** with Claude on the PC. It can run commands, edit files, ask you questions, and ask permission before it acts.
- **Connected chats**, where a Claude somewhere else (a terminal, the Claude app) replies through the page.
- **Files**: browse, upload, download, rename, delete to trash, and edit text.
- **Terminal**: real shells that keep running when you close the page.
- **Screen**: see the PC's desktop and control it with your mouse, keyboard or finger.
- **System**: processor, memory, disk and graphics use, plus fan speed, lights and a night mode.

Setting up a PC from nothing? Start with [docs/ubuntu.md](docs/ubuntu.md).

## Install

On Xubuntu 26.04, as your normal user:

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

## Controlling the screen

Open the **Screen** tab. It shows the desktop that is signed in on the PC, so what you do there also happens on its monitor.

- After a restart, somebody has to sign in at the PC first. `./install.sh --auto-login` makes the desktop open by itself instead. Anyone standing at the PC can then use it, so choose that only if you trust the people around it.
- With no monitor plugged in, some graphics cards don't show a desktop at all. A cheap "HDMI dummy plug" fixes that.
- It needs Xfce on X11. If the page says the desktop uses Wayland, sign out and pick **Xfce Session** at the sign-in screen.
- There is no sound.

## The two passwords

| Password | Who uses it | What it can reach |
|---|---|---|
| Yours | You | Everything, including the shell and the screen. Treat it like the PC's own password. |
| Claude | A Claude on another device | Only connected chats. No files, terminal, screen or other chats. |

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

## Quiet nights: fans and lights

In the **System** tab, set the fans to **Force on**, **On**, **Auto**, **Off** or **Force off**, turn the lights off, or let **Night mode** do both on a schedule.

- Fans come back by themselves when a part gets hot, even in Force off (85 °C for the processor). This can't be turned off, because it's what keeps the PC from being damaged.
- Off and Force off also stop the processor's short speed bursts, so it stays cooler and the fans can rest longer. Heavy work is slower meanwhile.
- After a restart the fans always begin on Auto. Night mode and the lights setting are remembered.
- **Water cooling?** Sockets labelled as a pump are left alone, but not every motherboard labels them. If yours isn't, untick it in the fan list before you use Off.
- Some fans never fully stop, even at zero. The power supply's own fan can't be controlled by software at all.
- If no fans are listed, Linux doesn't know this motherboard's fan chip. Use a silent fan curve in the BIOS.
- Lights use [OpenRGB](https://openrgb.org). It covers most boards, memory and graphics cards, not all. For lights it can't reach, look in the BIOS for an RGB or "stealth mode" setting.

## Compared with Claude's own app

| | MyAI |
|---|---|
| Chat, models, attachments, thinking, search, pinned chats, copy | Yes |
| Web search, connectors (MCP), skills | Yes, through Claude Code on the PC |
| Projects | A folder per chat, plus a `CLAUDE.md` with instructions |
| Artifacts | Claude writes web pages as files, and you preview them. No publishing or sharing |
| Running commands, files, terminal, the PC's screen | Yes, and this is what the app's website can't do |
| Editing or branching an earlier message | No |
| Voice mode | No. Your phone keyboard's dictation works |
| Your chats from claude.ai | No. The two are separate |
| Notifications | Only while MyAI is open in a browser tab |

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
