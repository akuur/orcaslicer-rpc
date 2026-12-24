# orcaslicer-rpc

Unofficial **Discord Rich Presence** for **OrcaSlicer** on Linux — shows what you're slicing, editing, and actively printing straight on your Discord profile.

```text
Playing OrcaSlicer
Printing on Bambu Lab P2S
69% · Layer 166/288 · 55m left
⏱ 54:42 left
```

When you aren't printing, it automatically switches to your open project & slice stats:

```text
Playing OrcaSlicer
gridfinity_bin_2x3
Bambu Lab P2S · Est. 1h 49m · 32.4g PLA
▶ 12:34
```

> Not affiliated with OrcaSlicer or Bambu Lab. "OrcaSlicer" and its logo belong to their respective owners.

## Features

- **Zero npm dependencies** — pure Node.js speaking Discord IPC directly over the local Unix socket (including native, Flatpak, and Snap Discord paths).
- **Live project & slice detection** — reads active OrcaSlicer backup metadata (`/tmp/orcaslicer_<uid>/orcaslicer_model/*`) for project name, printer model, filament, layer height, estimated time, layer count, and filament weight.
- **Live slicing status** — detects when OrcaSlicer starts and finishes slicing via incremental tailing of `~/.config/OrcaSlicer/log/debug_*.log.*` (handles 100 MB+ logs and rotation without re-reading the file).
- **Live printer progress** — parses Bambu/printer MQTT telemetry logged by OrcaSlicer (`RUNNING`, `PAUSE`, `PREPARE`, progress %, layer count, remaining time countdown, nozzle/bed temps).
- **Hot-reloaded JSON config** — customize templates, privacy toggles, images, and timers without restarting.
- **Optional systemd user service** — no root required.

## Requirements

- Linux with `/proc` (tested on Arch Linux, KDE Wayland)
- Node.js >= 18
- Discord **desktop** app running (web Discord has no IPC socket)
- OrcaSlicer (AppImage, native package, etc.)

## Setup

### 1. Create a Discord Application (one-time, ~1 minute)

Discord requires an Application ID to display the **"Playing OrcaSlicer"** name and logo:

1. Go to <https://discord.com/developers/applications> and click **New Application**.
2. Name it **OrcaSlicer** (this is the exact name shown in your Discord status).
3. Copy the **Application ID** from **General Information** (you do **not** need the Public Key or Client Secret).
4. Open **Rich Presence → Art Assets → Add Image(s)** and upload [`assets/orcaslicer.png`](assets/orcaslicer.png) (512×512 PNG).
5. Name the asset key **`orcaslicer`** and save changes.

### 2. Install

```bash
git clone https://github.com/akuur/orcaslicer-rpc.git
cd orcaslicer-rpc
chmod +x install.sh presence.js
./install.sh
```

Put your Application ID in `~/.config/orcaslicer-rpc/config.json`:

```json
{
  "discord": {
    "appId": "YOUR_APPLICATION_ID_HERE"
  }
}
```

The running daemon hot-reloads the config automatically.

## CLI

```bash
orcaslicer-rpc --status      # Show detected OrcaSlicer state, Discord IPC, and rendered activity
orcaslicer-rpc --dry-run     # Stream activity changes to stdout without sending to Discord
orcaslicer-rpc --once        # Send one update and exit
orcaslicer-rpc --config ...  # Use a custom config file
```

## Configuration

| Key | Default | Description |
| --- | --- | --- |
| `discord.appId` | `""` | Your Discord Developer Application ID (or `ORCASLICER_RPC_APP_ID` env var) |
| `discord.largeImageKey` | `"orcaslicer"` | Rich Presence Art Asset key |
| `preferPrinterWhenPrinting` | `true` | Show live print job progress instead of open slicer project when actively printing |
| `useCountdownWhenPrinting` | `true` | Show Discord countdown timer based on remaining print time |
| `printerStaleSeconds` | `90` | Fall back from printer status if no telemetry received within this window |
| `slicingTimeoutSeconds` | `300` | Safety cap for the "Slicing…" state |
| `showWhenIdle` | `false` | Keep showing presence even when OrcaSlicer is closed |
| `privacy.hideProjectName` | `false` | Replace project/print job names with generic labels |
| `privacy.hidePrinterTelemetry` | `false` | Hide progress %, layers, temps, and remaining time |

Template placeholders: `{version}`, `{printer}`, `{filament}`, `{project}`, `{job}`, `{layerHeight}`, `{nozzle}`, `{estTime}`, `{estWeight}`, `{estLayers}`, `{percent}`, `{layer}`, `{totalLayers}`, `{remaining}`, `{nozzleTemp}`, `{bedTemp}`, `{speedPercent}`.

## Troubleshooting

- Check live detection: `orcaslicer-rpc --status`
- Check service logs: `journalctl --user -u orcaslicer-rpc -f`
- If Discord IPC isn't found: make sure you're running the Discord desktop client (not a browser tab). Flatpak/Snap sockets are automatically scanned.
- Note: Discord Rich Presence Art Assets can take a few minutes to propagate after uploading in the Developer Portal.
