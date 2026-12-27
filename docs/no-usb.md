# Install Xubuntu from Windows, without a USB stick

This puts the installer on a small partition of the PC's own drive, loads it into memory, and lets it erase the drive from there. It was used on one PC (ASUS B550M-A, one NVMe drive, 32 GB of memory) as far as starting the installer.

**If the install fails halfway, the PC has no system left, and you need a USB stick made on another computer.** If you have a stick, [use it instead](ubuntu.md).

You need: Windows 10 or 11 started in UEFI mode, 16 GB of memory or more, 20 GB free on C:, and BitLocker turned off. Copy everything you want to keep to another device first.

## 1. Check the PC

Right-click Start, open **Terminal (Admin)** or **PowerShell (Admin)**, and paste:

```powershell
"Firmware: $env:firmware_type"
Get-Disk | Format-Table Number, FriendlyName, @{n='GB';e={[int]($_.Size/1GB)}}, PartitionStyle, IsBoot
"Free on C: $([int]((Get-Volume C).SizeRemaining/1GB)) GB"
manage-bde -status C:
```

Continue only if it says `UEFI`, `GPT` and `Protection Off`.

## 2. Download Xubuntu

Get [xubuntu-26.04.1-desktop-amd64.iso](https://cdimage.ubuntu.com/xubuntu/releases/26.04.1/release/xubuntu-26.04.1-desktop-amd64.iso) into Downloads, then check it. It must say **True**:

```powershell
(Get-FileHash "$HOME\Downloads\xubuntu-26.04.1-desktop-amd64.iso").Hash -eq "0cd5160f72ae6b7a26be7a29248b60cbd579b9e6aa8fbd274e95264da0ade43d"
```

## 3. Copy the installer

This shrinks Windows by 8 GB. If Windows offers to format a disk, click **Cancel**.

```powershell
& {
  $ErrorActionPreference = 'Stop'
  $iso = "$HOME\Downloads\xubuntu-26.04.1-desktop-amd64.iso"
  if (-not (Test-Path $iso)) { throw 'Installer not found in Downloads' }
  if (Get-Volume | Where-Object FileSystemLabel -eq 'XUBUNTU') { throw 'A XUBUNTU partition already exists' }
  $c = Get-Partition -DriveLetter C
  Resize-Partition -DriveLetter C -Size ($c.Size - 8GB)
  $p = New-Partition -DiskNumber $c.DiskNumber -UseMaximumSize -AssignDriveLetter
  if ($p.Size -gt 20GB) { throw 'Unexpected size: stopped before formatting' }
  $p | Format-Volume -FileSystem FAT32 -NewFileSystemLabel XUBUNTU | Out-Null
  $to = "$((Get-Partition -DiskNumber $p.DiskNumber -PartitionNumber $p.PartitionNumber).DriveLetter):"
  Mount-DiskImage $iso | Out-Null
  $from = "$((Get-DiskImage $iso | Get-Volume).DriveLetter):"
  robocopy "$from\" "$to\" /E /A-:R /R:1 /W:1 /NFL /NDL /NP
  if ($LASTEXITCODE -ge 8) { throw 'Copy failed' }
  'Checking the copy...'
  Get-ChildItem "$from\" -Recurse -File -Force | ForEach-Object {
    $copy = $to + $_.FullName.Substring(2)
    if ((Get-FileHash -LiteralPath $_.FullName).Hash -ne (Get-FileHash -LiteralPath $copy).Hash) { throw "Bad copy: $copy" }
  }
  $cfg = "$to\boot\grub\grub.cfg"
  $text = [IO.File]::ReadAllText($cfg).Replace('/casper/vmlinuz', '/casper/vmlinuz toram fsck.mode=skip')
  [IO.File]::WriteAllText($cfg, $text)
  Dismount-DiskImage $iso | Out-Null
  "READY on $to"
}
```

Continue only if the last line says **READY on** and a drive letter. If it waits at `>>`, press Enter once more.

## 4. Start it once

```powershell
& {
  $ErrorActionPreference = 'Stop'
  $d = (Get-Volume | Where-Object FileSystemLabel -eq 'XUBUNTU').DriveLetter
  if (-not $d) { throw 'Installer partition not found' }
  $id = [regex]::Match((bcdedit /copy '{bootmgr}' /d 'Xubuntu installer' | Out-String), '\{[0-9a-fA-F-]{36}\}').Value
  if (-not $id) { throw 'Could not add the start entry' }
  bcdedit /set $id device "partition=${d}:"
  if ($LASTEXITCODE) { throw 'Setting the drive failed' }
  bcdedit /set $id path \EFI\boot\bootx64.efi
  if ($LASTEXITCODE) { throw 'Setting the file failed' }
  bcdedit /set '{fwbootmgr}' bootsequence $id
  if ($LASTEXITCODE) { throw 'Setting the one-time start failed' }
  'READY TO RESTART'
}
```

When it says **READY TO RESTART**, restart and choose **Try or Install Xubuntu**. It can stay on the logo for several minutes.

- **Windows opens instead:** restart, press the boot menu key (F8 on ASUS), and pick **Xubuntu installer**.
- **The screen stays black:** turn the PC off, open the boot menu again, and choose **safe graphics**.

## 5. Check before erasing

On the Xubuntu desktop, connect to the internet, press **Ctrl+Alt+T**, and run:

```bash
findmnt /cdrom; ping -c 3 ubuntu.com
```

The first part must say **tmpfs**. If it doesn't, stop: the installer would be erasing the drive it runs from. Restart to go back to Windows.

Then open the installer and continue with [step 3 of the install guide](ubuntu.md#3-install).
