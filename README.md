# Element IV for Stream Deck

Controls a JDS Labs Element IV from an Elgato Stream Deck over the Element's USB serial (CDC) port, using the JSON protocol JDS Labs documents for the Element IV.

![The dial strip and every key state](docs/keys.png)

*The plugin's own images for the dial strip and each key state, as they appear on a Stream Deck +; a key turns amber when what it controls is on or live.*

What is new in each version is in [CHANGELOG.md](CHANGELOG.md); how the plugin works inside, and why, in [docs/design.md](docs/design.md).

## Actions

| Action | Controller | What it does |
|---|---|---|
| **Volume** | Dial | Rotate = volume up/down (0.5–3 dB per tick). **Press = mute / unmute**; a tap on the strip, or a long touch, re-reads everything from the amp. All three can be changed to mute, switch output, re-read or nothing. By default the dial follows whichever output is active (headphones or speakers); it can be pinned to one. The touch strip shows which output the dial is driving, the current level in dB, and a bar that goes green → amber → red toward high gain, all centred; no icon. While the output is muted the text is red and the bar grey. A per-dial **ceiling** (default 0 dB) stops the dial from pushing the amp into high gain. |
| **Output** | Key | Headphones ↔ RCA speakers. Before switching, it lowers the new output's volume to a safe level if it is above it (headphones: −40 dB by default, speakers: unchanged; both configurable), while that output is still silent. The key shows which one is live. The device's own knob button switches outputs without this protection. |
| **Input** | Key | USB ↔ optical (S/PDIF). The key shows which one is live. |
| **Mute** | Key | Mutes the active output by pushing its Output Offset to −127.5 dB (your volume setting is untouched) and restores the previous offset on unmute. Uses `audition`, so nothing is written to the device's flash. |
| **Loudness** / **Crossfeed** | Key | On/off for the active output. |
| **DAC Filter** | Key | Cycles fast roll-off → slow roll-off → minimum phase. The key shows the impulse response of the filter that is active. |
| **LED** | Key | Front LED on/off. Switching it on again brings back the LED mode you had (always on, 5-minute standby, with the screen). |
| **EQ Profile** | Key | Activates an EQ profile stored *on the device* (Core → save a preset to the Element IV). Shows the profile name and lights up amber while it is active. |
| **Mode** | Key | Input, output, EQ profile and volume in one press, e.g. *Game* = optical + headphones + an EQ at −45 dB. It can also switch loudness, crossfeed and the LED on or off, e.g. *Night* = speakers at −45 dB with loudness on and the LED off. Each Mode key has its own symbol: Game Mode, Music, PC, Movies or Night (plain tiles until you pick one). Without a title the symbol fills the key; type a title in the key's settings and the symbol makes room for it, for up to two lines of ten letters. Whatever you leave open stays as it is. The order is the safe one: the output is turned down before it goes live, and up only at the very end; headphones without a level come on at −40 dB or lower. Lights up while the amp is set that way (the level does not count, that is the dial's business; a mode that sets nothing but a level is lit while the output is at that level). **Press a lit Mode key again to go back** to how the amp was set before modes were picked, see below. |
| **Set Volume** | Key | Jumps to an exact level, e.g. −45 dB before plugging in IEMs. Moves in ≤10 dB steps and never goes above 0 dB; `45` without the minus sign is read as −45. Shows its level unless you give it a title. |
| **Modes Page** | Key | Opens the **Modes page**, a page for your Mode keys that comes with the plugin (Stream Deck +). Set to *Goes back* in its settings, it returns to the page you came from: the Modes page has one of those at the top left. Titled *Modes* or *Back* until you type a title of your own; clear the title for a larger symbol. See below. |
| **Send JSON** | Key | Sends any command from the protocol doc. The reply lands in `last-response.json` inside the plugin folder. Leave the box empty to send `Describe`, which dumps every setting the device exposes. |

In a **Multi Action**, every key with states does what you pick for that step (*Output: Headphones*, *Mute: Muted* …) instead of toggling, and the steps run strictly one after the other. A Mode step sets its mode every time it runs; it never goes back.

### Going back from a mode

When you press a Mode key, the plugin remembers how the amp was set just before: output, input, EQ profile, loudness, crossfeed and the LED, as far as the mode changes them. A second press while the key is lit puts that back.

