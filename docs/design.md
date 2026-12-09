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

## How it is tested

There is no amp in a test run, so the tests build one. `test/rig/` starts the **real plugin process** with the real Stream Deck SDK and puts it between a mock of the Stream Deck app (a WebSocket server that plays events and records what the plugin draws) and a simulated Element IV that frames, buffers and answers like the firmware. Only the operating system's serial driver is replaced; the stream class above it is the original, because that is where the "callback that never comes" lives.

- **`e2e.mjs`**: some fifty checks, one situation each, down to "the headphones were at −45 dB *at the moment* the output was switched".
- **`soak.mjs`**: random use and random trouble. After every command it checks the rules that may never be broken (no step above the ceiling, headphones never go live above −40 dB), and after every round that the deck shows what the amp has. To see whether it can fail at all, it was run against deliberately broken copies of the plugin.

What this cannot show is how the real amp and Windows behave in places the simulation has wrong. For that reason the byte sequences that are known to work with the real device, including how the port is opened, were left exactly as they were.

## Questions worth having an answer to

**Why is the dial's target not just sent as an absolute level?** The protocol has no such command. `Set Volume` walks there in relative steps and stops on the levels the amp reports, not on its own sums.

**Why 2.5 seconds?** Long enough that a continuous turn asks only once, short enough that nobody walks to the amp, turns the knob and comes back to the deck in between.

**What if two keys change the same setting at once?** They queue. The second one reads the state the first one left and toggles that.

**Could the claim show something that never happens?** Yes, for as long as the operation takes, at most a few seconds when the amp hangs. Then the key goes back, with a warning. While the amp is known to be away, no claims are made.

**Why does the code of the Mode key say "scene"?** That was its name until 1.7.2. The Stream Deck app stores every key under its action's id, together with its settings, so those names are data on somebody's computer, like the columns of a database. What the user reads can be renamed at any time; what is stored can only be migrated or left alone, and here there was nothing to gain from migrating it.

**Why does the Mode key have a title field of its own when the app has one?** The size of the symbol depends on whether there is a title, so the plugin has to know that whenever it draws the key. The app's own title is not among the things it is told when a key appears, only when the user changes it, and it overrules the plugin's placement. As a setting it comes with the key, every time.

**What would break first if the amp had ten times as many settings?** The full `Describe` after every change. The next step would be reading back only the branch that was written, if the firmware offers that.
