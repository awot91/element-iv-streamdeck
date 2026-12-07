# Element IV for Stream Deck

Controls a JDS Labs Element IV from an Elgato Stream Deck over the Element's USB serial (CDC) port, using the JSON protocol JDS Labs documents for the Element IV.

![The dial strip and every key state](docs/keys.png)

*The plugin's own images for the dial strip and each key state, as they appear on a Stream Deck +; a key turns amber when what it controls is on or live.*

## Actions

| Action | Controller | What it does |
|---|---|---|
| **Volume** | Dial | Rotate = volume up/down (0.5–3 dB per tick). Press the dial or tap the strip = re-read the volume from the device. By default the dial follows whichever output is active (headphones or speakers); it can be pinned to one. The touch strip shows which output the dial is driving (Phones / Speakers), the current level in dB, and a bar that goes green → amber → red toward high gain, all centred; no icon. A per-dial **ceiling** (default 0 dB) stops the dial from pushing the amp into high gain. |
| **Output** | Key | Headphones ↔ RCA speakers. Before switching, it lowers the new output's volume to a safe level if it is above it (headphones: −40 dB by default, speakers: unchanged; both configurable), while that output is still silent. The key shows which one is live. The device's own knob button switches outputs without this protection. |
| **Input** | Key | USB ↔ optical (S/PDIF). The key shows which one is live. |
| **Mute** | Key | Mutes the active output by pushing its Output Offset to −127.5 dB (your volume setting is untouched) and restores the previous offset on unmute. Uses `audition`, so nothing is written to the device's flash. |
| **Loudness** / **Crossfeed** | Key | On/off for the active output. |
| **DAC Filter** | Key | Cycles fast roll-off → slow roll-off → minimum phase. The key shows the impulse response of the filter that is active. |
| **LED** | Key | Front LED on/off. |
| **EQ Profile** | Key | Activates an EQ profile stored *on the device* (Core → save a preset to the Element IV). Shows the profile name and lights up copper while it is active. |
| **Set Volume** | Key | Jumps to an exact level, e.g. -45 dB before plugging in IEMs. Moves in ≤10 dB steps and never goes above 0 dB. |
| **Send JSON** | Key | Sends any command from the protocol doc. The reply lands in `last-response.json` inside the plugin folder. Leave the box empty to send `Describe`, which dumps every setting the device exposes. |

The COM port, "keep port open", "sync display" and "UAC mode" options are global and live on the Volume dial's settings panel. **UAC mode → Keep the Element in UAC2** is off by default: with it on, whenever the plugin reads the device and finds UAC Mode set to *Auto* (what firmware 2.4.0 leaves after the update), it writes *UAC2* to the device once, so the serial port cannot disappear on the next USB re-enumeration. It only acts on firmware that offers the Auto option. The same panel has a **Touch strip → Background** setting for the dial's strip segment: the background set in the Stream Deck app for the touch strip (default; the part under this dial), black, a dark tile matching the keys, a solid colour, or a picture of your own (200 × 100 px, or any 2:1 image under 1.5 MB, shows best).