- **One setup is remembered.** Going from one mode to the next does not replace it. After *Game*, then *Movies*, then *Music*, a second press of *Music* goes straight back to the setup from before *Game*.
- **A mode the amp was already set like has nothing to go back to.** If the amp was in *Game*'s setup and you press *Movies*, a second press of *Movies* goes back to *Game*'s setup.
- **Setting something by hand ends it.** Change what the last mode set (its input, say) and its key goes dark; the next mode remembers the setup it is pressed from. The dial can be turned freely in between.
- **The volume is not simply put back.** What is remembered can be many modes old, and a jump in volume is the one thing that can hurt. So going back leaves no output louder than it was before the modes, and it turns one up in two cases only:
  - Headphones that come back come on at −40 dB or lower, as with any switch to them, and are then turned up again to where they were set.
  - If the mode you go back from had put its own volume in place of yours (*Night* at −45 dB), yours is brought back.

  Neither goes above the dial's ceiling. Otherwise the volume you are listening at stays where it is, and an output that is not live afterwards is only ever turned down.
- **The order is the safe one**, as on the way there: quieter first, the EQ before anything is switched, louder last.
- **A lit key goes back only when there is nothing left for it to set.** Two Mode keys that differ only in their volume (*Day* at −25 dB, *Night* at −45 dB) are lit at the same time, because the volume does not count for that. With *Day* set, a press of *Night* turns the volume down, and a second press of *Night* goes back.
- If an EQ profile to go back to has been deleted in Core, the key warns, nothing is switched, and what is remembered is kept.
- What is remembered survives restarts and updates of the plugin.

The COM port, "keep port open", "sync display", "UAC mode" and "detailed log" options are global and live on the Volume dial's settings panel. **UAC mode → Keep the Element in UAC2** is off by default: with it on, whenever the plugin reads the device and finds UAC Mode set to *Auto* (what firmware 2.4.0 leaves after the update), it writes *UAC2* to the device once, so the serial port cannot disappear on the next USB re-enumeration. It only acts on firmware that offers the Auto option. The same panel has a **Touch strip → Background** setting for the dial's strip segment: the background set in the Stream Deck app for the touch strip (default; the part under this dial), black, a dark tile matching the keys, a solid colour, or a picture of your own (200 × 100 px, or any 2:1 image under 1.5 MB, shows best).

