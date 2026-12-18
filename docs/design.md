# How the plugin works, and why

The plugin connects two things that know nothing of each other: a Stream Deck, which sends events and draws what it is told, and an amplifier on a serial port, which answers JSON commands one at a time and never speaks first. Most of the difficulty is in that last part. What the plugin knows about the amp is always a *reading*, and a reading is out of date the moment somebody touches the knob.

```
Stream Deck app ⇄ plugin.js ⇄ amp.js ⇄ device.js ⇄ COM port ⇄ Element IV
                  actions,     state,    protocol
                  painting     queue
```

- **device.js** turns "send this command" into bytes and back: one command at a time, 200 ms apart (the pace JDS Labs' own app keeps), each reply matched to its command by an ID.
- **amp.js** holds the last readings with their age, and the only queue through which the amp is changed.
- **plugin.js** translates: an event on the deck becomes an operation on `amp`, and every change in `amp` repaints the deck. Painting never asks the amp anything, so it is instant.

## Decisions

### 1. Readings have an age, and whoever uses one says how old it may be

The dial has a ceiling: it must not turn the headphones above, say, 0 dB. The protocol has no "set volume to X", only "change by ±N dB". Adding +8 to a remembered −40 dB looks harmless; if the knob was turned to −3 dB in the meantime, the result is +5 dB on somebody's ears. Version 1.6 did exactly that.

So every read takes a maximum age: `readConfig(2500)` means "a reading from the last 2.5 seconds will do". The first tick after a pause asks which output is live and, when turning **up**, how loud it is. Turning **down** skips the second question, because too quiet is not dangerous and down should take effect sooner.

*Why not poll all the time?* Holding the port open locks out JDS Labs Core, which is where the EQ is made. Polling is an option, not a requirement for being safe.

*And the keys that were not pressed?* After everything the user does, `attempt()` asks for a refresh of whatever is on the deck and older than 2.5 seconds. Each of those readings queues on its own, so the next press gets in between, and after a turn of the dial the refresh waits until it has been quiet for a second. Being up to date is worth a few commands, but never a delayed tick.

### 2. A volume step runs exactly once

`UpdateVolume +6` is a relative change. If its answer gets lost, there are two ways to be wrong: repeat a step that did run (+12 dB), or drop one that did not. It is the same problem as a payment request that times out: never repeat it blindly, look at the account first.

- **Leftovers in the amp's buffer.** The firmware answers one buffered command per terminator byte, so an old command can use up the turn of a new one. The plugin drains the buffer with bare terminators. The trap: the new command is in that buffer too, and draining *runs* it. Version 1.6 then sent it again. Now the drain listens for the command's own ID; only if the buffer runs dry without it is the command sent again.
- **No answer at all.** The plugin reads the level. Changed: the step ran. Unchanged: it did not, and the dial still has it to do.
- **Telling the two apart.** A leftover has used up a command's turn if the amp sent anything after the command went out. That is counted, not timed. The answer before a command and the command itself can fall into the same millisecond, and up to version 1.9.2 a step whose own answer was then lost was taken for stuck behind a leftover, and sent again.

Everything else the plugin sends is absolute ("output = headphones"), so it can be repeated safely, and is, once, when the connection drops.

### 3. One queue for everything that changes the amp

Switching to headphones is a sequence: read the state, read the headphone level, turn it down to −40 dB, switch, read again. If a dial turn or another key gets in between, the safety is gone. `exclusive()` chains operations on one promise, so each runs when the one before has finished. It replaces locks, and it is what makes Multi Actions work, where the app fires four key presses within milliseconds.

Two refinements. Background reads join the queue one command at a time, so a key press never waits for a whole refresh. And when an operation finds the amp gone, the ones already queued behind it fail at once instead of each waiting out its own timeout.

### 4. Show the request over the reading, not in it

A key press takes 0.2 to 0.7 seconds to be confirmed, which feels broken; people press again. So the key changes immediately. The usual way is to write the expected value into the state and undo it on failure, and the undo is where it goes wrong: two quick presses, the first fails, what is "before"?

Here the readings are never touched. A press places a *claim* over a setting ("show this as ON"), and painting looks at claims first, readings second. When the operation ends, for whatever reason, the claim is dropped and the reading shows again. There is nothing to undo. With several claims on one setting the newest wins, so mute-unmute in quick succession does not flicker.

The dial works the same way: the strip shows the confirmed level plus what has been turned and not yet applied.

### 5. Failing is a state, not an event

The amp is switched off every night. So "cannot be reached" is something `amp` *is*, with a reason the strip can show, and a retry that backs off: 2 s, 3 s, 5 s … up to 8 s while the amp is not on the bus (that only looks at the list of ports) and 30 s while the port is busy or silent. Only something the user did can flash a warning.

Two bugs in version 1.6 are worth knowing, because neither shows in normal use:

- **Two promises for one exchange.** It waited for "written" and then for "answered". When the write failed, nobody was left to handle the second promise; its rejection was unhandled, and Node ends the process for that (the Stream Deck SDK catches the first one, not the second). Now one promise covers the whole exchange, and write error, timeout, closed port and reply all end that same one.
- **A callback that never comes.** `serialport` parks a write to a closed port until the port is opened again, which for a discarded port object is never. One unplug at the wrong moment, and the queue waited forever. Every wait on the driver now also ends when the port closes or a time limit passes.

### 6. Keep the log quiet and the evidence complete

Logging every byte made problems explainable and cost megabytes an hour (8 against the simulated amp, whose answers are shorter than the real one's). The protocol layer now writes into a ring of the last 40 messages, and a failure writes that ring to the log in front of the error: the detail is there exactly when it is needed.

### 7. What has to outlive an update is kept twice

The plugin learns a few things it cannot simply ask for again: how this firmware wants settings written (a self-test that mutes the sound for half a second), which LED mode to come back to, and the output offset an output had before it was muted. The last one matters most. Without it, unmuting can only guess 0 dB, which may be louder than the user ever had it.

Up to 1.8 these were files in the plugin folder, and installing an update replaces that folder. So they now also go into the Stream Deck app's settings for the plugin, which survive an update. Why not only there? Because the two places fail in different ways. `set()` on the file resolves when the fact is on disk, so the offset is safe *before* the amp is muted. A message to the app has merely been sent; when the app writes it down is the app's business.

Two copies need a rule for which one counts. Each carries a count of the changes made to it, and the higher count wins: a new plugin folder starts at zero and takes over the app's copy, and a file left by an older version is one change ahead of nothing and is sent to the app.

The app's settings are also one object shared with the settings panels, and a panel writes back all of it as it last saw it, the plugin's entry included. The plugin is the only one that ever changes that entry. So when it is handed a count lower than its own, it writes its copy again. It is the version number of optimistic locking, with the roles simpler than usual: nobody is refused, the owner repairs.

The file is replaced in one go: written beside itself and renamed over the old one, so it is never half there. On Windows that renaming is refused while another program has the file open, a virus scanner looking at what was just written, for one. It lasts milliseconds. So a write that is refused for that reason is tried again, a few times with growing pauses that add up to under half a second, because a key press is waiting for it: a mute does not go to the amp before its offset is safe. What fails for another reason is not tried again; it would fail again. And a write that fails after all is logged and no more than that: the fact is still in the plugin's memory and in the app's settings, and the next write takes it along. This came up in a test, which read the file at the moment it was replaced.

### 8. A second press of a Mode key goes back, to one remembered setup

A mode could be set and never left: the only way out was another mode. Now a press of a lit Mode key puts the amp back the way it was before modes were picked.

*One setup, not a row of them.* After Game, then Movies, then Music, a second press of Music goes to the setup from before Game, not to Movies. Stepping back through the modes one at a time was considered and turned down: what the second press is for is "what I had", and that is one thing.

*Only what modes changed is kept* (`bin/home.js`). A mode pressed from a setup of the user's own starts a record; each further mode adds what it changes, and what is in the record already stays, because it is older and so it is from before. An empty record is not kept: a mode the amp was already set like has nothing to go back to. What a mode changed is found by comparing everything a mode can change before and after it, not by reading the key's settings. An EQ profile can bring its own loudness and crossfeed along, and those are put back too. One thing is recorded that did not change: the level of the output that was left, because that is the loudest it may be when it comes back.

*The record is good while the last mode is still in use.* It holds that mode's settings (`via`), so "is there a way back" is asked the way "is the key lit" is, and it has the same answer after a restart, after the key has been moved or renamed, and when a second key sets the same things. Anything set by hand that takes the last mode out of use ends it, and the next mode starts a record from where the amp is then. The dial does not, because the level does not count for a key being lit.

*The amp is asked before the press is decided*, inside the operation, with readings no older than a key press allows. What the deck shows can be behind the amp's own knob. The key changes at once all the same (decision 4): the claims are placed on a guess from the last readings, and replaced if the fresh readings say otherwise.

*Back in the order a mode is set in:* quieter first; the EQ profiles, the one step the amp can refuse, before anything is switched; loudness and crossfeed of the output that is left while it is still live, through their keys' own code; input; output; the other switches and the LED; louder last. A refusal on the way leaves the record as it was.

*The levels in the record are limits, not goals.* Everything else is simply put back, but the record can be many modes old, and a level is the one setting that can startle. A whole day of going from mode to mode, other headphones since the morning, and then a press that takes the output being listened to back up to the morning's level: that must not happen. So no output is left louder than it was before the modes, and one is turned up in two cases only. An output that comes back has been turned down to the level an output may come on at, and is turned up again to where it was set a moment ago; that undoes the plugin's own step and nothing else. And if the mode that was set last put a level of its own in place of another (kept apart in the record as `own`, and replaced by every further mode), that one is brought back: taking back *Night at −45 dB* is what the second press of Night asks for, which cannot be said of a level from three modes ago. Neither goes above the ceiling of the dial. The output that is not live at the end is only ever turned down.

*A press goes back only when it would find nothing to set.* The level does not count for a key being lit, so Day at −25 dB and Night at −45 dB are lit together, and a press of Night while Day is set has to turn the volume down. A lit mode with a level therefore leads back only while the output is at that level. The exception is the mode that was set last: where its level has been turned to since is the dial's business, and its second press goes back from wherever that is (`leadsBack` in `bin/home.js`).

*It is one more thing that outlives an update* (decision 7): the record goes into `state.json` and into the app's settings for the plugin.

*Not in a Multi Action.* A Mode step there sets its mode every time. A step that went back on every second run would make the same Multi Action do two different things.

*What it does not cover.* A mode that fails half-way (the cable pulled between two of its steps) leaves the amp between two setups, and nothing is recorded for it. The next press of the key completes the mode and remembers the setup it starts from then, so what the failed press had already changed is not gone back to. A way back that fails before anything was switched keeps its record, and the next press tries again. One that fails later leaves the mode out of use, so the next press sets the mode again, from where the amp is then.

Two things followed from it. A mode that is nothing but a level had no state to be lit by and was never lit; it is now in use while the live output is at its level, which is also what tells a second press from a first. And writing the way back showed a fault in the way there: input and output are in the same group of settings, and firmware that resets what a write leaves out is sent the whole group as it was read. Two such writes from one reading, and the second takes back the first, so a mode with both ended on the old input. The group is read again in between (`reread`), on that firmware only.

### 9. The Modes page is a profile that comes with the plugin, not a folder

Mode keys pile up, and the natural place for them is a page of their own. A Stream Deck folder is that, but the app draws a folder's key: a picture can be set on it by hand, and that is all. None of the *Look* options, no title placement, nothing the plugin can draw. So the key that opens the page has to be one of the plugin's actions, and an action can open a page in one way only: `switchToProfile`, which reaches nothing but the profiles the plugin brings along (the manifest's `Profiles`). With no profile named it goes back to the one before, which is what the Back key on the page does. One action, *Modes Page*, does both, set by a choice in its panel.

The profile is written by `test/make-profile.mjs` from `bin/modes-page.js` rather than exported by hand from the app, so the page is in the code and reviewed with it. It copies the layout of real exports byte for byte where it counts: a `package.json` at the root and the profile inside a `Profiles/` folder. The LG C6 plugin learned that the hard way: without them, the app accepts the file and shows an empty page.

*What may never change.* The app adds a bundled profile once, under its name, and from then on the page is the user's. Its name (`profiles/Element IV Modes`) and its ids stay as they are, so that an update never offers a second, empty Modes page. A different page would need a new name.

*The title is a setting.* For the same reason as on the Mode key (see the questions below): the size of the symbol depends on it. Unlike the Mode key it starts as a word, *Modes* or *Back*, written into the settings when the key first appears, so the panel shows it and clearing it means no title. Turning a key from one into the other swaps that word, and leaves a title of the user's own alone.

## How it is tested

There is no amp in a test run, so the tests build one. `test/rig/` starts the **real plugin process** with the real Stream Deck SDK and puts it between a mock of the Stream Deck app (a WebSocket server that plays events and records what the plugin draws) and a simulated Element IV that frames, buffers and answers like the firmware. Only the operating system's serial driver is replaced; the stream class above it is the original, because that is where the "callback that never comes" lives.

- **`e2e.mjs`**: some eighty checks, one situation each, down to "the headphones were at −45 dB *at the moment* the output was switched".
- **`soak.mjs`**: random use and random trouble. After every command it checks the rules that may never be broken (no step above the ceiling, headphones never go live above −40 dB), and after every round that the deck shows what the amp has. To see whether it can fail at all, it was run against deliberately broken copies of the plugin.

Every push to GitHub runs all of it but the soak test, on Linux and on Windows. Windows matters: it is where the plugin lives, and until 1.9 the tests had only ever run on Linux.

What this cannot show is how the real amp and Windows behave in places the simulation has wrong. For that reason the byte sequences that are known to work with the real device, including how the port is opened, were left exactly as they were.

## Questions worth having an answer to

**Why is the dial's target not just sent as an absolute level?** The protocol has no such command. `Set Volume` walks there in relative steps and stops on the levels the amp reports, not on its own sums.

**Why 2.5 seconds?** Long enough that a continuous turn asks only once, short enough that nobody walks to the amp, turns the knob and comes back to the deck in between.

**What if two keys change the same setting at once?** They queue. The second one reads the state the first one left and toggles that.

**Could the claim show something that never happens?** Yes, for as long as the operation takes, at most a few seconds when the amp hangs. Then the key goes back, with a warning. While the amp is known to be away, no claims are made.

**Why does the code of the Mode key say "scene"?** That was its name until 1.7.2. The Stream Deck app stores every key under its action's id, together with its settings, so those names are data on somebody's computer, like the columns of a database. What the user reads can be renamed at any time; what is stored can only be migrated or left alone, and here there was nothing to gain from migrating it.

**Why does the Mode key have a title field of its own when the app has one?** The size of the symbol depends on whether there is a title, so the plugin has to know that whenever it draws the key. The app's own title is not among the things it is told when a key appears, only when the user changes it, and it overrules the plugin's placement. As a setting it comes with the key, every time.

**Why does a Mode key go through the Loudness key's code instead of writing the setting itself?** So that one place knows how a setting is changed: which state means what, what has to be remembered first (the LED mode), which command spares the flash. That place is `SettingKey.apply()`. A key press wraps it in an operation of its own (`run()`); a Mode key calls it inside the operation it already has. It could not call `run()`: an operation queued from inside another one waits for the queue it is standing in.

**Why is the symbol coloured in code and not in the artwork?** A key's look can be the symbol alone, on black for one. The tile, which is what shows the state by colour, is then gone, so the symbols that are the same drawing in both states take the colour along: Mute is red while muted; Mode, EQ Profile, Loudness and Crossfeed are amber while in use. That is a rule, not a drawing. As a rule it is two constants and `tinted()` in `raster.js`, ten lines that keep each pixel's light and shade and replace its colour, and it holds for every symbol in every size, also for one that is added later. As artwork it would be twenty-two more pictures to make again whenever a symbol or the colour changes.

**What would break first if the amp had ten times as many settings?** The full `Describe` after every change. The next step would be reading back only the branch that was written, if the firmware offers that.
