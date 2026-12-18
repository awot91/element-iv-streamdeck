# Changelog

## 1.11.0

- **New: a Modes page, and a Modes Page key that opens it.** The page comes with the plugin as a Stream Deck profile, *Element IV Modes*, for your Mode keys: a Back key at the top left and the Volume dial, with seven keys left free. A Stream Deck folder does the same job, but the app draws a folder's key itself, so it could not have the plugin's look. The Modes Page key is the plugin's own: a dark tile with sliders, titled *Modes*, with every *Look → Background* option the other keys have (on black, on the app's background, on a colour, on a picture, or a picture of your own).
  - The first press asks Stream Deck to add the profile and then opens it. Put your Mode keys on it, for instance by copying them from your folder and pasting them there.
  - Back is the same action, set to *Goes back* in its settings. It returns to the profile you came from.
  - The title is a setting of the key, as on Mode keys: type your own, or clear it for a larger symbol. A key turned from Modes into Back (or the other way) changes its title with it, unless you gave it one of your own.
  - The Modes page is for the Stream Deck + only.

## 1.10.1

- **A write that Windows refuses for a moment is tried again.** The plugin keeps a few facts in a file of its own: the offset under a mute, your LED mode, what there is to go back to from a mode. Windows does not let a file be replaced while another program has it open, a virus scanner for one, and the write then failed. Nothing was lost by that, because the same facts also go to the Stream Deck app's settings, but the file stayed behind until the next write. The write is now tried again a few times, all within half a second.

## 1.10.0

- **A second press of a lit Mode key goes back.** When a Mode key is pressed, the plugin now remembers how the amp was set just before: output, input, EQ profile, loudness, crossfeed and the LED, as far as the mode changes them. Pressing the key again while it is lit puts that back. Until now a mode could only be left by pressing another one.
  - Going from one mode to the next does not replace what is remembered. After *Game*, then *Movies*, then *Music*, a second press of *Music* goes straight back to the setup from before *Game*.
  - A mode the amp was already set like has nothing to go back to. If the amp was in *Game*'s setup and you press *Movies*, a second press of *Movies* goes back to *Game*'s setup.
  - Setting something by hand that the last mode set (the input, say) ends it: the key goes dark, and the next mode remembers the setup it is pressed from. The dial can be turned freely.
  - **The volume is handled with more care than the rest**, because what is remembered can be many modes old. Going back leaves no output louder than it was before the modes, and it turns one up in two cases only. Headphones that come back come on at −40 dB or lower, as with any switch to them, and are then turned up again to where they were set. And if the mode you go back from had put its own volume in place of yours (*Night* at −45 dB), yours is brought back. Neither goes above the dial's ceiling. Otherwise the volume you are listening at stays as it is.
  - The way back has the safe order of the way there: quieter first, the EQ before anything is switched, louder last.
  - Two Mode keys that differ only in their volume are lit at the same time. A press of the one whose volume is not set yet sets it. A lit key goes back only when there is nothing left for it to set.
  - If an EQ profile to go back to has been deleted, the key warns, nothing is switched, and what is remembered is kept.
  - What is remembered is kept across restarts and updates of the plugin.
  - In a Multi Action a Mode step sets its mode every time, as before.
- **A Mode key that sets nothing but a level lights up** while the live output is at that level. Until now such a key was never lit.
- **Fixed: a mode with both an input and an output could end on the old input.** This was on firmware that has to be sent a whole group of settings at a time (the self-test finds out which kind an amp has): the write of the output took back the write of the input.

## 1.9.3

- **A volume step can no longer go out twice after a lost answer.** To tell an answer that never came from one that was spent on an earlier command, the plugin compared times to the millisecond. If the answer before a volume step arrived in the very millisecond the step was sent, and the step's own answer was then lost, the step was sent a second time. Answers are counted now. A step without an answer is never repeated: the level is read to see whether it ran.
- **An amp that is unplugged in the millisecond of its last answer is shown as gone.** The same comparison could miss it, and the keys then kept their last state until the next press.

## 1.9.2