Every key has a **Look → Background** setting on its panel: the plugin's own key (default), the key background set in the Stream Deck app with the key's symbol on top, the symbol on black, on a colour, or on a picture (PNG/JPEG), or your own picture per state (one file picker per state; a state without a picture keeps the plugin's image). Without its tile a symbol has only its own colour to show the state with, so on black, the app's background, a colour or a picture the Mute key's speaker is red while muted, and the symbols of Mode, EQ Profile, Loudness and Crossfeed are amber while they are in use or on. The plugin reads the app's backgrounds from its profile files (`ProfilesV3`) and re-checks them every few seconds, so a background changed in the app shows up on its own.

The strip and the keys react at once, before the amp has answered, and are then corrected by what the amp says. A press that works shows nothing extra (the key's own state is the confirmation); a press that fails puts the key back to what it was, with the Stream Deck app's warning triangle on it, and the reason is in the log.

### The Modes page

Mode keys can have a page of their own, without a Stream Deck folder: put a **Modes Page** key where your folder was. The first time you press it, Stream Deck asks whether to add the profile *Element IV Modes* that comes with the plugin, and then shows it. It has a Back key at the top left and the Volume dial on the first dial; the other seven keys are free for your Mode keys. The easiest way to move them is to open your folder, copy each Mode key (right-click → Copy) and paste it on the Modes page.

The page is a profile like any other, listed in the Stream Deck app's settings under Profiles, and what you put on it stays yours. A folder would do the same job, but the Stream Deck app draws a folder's key itself, so it cannot have the plugin's look; the Modes Page key has every *Look* option the other keys have. To start the page again from scratch, delete *Element IV Modes* under Profiles and press the Modes Page key: Stream Deck offers to add it again.

### Keeping the deck up to date

The amp doesn't report changes made on its own knob or in JDS Labs Core, so the deck can fall behind. To catch up:

- **Tap the strip** above the Volume dial. This re-reads the whole amp and updates the strip and every key. A long touch does the same.
- **Use any key or the dial.** Afterwards the plugin also re-reads whatever else on the deck may have changed.
- **Turn on Sync display** in the Volume dial's settings to re-read every 2, 5 or 10 seconds. Core can't connect while it is on.

Falling behind is only ever a matter of display. Before the first tick of a turn the dial asks which output is live and, when turning up, how loud it is, and a key checks the current state before it changes it, so nothing acts on an old reading.

### What the keys look like

Keys are matte black with a soft lift, like the Element's chassis. A key turns **amber** (the colour of the Element's volume ring) when what it controls is live or on: the active output, the active input, loudness, crossfeed, the LED, the active EQ profile, the mode in use. **Red** is muted. The optical input is **teal** with the red light you see in a real TOSLINK port. The picture on a key is drawn from the device's state, so Headphones/Speakers, USB/Optical, LED on/off and the three DAC filters each have their own image; the action list in the Stream Deck app shows the same tiles, so what you drag onto a key is what the key shows. Output, Input, Mute and LED carry no words: the picture and the colour say it. Nor does a Mode key, unless you give it a title. The Modes Page key is a dark tile with sliders (Back: an arrow) and is never lit, since it opens a page and has no state.

The first time the plugin runs with the device, and after a firmware update, it performs a short self-test (a few seconds; the sound mutes for about half a second) to learn how this firmware wants settings written. It remembers the result, together with what else has to outlive a restart: the output offset you had before muting, your LED mode, the names of the EQ profiles. All of that is kept in the Stream Deck app's settings for the plugin, so it survives an update of the plugin, and in `state.json` in the plugin folder.

## Requirements

- Stream Deck software **7.1 or newer** (the plugin uses SDK 3; Stream Deck bundles its own Node.js, you do not need to install Node).
- Element IV firmware **2.1.3 or newer**; used with **2.4.0**, the current firmware (JDS Labs: v2.1.0 has a known bug fixed in 2.1.3). Update from Core → Device Settings → Firmware. 2.4.0 adds a UAC Mode of *Auto*: set it to UAC2, or turn on the plugin's *Keep the Element in UAC2* option (see Troubleshooting).
- The Element IV connected by USB to the same computer as the Stream Deck app, in UAC2 mode (the serial port is not available in UAC1/console mode).

Two things in JDS Labs' doc do not match firmware 2.1.3. The settings commands are spelled `update` / `audition` there, but the firmware is case-sensitive and answers `"Invalid action requested"` to those; it accepts `Update` / `Audition`, which is what Core sends (together with `"Format Output": true`), so that is what the plugin sends. Core also writes a single changed setting as a partial patch with a bare value, e.g. `{"Configuration":{"General":{"Input Mode":"SPDIF"}}}`, which the plugin does too.

How the wire protocol actually works (also not in the doc): the firmware collects bytes and only parses them when a NUL byte (`\0`) arrives, and it ends its own replies with a NUL. The plugin sends that terminator, flushes any leftover bytes when it opens the port, and if a device ever stays silent it probes the other common framings and speeds once and remembers what worked. The firmware answers one buffered command per terminator, so when a reply turns out to be for something left in its buffer (a "late reply" line in the log), the plugin drains the backlog with bare terminators and re-sends at once instead of waiting out a timeout.

## Install (Windows)

**With the installer:** double-click `com.awot.element-iv.streamDeckPlugin` and confirm in the Stream Deck app.

**By hand:**

1. Quit the Stream Deck app: right-click its tray icon → **Quit** (closing the window is not enough, it keeps running in the tray).
2. Unzip. Copy the folder `com.awot.element-iv.sdPlugin` to `%APPDATA%\Elgato\StreamDeck\Plugins\` (paste that path into Explorer's address bar), replacing the old one if there is one. The `node_modules` folder inside is required; it already contains the Windows serial driver binding.
3. Start the Stream Deck app again. It only scans the Plugins folder at launch.

**Then:**

1. Quit JDS Labs Core (the native app) and close any Core browser tabs for the first start. Only one program can hold the COM port at a time.
2. In the Stream Deck app, find the **Element IV** group in the actions list on the right.
3. Drag **Volume** onto a dial. In the settings panel, leave COM port on *Auto-detect* (the Element IV is picked by its USB ID; the entry shows a ✓). Turn the dial: the strip shows the current volume.
4. Drag **EQ Profile** onto a key, pick a profile from the dropdown (it reads the list from the device). One key per profile.
5. Optional: a **Mode** key per way you use the amp. Pick a symbol, what it should set and, if you want one, a title.
6. Optional: a **Modes Page** key, to keep the Mode keys on a page of their own (see *The Modes page*).

Your keys, dials and their settings belong to the Stream Deck app's profiles and survive an update of the plugin; so does what the plugin has learned about your amp.

macOS works the same way; the plugin folder goes in `~/Library/Application Support/com.elgato.StreamDeck/Plugins/`.

From a clone of this repository instead of the zip: `node_modules` is not checked in, so run `npm install` inside `com.awot.element-iv.sdPlugin` first (Node.js 24 on your PC, once), then copy the folder as above.

## Using Core at the same time

By default the plugin opens the COM port only when a key or dial needs it and releases it 15 s later, so Core can connect in between. If Core is open when you turn the dial, the strip shows **Port busy**. Close Core and the strip recovers by itself within half a minute; the plugin looks again every few seconds and gives the port back right after reading.

Turning on **Keep port open** or any **Sync display** interval makes the deck faster and keeps the volume display in sync with the physical knob, but Core cannot connect while Stream Deck runs. Turn it off before an EQ session.

## Troubleshooting

Log file: `%APPDATA%\Elgato\StreamDeck\Plugins\com.awot.element-iv.sdPlugin\logs\com.awot.element-iv.0.log`. It holds what was done and what went wrong; when something fails, the last messages to and from the amp are written along with it. To log every message as it happens, turn on **Detailed log** on the Volume dial's panel.

When the amp is switched off, unplugged, or the computer comes out of sleep, the strip says **No device** and fills in again by itself once the amp is back, usually within ten seconds.

| Symptom | Cause / fix |
|---|---|
| Strip shows **No device** | Auto-detect found no port with the JDS Labs USB ID. Is the amp on? Then check Device Manager → Ports for "USB Serial Device (COMx)". Pick the port manually in the Volume settings. |
| **Port busy** | Core (app or browser tab) holds the port. Close it. |
| **No device** after a firmware update, every key shows the warning triangle, Device Manager lists no COM port | Firmware 2.4.0 sets UAC Mode to *Auto*; in Auto the Element can come up as UAC1, which has no serial port (Core cannot connect either). Unplug the Element's USB cable and plug it back in, then set UAC Mode to UAC2 in Core, or turn on **UAC mode → Keep the Element in UAC2** on the Volume dial's panel so the plugin does it for you. |
| **No reply** on every command | The device is on the port but not answering. The dial shows "Probing…" for ~15 s while the plugin tries the other framings and speeds; if that also fails, check that Core can still talk to the device, power-cycle the Element IV, and look at the log, which shows the last bytes received. |
| A key flashes the warning triangle, the strip is fine | The device refused the change (`"Status": false`). The full reply is in the log (and in `last-response.json` for the Send JSON key). |
| Strip shows **npm install** | The `node_modules` folder is missing or damaged. Reinstall the plugin folder, or run `npm install` inside it (needs Node.js 24 on your PC). |
| Volume on the strip lags behind the physical knob | Expected: the device does not push changes. Tap the strip to re-read, or set a Sync interval. Turning the dial is safe either way: it checks first. |
| Nothing in the Element IV group works after a Stream Deck update | Open the log; if it mentions `ERR_NOT_SUPPORTED`, Stream Deck is older than 7.1. Update it. |

## Development

Everything is plain JavaScript (no build step). In `bin/`:

| File | What it is |
|---|---|
| `device.js` | The protocol: port auto-detect, NUL framing, command spacing, buffer flush, framing probe, Windows `mode` reset of the port's DCB. |
| `amp.js` | What is known about the amp and how old it is; the one queue for everything that changes it; losing and finding the amp. |
| `plugin.js` | The actions: deck events in, painted keys and strip out. |
| `volume.js`, `settings.js`, `selftest.js`, `store.js`, `recorder.js` | Volume arithmetic, the settings tree, the self-test, the restart memory, the log's flight recorder. |
| `key-image.js`, `strip-background.js`, `app-profiles.js`, `raster.js` | Key looks and strip backgrounds. |
| `modes-page.js` | What is on the Modes page. `node test/make-profile.mjs` writes it to `profiles/Element IV Modes.streamDeckProfile`, in the layout of a profile exported from the Stream Deck app; `node test/make-profile.mjs --check` says whether that file is up to date (the unit checks fail if it is not). |

The settings panels are in `ui/`. Their component library is bundled, so they work without internet: `ui/sdpi-components.js` is [sdpi-components](https://sdpi-components.dev) 3.0.2, MIT licence, © Corsair Memory Inc. and contributors.

Tests, all against simulated hardware:

```
node test/e2e.mjs        the real plugin process between a mock Stream Deck app and a simulated Element IV (about 80 s)
node test/soak.mjs 600   random use and random trouble, checking the safety rules at every command
node test/simulate.mjs   the protocol layer alone, including the framing probe and the self-test
node test/units.mjs      volume arithmetic, queue and claims, restart memory, flight recorder, the Modes page profile
node test/looks.mjs      backgrounds and key images
cd com.awot.element-iv.sdPlugin && ELEMENT_IV_NO_CONNECT=1 node ../test/uac.mjs     the UAC2 pin
```

On GitHub, `.github/workflows/ci.yml` runs all of these except the soak test for every push, on Windows and on Linux, and then builds the installer. For a tag such as `v1.9.0` it also attaches the installer and `element-iv-streamdeck.zip` to a release of that name; the tag has to be the version in `manifest.json`.

`npx @elgato/cli validate com.awot.element-iv.sdPlugin` checks the manifest and layout; `npx @elgato/cli pack com.awot.element-iv.sdPlugin` makes the installer. `.sdignore` in the plugin folder lists what the installer leaves out: the Stream Deck library's own documentation (23 MB of pictures) and the files the plugin writes while it runs.

The icons are cut from the supplied artwork `test/icons-source.jpg` (`test/icons-source-modes.jpg` for the Mode keys, `test/icons-source-plugin.jpg` for the plugin icon) by `python3 test/extract-icons.py com.awot.element-iv.sdPlugin`: it finds the tile grid itself (four rows of 5, 6, 5 and 5 tiles in the order listed in the script; two rows of five on the Mode sheet), crops each tile with its glow, makes the sheet background around it transparent and paints over any label or heading text caught in that margin (a smooth fill from the glow around it); nothing is redrawn, with one exception: the four tiles a Mode key shows until you pick a symbol are drawn by the script. `docs/keys.png` in the README is assembled from all these images by `test/keys-sheet.py`. The same tiles become the action-list icons, and each symbol is lifted off its tile once more for the key-background options. On the keys with a label the drawing alone (waveform, faders…) is scaled to 72 % and lifted so its centre sits at 44 % of the tile's height; the tile is filled in behind it from its own surrounding fill, and the tile itself, its glow and colour stay full size. This keeps the label, which the plugin draws on the lower part of the key, clear of the drawing. Output, Input, Mute and LED have no label, so their tiles are used exactly as drawn on the sheet, full size (`NO_LABEL` in the script; `label: ""` in `plugin.js`). A Mode key has three versions of each tile, for no title, one line and two lines (smaller again, and higher), and the plugin picks one by the title. Loudness and Crossfeed carry a one-line label with no "on"/"off": the tile's colour already says which it is. The plugin's own icon (marketplace and category icon) is the last tile of a second sheet, `test/icons-source-plugin.jpg`; the script uses only that tile of it.

To add a toggle for another setting: look up its path in a `Describe` dump (an empty **Send JSON** key writes one), add an entry to `settingKeys` in `plugin.js`, an action to `manifest.json` and its states to `ui/key.html`.

## How it was built

I used an AI coding assistant to help build this project.

## Licence

MIT, see [LICENSE](LICENSE). The bundled sdpi-components library keeps its own MIT licence, in `com.awot.element-iv.sdPlugin/ui/sdpi-components-LICENSE.md`.

This is an independent project, not affiliated with or endorsed by JDS Labs or Elgato.
