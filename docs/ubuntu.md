# Wipe the PC and install Xubuntu

Xubuntu is Ubuntu with the light Xfce desktop. This erases **everything** on the PC's disk, including Windows and all files. There is no undo.

You need a USB stick of 8 GB or more. It gets erased too. No stick? [Start from Windows instead](no-usb.md), then come back to step 3.

## 1. Make the USB stick

1. Download **Xubuntu 26.04 LTS** for 64-bit PCs from [xubuntu.org/download](https://xubuntu.org/download/). It is about 5 GB. Choose the LTS version, not 26.10: it gets updates for longer.
2. Write it to the stick with [balenaEtcher](https://etcher.balena.io), on any computer.

## 2. Start from the stick

1. Unplug any other drives you want to keep.
2. Put the stick in the PC, turn it on, and press the boot menu key (often F12, F11 or F8). Pick the USB stick.
3. If the screen stays black, restart and choose the **safe graphics** entry in the first menu.

## 3. Install

The wording can differ a little. These choices matter:

| Question | Choose |
|---|---|
| Internet | Connect, by cable or Wi-Fi |
| Extra software | Tick the option for **third-party graphics and Wi-Fi drivers**. This is what sets up the NVIDIA card |
| How to install | **Erase disk and install**. Check the disk's size, so you don't pick the wrong one |
| Encryption | **None**. Otherwise somebody has to type a password at the PC after every restart |
| Update the installer, if offered | **Skip** |
| Computer's name | `myai` |
| Password | A strong one. You need it for `sudo` |

The last confirmation is the moment everything is erased. Take the stick out when it asks, and let the PC restart. Without a stick, just press Enter.

## 4. Check the graphics driver

Open a terminal and run `nvidia-smi`. If it shows your card, you're done. If not:

```bash
sudo ubuntu-drivers install
```

Then restart. If Secure Boot is on, the installer may ask for a one-time password and show a blue **MOK** screen at the next start: choose **Enroll MOK** and type that password.

## 5. Install MyAI

Follow [Set it up, step by step](../README.md#set-it-up-step-by-step) in the README.

## If something goes wrong

| Problem | Try |
|---|---|
| The stick isn't in the boot menu | Another USB port, or write the stick again |
| The installer stops with an error | Restart it and try once more, without ticking the option for third-party drivers. You can add them later with `sudo ubuntu-drivers install` |
| "No bootable device", or the BIOS opens after installing | In the BIOS or boot menu, pick **ubuntu** or the drive's own name |
| Nothing starts, and there's no stick | Make a stick on another computer (step 1), start from it, and install again. Nothing on the PC can be made worse at this point |
| Black screen after installing | At start, tap **Esc** for the menu, press **e**, add `nomodeset` at the end of the line that starts with `linux`, and press **F10**. Then run `sudo ubuntu-drivers install` and restart |
| No Wi-Fi | Use a network cable, or share your phone's internet over USB. Then `sudo apt update && sudo apt full-upgrade -y` and restart |
| `sudo apt` says it's locked | Ubuntu is updating by itself. Wait a few minutes and try again |
| You forgot the Xubuntu password | At start, tap **Esc**, choose **Advanced options**, then **recovery mode**, then **root**. Run `mount -o remount,rw /` and `passwd USERNAME` |
| `myai.local` isn't found | See the [README](../README.md#if-something-doesnt-work) |