- **EQ Profile, Loudness and Crossfeed show their state by colour too** when the symbol stands without its tile (*Look → Background* set to black, the app's background, a colour or a picture): amber while the profile is in use or the setting is on. Until now they were only brighter than when off. Output, Input, DAC Filter and LED stay as they are, because each of their states has a drawing of its own.

## 1.9.1

- **Mute and Mode show their state by colour when the symbol stands without its tile.** With *Look → Background* set to black, the app's background, a colour or a picture, the speaker is now red while muted, and a Mode key's symbol is amber while the mode is in use. Until now the colour was only in the tile: on black a mode in use was a slightly warmer white than one that is not, and the muted speaker differed by its stroke alone. The plugin's own keys look as before.

## 1.9.0

- **The plugin remembers across updates.** The offset you had before muting, your LED mode, the EQ names and the self-test's result are now also kept in the Stream Deck app's settings, so installing a new version no longer starts over. Until now an update ran the self-test again (the sound dropped for half a second), and a mute that was on during the update lost the offset to go back to. After installing 1.9.0 the self-test runs one last time.
- **Mode keys can switch loudness, crossfeed and the LED** on or off, e.g. *Night* = speakers at −45 dB with loudness on and the LED off. They are set on the output the mode ends on, after its EQ profile and before the volume goes up, and they count for whether the key is lit.
- **Room for a two-line title on a Mode key.** A title of more than ten letters wraps, and the picture is then smaller and higher, so the words no longer run across it. A third line still does.
- Stream Deck library 3.0.7 (was 3.0.3). This clears two known weaknesses in libraries it brings along.
- The self-test's result is no longer in `capabilities.json`, so deleting that file no longer runs the test again. It runs again by itself after a firmware update.
- For development: GitHub runs the tests for every push, on Windows and Linux, and attaches the installer to a release for a version tag.

## 1.8.1

- **New pictures for the Mode keys:** a D-pad, notes, a desktop PC, a film camera and a sleeping moon. *Game* is now called *Game Mode* in the list of symbols.
- **Using the deck brings all of it up to date.** After a key press or a turn of the dial, the plugin also re-reads the EQ profile and the level if they may have changed on the amp. Until now an EQ key could stay behind, and the strip could show *Headphones —* with no level, until you tapped it.
- The icons in the Stream Deck app's action list no longer have specks of the artwork's captions under them.

## 1.8.0

- **The Scene key is now called Mode, and every Mode key has its own symbol:** Game, Music, PC, Movies or Night (plain tiles until you pick one).
- **A title is optional.** Without one the symbol fills the key. With one, typed in the key's settings, the symbol is smaller and the title sits under it.
- Scene keys you already have are Mode keys now and still set what they did. They no longer label themselves (*Optical*, *Phones*). If one keeps showing a title you typed in the Stream Deck app itself, delete that key and drag in a new one.
- Fixed: changing a background twice in quick succession could end on the first choice instead of the last.

## 1.7.2

- **The Mute key has no words any more:** a speaker, or a struck-out one on red.
- The Mute and LED symbols are full size, as drawn, like Output and Input.
- The lit keys no longer show faint remains of the artwork's captions ("LED on", "Speakers live") along their lower edge.

## 1.7.1

- While the output is muted, the strip keeps its words: the text turns red and the bar grey. In 1.7.0 it said *Phones muted*.

## 1.7.0

### New

- **Press the dial to mute.** The strip says *Phones muted* in red and greys the level; press again and you are back where you were. Press, tap and long touch can each be set to mute, switch output, re-read or nothing. Until now a press re-read the volume; a tap still does.
- **Scene key:** input, output, EQ profile and volume in one press, e.g. *PS5* = optical + headphones at −45 dB. Lit while the amp is set that way.
- **Multi Actions work as expected.** A step such as *Output: Headphones* selects headphones; it used to toggle, whatever you had picked. Steps run one after the other.
- **The deck comes back by itself** after the amp was off or unplugged, after the computer slept, or when Core is closed. Until now it stayed on *No device* or *Port busy* until you touched it.

### Faster

- The strip follows the dial and a key shows its new state at once, instead of after the amp has answered (0.2 s for the dial and 0.7 s for a key when the port had been released, measured against a simulated amp). If the amp refuses or does not hear it, the key goes back.

### Safer

Found by running 1.6.6 against a simulated Element IV:

- **The dial's ceiling did not hold after the amp's own knob had been turned up.** The plugin added its steps to the level it remembered: with a ceiling of 0 dB, headphones ended up at +5 dB. It now asks for the level before turning up.
- **After the amp's knob button had switched the output, the dial, the Set Volume key and the re-read kept working on the other one.** They now ask which output is live.
- **`45` instead of `-45` on a Set Volume key jumped to 0 dB,** the loudest level the key allows. It now means −45 dB.
- **A volume step could be applied twice** when old commands were still sitting in the amp's buffer (+6 dB became +12 dB). Each step now runs exactly once, also when its answer is lost.
- **Unmuting after a restart of the plugin set the output offset to 0 dB,** louder than before for anyone who uses an offset. The offset is now remembered on disk.

### More reliable

- Unplugging the amp while the dial was being turned could hang every key until the Stream Deck app was restarted, or end the plugin the second time it happened.
- With *Sync display* on and the amp off, the dial flashed the warning triangle every few seconds. Warnings now only follow something you did.
- EQ Profile keys follow profiles changed in Core when *Sync display* is on, like the other keys.
- Two quick presses on a toggle count as two.
- The LED key gives back the LED mode you had (*5 min standby*, *with screen*) instead of always *on*.
- The settings panels no longer need an internet connection.
- The log is quiet. It held every byte, megabytes an hour with the sync on; now it holds what was done and what went wrong, with the last messages before a failure. *Detailed log* on the Volume dial's panel brings the rest back.
- A background changed in the Stream Deck app shows up by itself with the sync off, too.

Unchanged: the commands on the wire, the way the port is opened, and every existing image.

## 1.6.6

- Opt-in *Keep the Element in UAC2* for firmware 2.4.0.
