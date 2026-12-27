# MyAI

Your own private web page for Claude, running on your PC. Open `https://myai.local` from any device at home and you get:

- **Chats** with Claude on the PC, in a project you pick, start from scratch or copy from Git. It works in Auto mode unless you choose otherwise.
- **Preview** next to the chat: the website Claude is building, every change it made, and the project's files.
- **Connected chats**, where a Claude somewhere else (a terminal, the Claude app) replies through the page.
- **Files**: browse, upload, download, rename, delete to trash, and edit text.
- **Terminal**: real shells that keep running when you close the page.
- **Screen**: see the PC's desktop and control it with your mouse, keyboard or finger.
- **System**: processor, memory, disk and graphics use, plus fan speed, lights and a night mode.

Still need to put Xubuntu on the PC? Start with [docs/ubuntu.md](docs/ubuntu.md), or [without a USB stick](docs/no-usb.md). Already have it? Go to [Set it up](#set-it-up-step-by-step).

## Set it up, step by step

This starts from a freshly installed Xubuntu 26.04 and needs nobody's help. Everything happens on the PC until step 4.

### 1. Update the PC and check the graphics card

Sign in to the desktop, connect to the internet, and press **Ctrl+Alt+T** for a terminal. Run these one at a time:

```bash
sudo apt update && sudo apt full-upgrade -y
sudo apt install -y git openssh-server
nvidia-smi
```

It asks for the password you chose while installing Xubuntu. Nothing shows while you type it.

`nvidia-smi` should show your card. If it doesn't, run `sudo ubuntu-drivers install`. Then restart the PC with `sudo reboot`. If a blue **MOK** screen appears, choose **Enroll MOK** and type the Secure Boot password you made up. No NVIDIA card? Skip this part.

### 2. Install MyAI

```bash
git clone https://github.com/gremstard/myai.git ~/myai
cd ~/myai
./install.sh --auto-login
```

Run it as your normal user, without `sudo` in front. It can take several minutes.

`--auto-login` opens the desktop by itself after a restart, so you can always control the screen from another device. Anyone standing at the PC can then use it too. Leave it out if you don't want that.

### 3. Choose two passwords

The installer asks for them near the end:

- **Your password** opens MyAI, and gives full control of the PC. Make it a strong one.
- **The Claude password** is only for a Claude on another device. Make it different from yours.

It's finished when it says **Done. Open https://myai.local**.

### 4. Open it from another device

On a computer or phone on the same Wi-Fi or network, open **https://myai.local**. Type the `https://` too. The browser warns about the certificate the first time, which is expected: continue past it, or [remove the warning for good](#the-certificate-warning). Sign in with your password.

### 5. Sign in to Claude

The PC may not have a web browser, so do this from the other device:

1. In MyAI, open the **Terminal** tab and run `claude`.
2. Choose to sign in with your Claude account. It shows a web address.
3. Open that address in your browser, sign in and approve.
4. If you get a code, paste it into the terminal and press Enter.
5. Type `/exit` when you're done.

Now open **Chats**, press **New chat**, and say hello. If Claude answers, everything works.

### 6. Check the rest

- **Screen** shows the PC's desktop. If it doesn't, restart the PC once.
- **System** shows temperatures, fans and lights. Try **Force on** first and listen, then set **Night mode**.
- Restart the PC and open `https://myai.local` again. It should come back by itself.

### If something doesn't work

**Errors about `/cdrom` when running `sudo apt update`?** Xubuntu's installer left its disc behind as a place to get packages. Turn it off, then repeat the command that failed:

```bash
sudo sed -i -E '/cdrom/ s/^deb/# deb/' /etc/apt/sources.list
grep -ls cdrom /etc/apt/sources.list.d/*.sources | xargs -r -I{} sudo mv {} {}.disabled
```

| Problem | Try |
|---|---|
| `myai.local` isn't found | Use the same network, not a guest Wi-Fi. Run `hostname -I` on the PC and open `https://` plus the first address |
| The page doesn't load at all | On the PC: `systemctl status myai`, then `journalctl -u myai -n 50` |
| The Update button failed | Its last lines are shown, and all of it is in `/var/lib/myai-update/log`. Then update by hand: `cd ~/myai && git pull && ./install.sh` |
| The installer stopped with an error | Read its last lines, fix that, and run `./install.sh` again. Running it twice is safe |
| `git clone` or the installer can't download | Check the internet with `ping -c 3 github.com`. Then run the same command again |
| It still doesn't work | Restart the PC, then `cd ~/myai && git pull && ./install.sh`. Your chats and passwords are kept |
| Claude doesn't answer | Repeat step 5. Your plan's limit may also be used up |
| The PC went off by itself | `sudo tail -n 20 /var/lib/myai-hw/history` shows the temperatures and fans of the last minutes before it. If they look normal, suspect the power: a power strip, a cable or the power supply |
| No fans are listed | Restart the PC once. If there are still none, Linux doesn't support this board's fan chip: set a silent fan curve in the BIOS instead |
| You forgot a MyAI password | On the PC: `myai set-password user` |
| You need a browser on the PC | `sudo snap install firefox` |

You can also reach the PC without its screen: `ssh USERNAME@myai.local`, with your Xubuntu username and password.

### Update or remove

To update: open **System**, press **Check for updates**, then **Update**, and type the PC's password. MyAI restarts, which ends open terminals and websites Claude is running. The same by hand: `cd ~/myai && git pull && ./install.sh`. To remove: `./uninstall.sh`.

The installer turns off sleep so you can always reach the PC. To keep sleep on, add `--allow-sleep`.

## Working on a project

- **Modes.** In *Auto*, a safety check looks at each action, so Claude rarely has to ask. You can switch any time, even while it works. *Plan first* shows you a plan and builds it, in Auto, once you agree.
- **Websites.** When Claude starts a dev server, the site opens next to the chat, with live reload. It is shown through its own port (8401 to 8408), needs your sign-in, and can't reach MyAI's own pages. Sites keep running after Claude replies, until you stop them or MyAI restarts.
- **Photos and files.** Pictures appear in the chat; click one to enlarge it. File names Claude mentions are links.
- **Changes.** See each edit, tap a line to leave a comment, then send your comments together. Undo a file, or commit. This uses Git, which new projects have from the start.
- **Edit an old message** to go back to that point. You can also put the files back. That covers files Claude edited, not ones changed by commands it ran.
- **What Claude is doing** is shown above the message box, with a timer. A step that hasn't finished is marked *running*.
- **Keep typing while Claude works.** Enter (or *Send*) gives Claude your message at its next pause, such as when a command finishes, without cutting anything off. Cmd+Enter or Ctrl+Enter (or *Queue*) keeps it until the reply ends. You can cancel a message until Claude reads it. *Stop* ends the reply at once and cancels them all.
- **Chat names** are written by Claude from your first message. Click the name, or the pencil in the list, to change it.
- **Seeing the PC's screen.** Claude can ask to look at the desktop, and you get the same picture in the chat. Everything visible goes to Claude, so it asks first, except in *Full access*.
- **Administrator commands.** When something needs root, Claude shows you the exact command and why. It runs only if you type the PC's password, every time and in every mode. The password isn't saved. Read the command first: it can change anything on the PC, and Stop doesn't end one that has started.
- **Shortcuts.** Type `@` for a file and `/` for a command or skill.
- **Memory.** The "% full" button shows how much room the chat has left, and your plan's limits.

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
| Auto mode, plans, to-do lists, effort | Yes |
| Website preview, changes with line comments, `@` files, `/` commands | Yes |
| Several chats working at once | Yes. Two in the same folder can overwrite each other: there are no separate worktrees |
| Projects | A folder per chat, plus a `CLAUDE.md` with instructions |
| Artifacts | Claude writes web pages as files, and you preview them. No publishing or sharing |
| Running commands, files, terminal, the PC's screen | Yes, and this is what the app's website can't do |
| Editing an earlier message | Yes, and it can put files back. No branches: what came after is gone |
| Scheduled tasks, watching pull requests | No |
| Voice mode | No. Your phone keyboard's dictation works |
| Your chats from claude.ai | No. The two are separate |
| Notifications | Only while MyAI is open in a browser tab |

## Good to know

- Claude runs with your own Claude login and counts toward your plan's limits. This is for your personal use: Anthropic doesn't allow offering claude.ai logins to other people through your own app.
- "Full access, never ask" lets Claude do anything your user can, without checking. Auto is safer and nearly as smooth, but it can still make mistakes. Use "Ask before acting" for anything delicate.
- Chats and passwords are in `~/.local/share/myai`. Passwords are stored hashed.
- If something breaks: `systemctl status myai` and `journalctl -u myai -n 50`.

## Development

`npm ci && npm test`. `node demo/build.mjs` builds a clickable demo with made-up data. To run a local copy without encryption, reachable only from the same computer:

```bash
MYAI_DATA=.dev/data node bin/myai.js set-password user
MYAI_INSECURE=1 MYAI_PORT=8787 MYAI_DATA=.dev/data npm start
```

On a Mac, if the terminal fails with `posix_spawnp failed`: `chmod +x node_modules/node-pty/prebuilds/darwin-*/spawn-helper`.