Every key has a **Look → Background** setting on its panel: the plugin's own key (default), the key background set in the Stream Deck app with the key's symbol on top, the symbol on black, on a colour, or on a picture (PNG/JPEG), or your own picture per state (one file picker per state; a state without a picture keeps the plugin's image). The plugin reads the app's backgrounds from its profile files (`ProfilesV3`) and re-checks them every few seconds, so a background changed in the app shows up on its own.

The setting keys re-read the device after every press, so they stay right when you change things in Core or with the knob. With "sync display" on they also refresh on that interval. A press that works shows nothing extra (the key's own state is the confirmation); only a failure puts the Stream Deck app's warning triangle on the key, and the reason is in the log.

### What the keys look like

Keys are matte black with a soft lift, like the Element's chassis. A key turns **amber** (the colour of the Element's volume ring) when what it controls is live or on: the active output, the active input, loudness, crossfeed, the LED, the active EQ profile. **Red** is muted. The optical input is **teal** with the red light you see in a real TOSLINK port. The picture on a key is drawn from the device's state, so Headphones/Speakers, USB/Optical, LED on/off and the three DAC filters each have their own image; the action list in the Stream Deck app shows the same tiles, so what you drag onto a key is what the key shows.

The first time the plugin runs with the device it performs a short self-test (a few seconds; the sound mutes for about half a second) to learn how this firmware wants settings written; the result is cached in `capabilities.json`. Delete that file to run it again.

## Requirements

- Stream Deck software **7.1 or newer** (the plugin uses SDK 3; Stream Deck bundles its own Node.js, you do not need to install Node).
- Element IV firmware **2.1.3 or newer**; used with **2.4.0**, the current firmware (JDS Labs: v2.1.0 has a known bug fixed in 2.1.3). Update from Core → Device Settings → Firmware. 2.4.0 adds a UAC Mode of *Auto*: set it to UAC2, or turn on the plugin's *Keep the Element in UAC2* option (see Troubleshooting).
- The Element IV connected by USB to the same computer as the Stream Deck app, in UAC2 mode (the serial port is not available in UAC1/console mode).

Two things in JDS Labs' doc do not match firmware 2.1.3. The settings commands are spelled `update` / `audition` there, but the firmware is case-sensitive and answers `"Invalid action requested"` to those; it accepts `Update` / `Audition`, which is what Core sends (together with `"Format Output": true`), so that is what the plugin sends. Core also writes a single changed setting as a partial patch with a bare value, e.g. `{"Configuration":{"General":{"Input Mode":"SPDIF"}}}`, which the plugin does too.

How the wire protocol actually works (also not in the doc): the firmware collects bytes and only parses them when a NUL byte (`\0`) arrives, and it ends its own replies with a NUL. The plugin sends that terminator, flushes any leftover bytes when it opens the port, and if a device ever stays silent it probes the other common framings and speeds once and remembers what worked. The firmware answers one buffered command per terminator, so when a reply turns out to be for something left in its buffer (a "late reply" line in the log), the plugin drains the backlog with bare terminators and re-sends at once instead of waiting out a timeout.

## Install (Windows)

1. Quit JDS Labs Core (the native app) and close any Core browser tabs. Only one program can hold the COM port at a time.
2. Unzip. Copy the folder `com.awot.element-iv.sdPlugin` to `%APPDATA%\Elgato\StreamDeck\Plugins\` (paste that path into Explorer's address bar). The `node_modules` folder inside is required; it already contains the Windows serial driver binding.
3. Restart the Stream Deck app: right-click its tray icon → **Quit** (closing the window is not enough, it keeps running in the tray), then launch it again. The app only scans the Plugins folder at launch.
4. In the Stream Deck app, find the **Element IV** group in the actions list on the right.
5. Drag **Volume** onto a dial. In the settings panel, leave COM port on *Auto-detect* (the Element IV is picked by its USB ID; the entry shows a ✓). Turn the dial: the strip shows the current volume within a second.
6. Drag **EQ Profile** onto a key, pick a profile from the dropdown (it reads the list from the device). One key per profile.
7. Optional: **Set Volume** key with a target like `-45`, and a title such as "IEMs".

macOS works the same way; the plugin folder goes in `~/Library/Application Support/com.elgato.StreamDeck/Plugins/`.

From a clone of this repository instead of the zip: `node_modules` is not checked in, so run `npm install` inside `com.awot.element-iv.sdPlugin` first (Node.js 24 on your PC, once), then copy the folder as above.

## Using Core at the same time

By default the plugin opens the COM port only when a key or dial needs it and releases it 15 s later, so Core can connect in between. If Core is open when you turn the dial, the strip shows **Port busy**: close Core (or just reconnect in Core after the deck has been idle for 15 s).

Turning on **Keep port open** or any **Sync display** interval makes the deck faster and keeps the volume display in sync with the physical knob, but Core cannot connect while Stream Deck runs. Turn it off before an EQ session.

## Troubleshooting

Log file: `%APPDATA%\Elgato\StreamDeck\Plugins\com.awot.element-iv.sdPlugin\logs\com.awot.element-iv.0.log`. Every command and reply is logged.

| Symptom | Cause / fix |
|---|---|
| Strip shows **No device** | Auto-detect found no port with the JDS Labs USB ID. Check Device Manager → Ports for "USB Serial Device (COMx)" while the Element IV is on. Pick the port manually in the Volume settings. |
| **Port busy** | Core (app or browser tab) holds the port. Close it. |
| **No device** after a firmware update, every key shows the warning triangle, Device Manager lists no COM port | Firmware 2.4.0 sets UAC Mode to *Auto*; in Auto the Element can come up as UAC1, which has no serial port (Core cannot connect either). Unplug the Element's USB cable and plug it back in, then set UAC Mode to UAC2 in Core, or turn on **UAC mode → Keep the Element in UAC2** on the Volume dial's panel so the plugin does it for you. |
| **No reply** on every command | The device is on the port but not answering. The dial shows "Probing…" for ~15 s while the plugin tries the other framings and speeds; if that also fails, check that Core can still talk to the device, power-cycle the Element IV, and look at the log, which shows every byte received. |
| **Rejected** | The device answered `"Status": false`. The full reply is in the log (and in `last-response.json` for the Send JSON key). |
| Strip shows **npm install** | The `node_modules` folder is missing or damaged. Reinstall the plugin folder, or run `npm install` inside it (needs Node.js 24 on your PC). |
| Volume on the strip lags behind the physical knob | Expected: the device does not push changes. Press the dial to re-read, or set a Sync interval. |
| Nothing in the Element IV group works after a Stream Deck update | Open the log; if it mentions `ERR_NOT_SUPPORTED`, Stream Deck is older than 7.1. Update it. |

## Development

Everything is plain JavaScript (no build step): `bin/device.js` is the protocol layer (port auto-detect, NUL framing, buffer flush, framing probe, Windows `mode` reset of the port's DCB), `bin/plugin.js` the actions, `ui/*.html` the settings panels. `node test/simulate.mjs` runs the protocol layer against a simulated Element IV that frames on NUL like the real firmware; `cd com.awot.element-iv.sdPlugin && ELEMENT_IV_NO_CONNECT=1 node ../test/uac.mjs` checks the UAC2 pin. The icons are cut from the supplied artwork `test/icons-source.jpg` (and `test/icons-source-plugin.jpg` for the plugin icon) by `python3 test/extract-icons.py com.awot.element-iv.sdPlugin`: it finds the tile grid itself (four rows of 5, 6, 5 and 5 tiles in the order listed in the script), crops each tile with its glow, makes the sheet background around it transparent and paints over any label or heading text caught in that margin (a smooth fill from the glow around it); nothing is redrawn. `docs/keys.png` in the README is assembled from those images. The same tiles become the action-list icons, and each symbol is lifted off its tile once more for the key-background options. On every key tile the drawing alone (headphones, USB plug, waveform…) is scaled to 72 % and lifted so its centre sits at 44 % of the tile's height; the tile is filled in behind it from its own surrounding fill, and the tile itself, its glow and colour stay full size. This keeps the key's label, which the plugin draws on the lower part of the key, clear of the drawing. Output, Input and LED carry no label at all (the picture says which output or input is live, the lit tile whether the LED is on): the four Output/Input tiles are used exactly as drawn on the sheet, full-size picture, and on the two LED tiles the drawing is centred instead of lifted. Loudness and Crossfeed carry a one-line label with no "on"/"off": the tile's colour already says which it is. The plugin's own icon (marketplace and category icon) is the last tile of a second sheet, `test/icons-source-plugin.jpg`; the script uses only that tile of it.

To add a command (for example output-mode switching, once `Describe` shows the setting name): put the JSON on a **Send JSON** key, or add a wrapper in `device.js` and a key in `plugin.js` next to `SetVolumeKey`.
