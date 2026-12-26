# Wipe the PC and install Debian with XFCE

This erases **everything** on the PC's disk, including Windows and all files. There is no undo.

You need a USB stick of 2 GB or more (it gets erased too) and, ideally, a network cable for the PC.

## 1. Make the USB stick

1. Download the 64-bit PC "netinst" image from [debian.org/distrib/netinst](https://www.debian.org/distrib/netinst) (choose **amd64**). When this was written it was `debian-13.8.0-amd64-netinst.iso`.
2. Write it to the stick with [balenaEtcher](https://etcher.balena.io), on any computer.

## 2. Start from the stick

1. Unplug any other drives you want to keep.
2. Put the stick in the PC, turn it on, and press the boot menu key (often F12, F11 or F8). Pick the USB stick.
3. If you'll install the NVIDIA driver later, turn **Secure Boot** off in the BIOS now.

## 3. Install

Choose **Graphical install**. Most screens are fine as they are. These matter:

| Screen | Choose |
|---|---|
| Hostname | `myai` |
| Domain name | Leave empty |
| Root password | **Leave both boxes empty.** Your user then gets `sudo`, which MyAI's installer needs. |
| Partitioning | **Guided – use entire disk** |
| Disk | The PC's own disk. Check the size, so you don't pick the USB stick. |
| Partition scheme | All files in one partition |
| Write changes to disks? | Yes. **This is the moment everything is erased.** |
| Software selection | Untick GNOME. Tick **Xfce**, **SSH server** and **standard system utilities**. |

Take the stick out when it says the install is complete, and let it restart.

## 4. Install MyAI

Sign in, open **Terminal Emulator**, and follow [Install in the README](../README.md#install).

## 5. Graphics driver, for an RTX 50-series card

Until this is done the desktop works but can be slow or stuck at a low resolution. From the `myai` folder:

```bash
./scripts/install-nvidia.sh
```

Then restart. This isn't needed for MyAI itself.

## If something goes wrong

- **The stick isn't in the boot menu:** try another USB port, or write the stick again.
- **Black screen in the installer:** restart, highlight **Install** (not Graphical), press `e`, add `nomodeset` at the end of the line that starts with `linux`, and press F10.
- **`myai.local` isn't found from another device:** both must be on the same network, and not a guest Wi-Fi. On the PC, `hostname -I` shows its address. `https://` plus that address also works, with a certificate warning.
