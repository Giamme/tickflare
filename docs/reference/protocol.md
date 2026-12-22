# Wire protocol

Rooms and clients talk over one WebSocket per player, in JSON text frames. `tickflare/client` speaks this protocol for you; this page is for writing a client in another language, and for reading frames in your browser's developer tools.

The protocol is at version 5. A client says which version it speaks with `v` in the query when it connects, `?v=5`, and the room's `welcome` frame says which one it will use on that connection: the one asked for, or its own latest if that is older. A client that does not say is spoken to in version 1, so a client written for version 1 goes on working. Version 2 added [array patches](#patches). Version 3 added [presence as changes](#presence). Version 4 added [the room's clock](#the-room-s-clock). Version 5 added [commands that outlive a connection](#commands-that-outlive-a-connection) and [spectators](#spectators).

Offer `permessage-deflate` when you connect, as browsers do. Cloudflare then compresses the frames, which makes patches of rounded numbers four to five times smaller on the wire; a client that does not offer it is sent them as they are. If your WebSocket library cannot do that, ask for [binary patches](#binary-patches) instead, which are a little over a third of the size of the JSON ones.

## Connecting

Open a WebSocket to `/rooms/<roomId>` on your Worker, with whatever your gateway's `authenticate` expects, usually a join token: `wss://my-game.example/rooms/lobby?token=<token>`. If the gateway turns the request away, the upgrade fails with its HTTP status (401, 400). If the room turns the player away, the socket opens and is closed at once with one of the [close codes](#close-codes).

The room's first frame on every connection, reconnects included, is `welcome`. A connection that asked to [watch](#spectators) gets `spectating` in its place.

## Client to room

| Frame | Meaning |
| --- | --- |
| `{ "t": "cmd", "id": 1, "data": … }` | A command. `data` is what `parseCommand` receives. `id` is any whole number unique on this connection, echoed in the answer. A client that [names itself](#commands-that-outlive-a-connection) counts upwards from 1 |
| `{ "t": "leave", "id": 2 }` | Give up the seat. Answered like a command; on `ack` the room closes the connection |
| `ping` | A plain text keepalive. The runtime answers `pong` without waking the room |

Send a `ping` every 25 seconds or so. A connection that hears nothing back for a whole interval is best treated as dead.

The room does the same from its side while it is ticking, or while packets go through a [relay room](#relay-rooms): a connection that has sent nothing for two minutes, neither a frame nor a `ping`, is closed with code 4100. A room that sleeps closes nobody. A game can change the two minutes with `silentAfterMs`, so a client written for one game should not send its `ping`s much further apart than every 25 seconds.

## Room to client

| Frame | Meaning |
| --- | --- |
| `{ "t": "welcome", "v", "you", "seq", "tick", "tickRate", "patchRate"?, "ms"?, "epoch"?, "c"?, "from"?, "refused"?, "state", "players" }` | First frame on every connection |
| `{ "t": "spectating", "v", "you", "tickRate", "patchRate"?, "delay", "players" }` | First frame on the connection of a [spectator](#spectators) |
| `{ "t": "patch", "seq", "tick", "from"?, "c"?, "p" }` | The state changed: only the difference from what this player last received |
| `{ "t": "state", "seq", "tick", "c"?, "state" }` | The state changed, and this is the player's whole view: the room does not know what they hold, or the view is not an object |
| `{ "t": "presence", "players" }` or `{ "t": "presence", "set"?, "gone"? }` | Someone joined, dropped, came back or left: see [Presence](#presence) |
| `{ "t": "clock", "tick", "ms"?, "epoch"? }` | Version 4: where the room's clock is, or that it stopped: see [The room's clock](#the-room-s-clock) |
| `{ "t": "ack", "id", "seq", "tick"? }` | The command or leave with this `id` was applied, and the view the player holds shows it |
| `{ "t": "reject", "id", "reason" }` | The command or leave with this `id` was refused; nothing changed |
| `{ "t": "msg", "d" }` | A message the room sent with `send` or `broadcast` |
| `{ "t": "error", "reason" }` | The room couldn't read a frame at all |

Fields:

- `you` is this player's id. `players` is everyone with a seat, in join order: `[{ "id": "…", "connected": true }]`.
- `seq` counts changes to the state. A `state` or `patch` carries the `seq` of the change it brings the player up to. That need not be the next one: a ticking room sends one patch for all the changes since the last tick, and a change that leaves a player's view as it was is not sent to them at all.
- `from`, on a patch sent outside a simulation, is the `seq` of the view the patch is a patch of. A client whose view is of another `seq` has missed something. It must not apply the patch; the way back is to reconnect, which begins with a `welcome` and the whole view. A ticking room leaves `from` out.
- `tick` and `tickRate` are the ticks run so far and the ticks a second; both 0 in event mode. `ms` and `epoch`, in version 4, are in a `welcome` sent while the simulation runs: see [The room's clock](#the-room-s-clock).
- An `ack` means that the view the player holds shows the command. In event mode it comes straight after the `patch` or `state` frame the command caused. In a room that is ticking, a command's effect is sent with the next tick, and so is its `ack`, after that tick's `patch`; the `ack` then carries the `tick` the view is of, since a tick that leaves a player's view as it was sends them no patch. A `leave` is always answered at once, after any acks still owed.
- `c`, on a `patch` or `state`, is the `id` of the latest of this player's own commands that the frame is the first to show. That command and every earlier one have been applied; their `ack` frames follow. A client that draws its own commands ahead of the room drops them at this frame, in the same step as it takes the new state, so that none is shown twice or not at all.
- `patchRate`, on a `welcome`, is how many times a second the room sends a `patch` while it ticks, when that is fewer than `tickRate`: such a room runs several ticks between two patches, and a patch then carries the latest of them in `tick`. It is left out by a room that sends after every tick, and it is sent whatever version the client asked for. A client needs it only to time its smoothing.
- `c`, `from` and `refused`, on a `welcome` in version 5, say which of the client's earlier commands the room has handled: see [Commands that outlive a connection](#commands-that-outlive-a-connection).
- A `welcome` can arrive on a connection that is already open. The room was taken out of memory in the middle of a simulation and has resumed from its last save: take the whole view from it, and give up the commands you were waiting to hear about. It never has `c`.
- `reject` reasons are what the room passed to `reject()`, or `invalid_command`, `internal_error` or `rate_limited`. A [spectator](#spectators) gets `spectator`.
- `error` reasons are `invalid_json`, `invalid_message`, `message_too_large`, `binary_not_supported` or `rate_limited`. A [relay room](#relay-rooms) adds `not_host`.

The TypeScript types for every frame are exported from `tickflare` as `ClientMessage`, `ServerMessage` and the individual frame types (`WelcomeFrame`, `PatchFrame`, …).

## Commands that outlive a connection

A connection can drop between a command and its answer. The client then cannot tell whether the room applied the command, and sending it again on the next connection could apply it twice. In version 5 the room keeps count, so that the client can find out and no command is applied twice.

**The client names itself.** It adds `client=<name>` to the query, next to `v=5`: one to 64 letters, digits, `_` or `-`, made up at random when the client starts and kept for as long as it lives, across every connection it makes. A page that is loaded again is a new client with a new name. The name only tells one player's clients apart, so a dozen random characters are plenty.

**It numbers its commands.** The `id` of each `cmd` and `leave` is the one before plus one, starting at 1, and the count goes on from one connection to the next. A command that is sent again keeps its `id`. A command the client gave up before it was ever sent may leave a hole in the count.

**The room says how far it got.** On a new connection to a seat the player already had, the `welcome` to a client the room knows has:

- `c`: the `id` of the latest command or leave of this client's that the room has handled, applied or refused. 0 if it has handled none. The `state` in the same frame shows every one of them that was applied.
- `refused`: the last of those that were refused, oldest first, each as `[id, reason]`, with the reason the `reject` frame gave, cut to 120 characters. The room remembers eight. It is left out when there are none.
- `from`: the room can say what became of the commands after this `id`, and not of those up to it. It is left out when the room can say of every one, which is nearly always.

So for each command the client is still waiting to hear about: with an `id` above `from` and up to `c`, it was handled, and was applied unless `refused` has it. With an `id` up to `from`, the room cannot say, and the client gives it up as one whose outcome is not known. With an `id` above `c`, the room has not seen it, or saw it and then [went back to a save from before it](../guide/limits#restarts-and-deploys). The client sends those again, in order and before any new command, and the room answers them like any other.

`from` moves in two cases. The room is sent a command whose `id` is not the one after the last it handled: `from` is then the `id` before that command's. The client gave up the ones between, or the room handled them without a write, as it does a command it refuses or one that changes nothing, and slept before the next write. And the room forgets a refusal to remember a ninth: `from` is then at least that refusal's `id`. Without it, a client still waiting on a command the room had refused and forgotten would be told it was applied.

**The room takes a lower number for a repeat.** A `cmd` or `leave` whose `id` is not above the latest the room has handled for this client is not applied. It is answered as it was the first time: with `reject` and the same reason if the room remembers refusing it, otherwise with `ack`. This is why the order matters: a command sent after one with a higher `id` is taken for one the room has seen.

**A `welcome` without `c`** means the room knows nothing of what this client sent before, and the client gives up waiting for it. That is the case when:

- the seat is new: the first time, or after the player left, was removed or timed out;
- the room last heard from another client of the same player. It remembers one client a seat: the one that connected last;
- the `welcome` came on a connection that was already open, or follows one on which that happened and a command was sent since;
- the room does not remember commands: `rememberCommands` is off, as it is in a [lockstep](#lockstep) room;
- the client did not name itself, or asked for a version below 5.

Two more things a client should know. A connection that a newer one has replaced is dead to the room: what a named client still sends on it is ignored, since the client sends it again on the new one. And the room remembers what it handled in the same write as the state, so the two are always of the same moment. In event mode that is every command that changed the state. A command that changed nothing is remembered in memory, and with the next write: if the room sleeps before that and the client then sends the command again, it is handled again. It still changed nothing the first time, but a message the hook sent goes out twice.

`RoomClient` does all of this. A client that does not gets what it always got: commands in flight when a connection drops are neither answered nor repeated.

## Spectators

A client asks to watch a room without a seat in it by adding `spectate=1` to the query when it connects: `wss://my-game.example/rooms/lobby?token=<token>&v=5&spectate=1`. The gateway authenticates it like any other connection. A room that takes spectators answers with `spectating` where a player gets `welcome`:

```json
{ "t": "spectating", "v": 5, "you": "s1", "tickRate": 20, "delay": 5000, "players": [] }
```

- `you` is the spectator's id. They are not among `players`, and never will be.
- `delay` is how far behind its players the room keeps its spectators, in milliseconds; 0 for not at all. Everything else on the connection is that old.
- `tickRate` and `patchRate` are as in `welcome`. There is no `ms` and no `epoch`, and no `clock` frame follows: a spectator is not told the room's clock.
- `players` is everyone with a seat, as the spectators were last told.

The view follows in a `state` frame: straight away when other spectators are watching already, and otherwise once it is `delay` old, with `players` empty until a `presence` frame comes with it. After that the connection carries:

| Frame | Meaning |
| --- | --- |
| `{ "t": "state", "seq", "tick", "state" }` | The spectators' whole view. The first, and again whenever the room has restarted or slept: it does not remember what its spectators hold |
| `{ "t": "patch", "seq", "tick", "p" }` | What changed in it, with [array patches](#patches). Never with `from` or `c` |
| `{ "t": "presence", "players" }` | Who has a seat: always the whole list |
| `{ "t": "msg", "d" }` | What the room sent everyone with `broadcast` |

All spectators of a room are sent the same frames, each `delay` after the players were sent what it stands for, in the same order. Patches are JSON, also for a client that asked for binary.

A spectator sends `ping` like any client, and nothing else: a `cmd` or a `leave` is answered with `{ "t": "reject", "id", "reason": "spectator" }`. To stop watching, close the connection. A second connection of the same spectator replaces the first, which is closed with 4000.

`routeToRoom` hands such a request to the room under the header `x-tickflare-spectator`, where a player's id travels in `x-tickflare-player`. A room that runs Tickflare from before there were spectators, as a busy room can for some minutes after a deploy, then answers 401 and seats nobody. A gateway of your own should do the same.

A room that takes no spectators, or a lockstep room, closes the connection with 4002 and `no_spectators`; one where as many are watching as may, with 4001 and `spectators_full`; and one whose `onSpectate` refused, with 4002 and the reason it gave.

## The room's clock

A ticking room keeps its ticks to a fixed clock: tick `n` falls due `n / tickRate` seconds after the simulation started, and a room that wakes late runs every tick that has come due, up to a cap, and sends one `patch` for them all. A client of version 4 is told where that clock is, so that it can work out which tick the room is on at any moment, between frames:

- `tick` is the latest tick the room has run, and `ms` is how many milliseconds before the frame was sent it fell due: usually less than one tick. At a moment `elapsed` milliseconds after the frame was sent, the room is at tick `tick + (ms + elapsed) * tickRate / 1000`. The frame takes about half a round trip to arrive; the runtime answers `ping` with `pong` without waking the room, which makes it a fair way to time the round trip.
- `epoch` changes each time the clock starts over: when the simulation starts again after it stopped, and when the room lets ticks go after a stall it could not catch up on. Readings of one epoch describe one clock and can be averaged; one of a new epoch replaces what came before.
- A `clock` frame without `ms` says the simulation has stopped, at `tick`. It stays there until a frame says otherwise.

The `welcome` of a connection made while the simulation runs has `ms` and `epoch`. After that a `clock` frame comes when the simulation starts, stops, or moves on after a stall, and every five seconds while it runs. A client of version 3 or earlier is sent none of this. `RoomClient.serverTick()` is the reference implementation.

## Presence

`players` in the `welcome` frame is everyone with a seat, in the order they joined, each as `{ "id", "connected", "name"? }`. A `presence` frame keeps that list current, in one of two forms:

```json
{ "t": "presence", "players": [{ "id": "ada", "connected": true }, { "id": "bo", "connected": false }] }
{ "t": "presence", "set": [{ "id": "bo", "connected": true }, { "id": "cy", "connected": true }], "gone": ["ada"] }
```

- With `players`, the frame is the whole list: replace yours with it. This is the only form a client of version 1 or 2 is sent.
- Without it, the frame says what changed. Take out the players whose ids are in `gone`. Then, for each player in `set`: one whose id the list already has replaces the entry it has, where it is; one it does not have is new, and goes to the end, in the order `set` gives them.

A client of version 3 is sent whichever form is shorter, so it has to read both. The whole list also comes when the room no longer knows what its players hold, after it was out of memory.

In a room with more than 64 connections, the room tells who is here at most ten times a second: players who arrive or drop in the same moment are told of together, in one frame. A client that connected in between is sent the whole list with that frame.

## Patches

A patch mirrors the shape of the view it changes. For each key it holds one of:

- a nested patch object: go into that key and apply it there;
- `[value]`, a one-element array: set the key to `value`;
- `[changes, length]`, a two-element array, in version 2 only: the key holds an array. `length` is how long it now is: drop what is past it. `changes` is an object that has, by index, what to do with each element that changed, in one of these same three forms. An element is never deleted from the middle: an array whose elements shifted is sent whole, as `[value]`;
- `0`: delete the key.

```json
{ "units": { "u7": { "x": [12.5] }, "u3": 0 }, "phase": ["over"], "path": [{ "2": [9] }, 3] }
```

This patch moves unit `u7`, removes unit `u3`, sets `phase`, and makes `path` three long with 9 as its last element. A client in version 1 is sent the same change with the whole of `path` in it: `"path": [[4, 7, 9]]`. Apply patches in order to the last view you have. `applyPatch` and `diff` are exported from `tickflare` if you want the reference implementation.

## Binary patches

A client can ask for its patches in binary: add `patches=b1` to the query when it connects, `wss://my-game.example/rooms/lobby?token=<token>&v=4&patches=b1`. Every `patch` frame then arrives as a binary WebSocket message in the format below. Everything else stays as it is: `welcome`, `state`, `presence`, `ack`, `reject`, `msg` and `error` are JSON text messages, and so is everything the client sends. A patch that cannot be said in binary is sent as JSON, so read whichever arrives: a text message is JSON, a binary message is a patch.

It is for clients whose WebSocket is not compressed, such as the ones for [Godot and Unity](../guide/engines), whose decoders are two more to read: [GDScript](https://github.com/Giamme/tickflare/blob/main/clients/godot/addons/tickflare/tickflare_binary.gd) and [C#](https://github.com/Giamme/tickflare/blob/main/clients/unity/Runtime/TickflareBinaryReader.cs). Compressed, the JSON is already smaller than these frames are uncompressed; [the measurements](../guide/limits#bandwidth) are in the guide. `RoomClient` asks for binary with its `binary` option, and `decodePatchFrame`, exported from `tickflare` and `tickflare/client`, is the reference decoder.

**Whole numbers** are written as varints: seven bits to a byte, the lowest seven first, and the top bit of every byte but the last set. 300 is `ac 02`. They go up to 2^53 - 1, in at most eight bytes.

**A string** is its length in bytes as a varint, then its UTF-8.

**A frame** is, in order:

| Bytes | What |
| --- | --- |
| `b1` | Says that this is a patch in this format |
| one byte of flags | 1: `from` follows. 2: `c` follows. 4: forget the keys you know |
| varint | `seq` |
| varint | `tick` |
| varint | `from`, if its flag is set |
| varint | `c`, if its flag is set |
| varint, then that many strings | Key definitions |
| a patch | As below |

`seq`, `tick`, `from` and `c` mean what they mean in a JSON `patch` frame.

**Keys.** A name used as a key is sent once and by its number after that. Keep a list of keys for the connection, empty when it opens. For each frame: if the forget flag is set, empty the list; then append the frame's definitions to it, in order. A key's number is its place in the list, from 0. The first frame on a connection always has the flag set, and so does the first after the room has slept or started its numbering again, which it does when it has given out 8,192 numbers. A frame may define keys it does not use: the numbers are the room's, the same for every player in it.

In a patch or an object, **a key** is a varint: 0 means the name follows as a string, for this once, without a number; anything else is a key's number plus one. Names longer than 64 UTF-16 code units are always sent this way.

**A patch** is a varint count, then that many entries: a key, then one byte.

| Byte | The key's entry |
| --- | --- |
| `0d` | Delete the key |
| `0e` | A patch follows: apply it to what the key holds |
| `0f` | The key holds an array. A varint, its new length; a varint count; then that many pairs of a varint index and what to do with that element: `0e` and a patch, `0f` and an array's changes, or a value. Sent only to a client that asked for version 2 |
| anything else | It is the first byte of a value: set the key to that value |

**A value** is one byte that says what it is, then:

| Byte | Value |
| --- | --- |
| `00` | `null` |
| `01`, `02` | `false`, `true` |
| `03` | A whole number, zero or more: a varint |
| `04` | A whole number below zero: a varint of its size |
| `05`, `06` | A number with one decimal place, positive or negative: a varint of ten times its size. Divide by 10 |
| `07`, `08` | A number with two decimal places, positive or negative: a varint of a hundred times its size. Divide by 100 |
| `09` | Any other number: eight bytes, an IEEE 754 double, big-endian |
| `0a` | A string |
| `0b` | An array: a varint count, then that many values |
| `0c` | An object: a varint count, then that many pairs of a key and a value |

The room uses `05` to `08` only when dividing gives back exactly the double it had, so do the division in double precision and you hold the same number the room does.

An example, two frames on a new connection. The first sets `score` to 7:

```
b1  04  01  01  01 05 73 63 6f 72 65  01  01 03 07
│   │   │   │   │                     │   │  └ a whole number: 7
│   │   │   │   │                     │   └ key number 0, plus one
│   │   │   │   │                     └ a patch of one entry
│   │   │   │   └ one definition: a string of 5 bytes, "score". It is key 0
│   │   │   └ tick 1
│   │   └ seq 1
│   └ flags: forget the keys you know
└ a patch in this format
```

The second sets it to 8, in nine bytes where the JSON is 48: `b1 00 02 02 00 01 01 03 08`. No flags, `seq` 2, `tick` 2, no definitions, one entry, key 0, the whole number 8.

If a frame does not read as this format, or uses a key number you have no name for, you are out of step with the room: close the connection and connect again.

[Test vectors](https://github.com/Giamme/tickflare/blob/main/test/vectors/binary-patches.json) are in the repository: connections as lists of frames, each as hex, with the frame it stands for as JSON and the list of keys the client holds after it. A decoder that agrees with all of them reads what a room sends.

## Close codes

| Code | Meaning | Reconnect? |
| --- | --- | --- |
| 4000 | Replaced: the same player opened a newer connection | no |
| 4001 | Room full. For a [spectator](#spectators), `spectators_full` | no |
| 4002 | Join refused by `onJoin`, or `not_invited` to a reserved room. The reason says why. For a spectator, refused by `onSpectate`, or `no_spectators` | no |
| 4003 | The seat is gone: `left`, `away`, or the reason given to `removePlayer` | no |
| 4004 | Moved to another room, whose id is the close reason | yes, to that room |
| 4100 | Silent: a ticking room, or a relay room that is awake, heard nothing on the connection for two minutes and took it for dead | yes |
| 4101 | A [relay room](#relay-rooms) could not pass a packet on: `too_large`, `too_fast` or `invalid_packet` | yes |

Any other close is unexpected: reconnect with a backoff. Codes 4000 to 4099 are reserved for the room, and are the ones not to reconnect after, 4004 apart.

## Matchmaking

A queue is a WebSocket to `/matchmaking/<queue>`, authenticated like a room. The client sends only `ping`s. When a match is ready the matchmaker sends

```json
{ "t": "match", "room": "6f1c…", "players": ["ada", "grace"] }
```

and closes the socket with code 1000. Connect to `/rooms/<room>` next. A matchmaker that splits matches into sides adds them, each a list of player ids: `"teams": [["ada", "bo"], ["cy", "grace"]]`.

A member of a party too large for any match is closed straight away with code 4002 and the reason `party_too_large`.

## Lockstep

A [lockstep](../guide/lockstep) room uses the same frames. Its view is `{ seed, turn, entries, desync, snapshotEvery }`, delivered as patches, one per turn. Inputs are commands of the form `{ "k": "i", "d": <input> }`; simulation hashes are `{ "k": "h", "n": <turn>, "h": "<hash>" }`, where the hash is at most 64 characters. `LockstepClient` sends the first 32 hex digits of the SHA-256 of the saved simulation's JSON, unless the game gives a hash of its own. The recording is a JSON `Replay` served at `/rooms/<roomId>/replay`.

**Catching up.** A client that is catching up adds `since=<turn>` to that request: the turn its own simulation is at, or 0. The answer is then a `CatchUp`, a `Replay` with three more fields. `epoch` names the run of the room that answered; send it back as `epoch=<epoch>` with your next `since`, and if the room has not restarted since, it answers with `from: <since>` and only the turns after it. Add `snapshot=0` if you can load snapshots: when the room has one that is more than a snapshot interval ahead of you, or you have nothing, the answer has `snapshot: { turn, hash, data }`, `from` equal to its turn, and the turns after it. `data` is JSON text. Load it, hash the result as you hash your own simulation, and if the hash is not `hash`, ask again with `snapshot=<turn>`, which says that no snapshot of that turn or before is of use. Without `since` the answer is the whole recording, as it always was.

**Desyncs.** When two players report different hashes for a turn, the view's `desync` goes from `null` to `{ "turn": <turn>, "players": [<id>, <id>] }`: the two players, in the order the room heard from them. A client that is one of the two and still has its simulation as it was saved at that turn sends it: `POST /rooms/<roomId>/desync?turn=<turn>` with the JSON as the body, authenticated like the WebSocket. The room answers 202 while it waits for the other player's, 201 when it has compared the two, 409 when it is not waiting for this (no desync, another turn, a player who is not one of the two, or already compared), 400 when the body is not JSON and 413 when it is longer than a snapshot may be. Once it has both, `desync` gains `"differs"`: up to eight `{ "path", "values": [<text>, <text>] }`, a path of keys joined by dots and what each of the two had there as JSON text, cut to a hundred characters, with `undefined` where one had nothing. An empty list means the two bodies were the same. Sending it is optional, and a room whose clients do not never has `differs`.

**Snapshots.** A room that keeps them says how often in its view, `"snapshotEvery": <turns>`. At every turn that is a multiple of it, report your hash, whatever your `hashEvery`. If your player's id sorts first among the connected players, also send the simulation: `POST /rooms/<roomId>/snapshot?turn=<turn>&hash=<hash>` with the saved simulation as the body, authenticated like the WebSocket. The room answers 201 when it kept the snapshot, 202 when it holds it until the other connected players have reported the same hash, 409 when it has no use for it (the turn is too old, not reached, or no newer than the snapshot it has; the hash is not the one already reported; the match has desynced), 413 when it is longer than the room accepts, 403 to anyone who is not a connected player of the room, and 404 when the room keeps no snapshots.

A room with [`turnClock = "players"`](../guide/lockstep#letting-the-room-sleep-between-turns) says so in its view, `{ seed, turn, entries, desync, "clock": "players" }`, and works differently in two ways:

- **It closes turns when asked.** A client asks with the command `{ "k": "t" }`. The room closes the turns that are due by its own clock, which may be none, and acks the command either way. Ask once a turn while your requests are the ones being answered; otherwise ask when no turns have arrived for a turn and a half, plus four tenths of a turn for each connected player whose id sorts before yours.
- **Turns arrive as messages**, not in the view: `{ "t": "msg", "d": { "tickflare": "turns", "n": <first turn>, "c": <how many>, "e": [<entries>], "b": "<player>" } }`. Turns `n` to `n + c - 1` are closed; all are empty but the last, which has the entries `e`. `b` is the player whose request closed them, and is missing when they were closed for a player coming or going. A message may overlap turns you already have: apply the ones after your latest. If `n` is past the turn after your latest, load the recording again. State frames from such a room carry a turn number that is a checkpoint; take turns only from messages.

## Relay rooms

A [relay room](../guide/relay) passes binary frames between its players. Everything else is as above: the client connects the same way, is sent `welcome`, `patch`, `state` and `presence` as JSON text, and sends its commands as JSON text. A binary message is always a relay frame here, both ways. Do not ask for [binary patches](#binary-patches) as well.

**The view** says who is connected and who is the host:

```json
{ "relay": 1, "host": "ana", "running": true, "hostUntil": null, "links": { "ana": 1, "ben": 4 }, "maxPacket": 4194304, "save": null }
```

- `relay` is the version of what this section describes. Do not go on with one you do not know.
- `host` is the player who runs the game, or null. `running` says whether they have it up.
- `hostUntil`, while the host is away, is when the room gives the role up for them, in epoch milliseconds by its own clock.
- `links` has every player who is connected, with **the number of their connection**, from 1 to 65534. Every connection gets a new number, also when it takes the place of one that was still open.
- `maxPacket` is the longest packet the room passes on, in bytes.
- `save` is the latest [save](#saves), or null.

**A frame** is a header of four bytes and what follows it. Whole numbers are little-endian.

| Byte | What |
| --- | --- |
| 0 | `a1`: this is a relay frame |
| 1 | The form of what follows: `00` for one packet, which is all the rest of the frame; `01` for any number of packets, each after its length in four bytes |
| 2–3 | A connection's number. To the room: who the frame is for, with `0` for everyone else and `65535` for the host, whoever that is when it arrives. From the room: who it is from |

The room changes bytes 2 and 3 and nothing else. `a1 00 ff ff 01 02 03` takes the packet `01 02 03` to the host, who receives `a1 00 04 00 01 02 03` from the player with connection 4. `a1 01 00 00 01 00 00 00 09 00 00 00 00` is two packets for everyone: `09`, and an empty one. The forms exist so that several packets can share a frame, since Cloudflare bills what arrives by the frame.

**What you can count on.** Between two connections, frames arrive complete and in the order they were sent. When a number leaves `links`, or a player's number changes, what was on its way to or from the old one may be lost: treat it as a TCP connection that closed, and the new number as a new one. The same goes for all of them when your own connection is a new one. The room tells you of a connection before it passes on anything from it.

- A frame to a number nobody has goes nowhere, and so does one for the host while there is none.
- Send to the host by their number, as to anyone else, if what you send is part of a stream. With `65535` a frame that was on its way when the host changed, or connected again, arrives at the new one in the middle of nothing.
- A player who is not the host can send only to the host, unless the room says otherwise. Another frame is answered with `{ "t": "error", "reason": "not_host" }` and goes nowhere.
- A frame with more than `maxPacket` bytes after its header, more bytes or frames in a second than the room allows, or one that is not a relay frame, ends the connection that sent it with code 4101.

**Commands**, sent like any other, `{ "t": "cmd", "id": 1, "data": … }`, and answered with `ack` or `reject`:

| `data` | |
| --- | --- |
| `{ "k": "running", "on": true }` | The host says that the game is up, or not |
| `{ "k": "host" }` | Ask to be the host, while nobody is. Refused with `host_taken` or `may_not_host` |
| `{ "k": "give", "to": "ben" }` | The host hands the role over. Refused with `not_connected` or `may_not_host` |

The first and the last are refused with `not_host` to anyone else.

### Saves

A relay room with a bucket for [saves](../guide/relay#saves) answers plain HTTP requests under its own URL, with the same token as the WebSocket: `https://my-game.example/worlds/<roomId>/saves?token=<token>`. Bodies are JSON both ways.

A save is `{ "id", "size", "sha256", "by", "at" }`: its name, its length in bytes, its hash in lower case hex or null, the player who sent it, and when it was complete in epoch milliseconds.

| Request | Answer |
| --- | --- |
| `POST …/saves` with `{ "size", "sha256"? }` | For the host. `{ "id", "partBytes", "parts": [url, …], "expires" }` |
| `POST …/saves/<id>` with `{ "parts": [etag, …] }` | For the host. `{ "save" }`: it is complete, and the latest |
| `GET …/saves` | `{ "saves": [save, …] }`, the latest first |
| `GET …/saves/<id>`, or `…/saves/latest` | `{ "save", "url", "expires" }` |

To upload, ask with the size; send each part of the file, `partBytes` long but for the last, with a `PUT` to its URL and a `Content-Length`; keep the `ETag` header of each answer; and hand them in, in order. To download, `GET` the `url`. These URLs carry their own permission: send no token to them, and show them to nobody. They stop working at `expires`. Parts may go in any order and at the same time, and one that failed can be sent again. The last `POST` may be repeated if its answer was lost.

A refusal is `{ "error", "message" }`: `not_host` or, for someone without a seat in the room, `no_seat` (403), `no_such_save` or `no_such_upload` (404), `invalid_size`, `invalid_sha256`, `invalid_parts` or `wrong_size` (400), `too_large` (413), `incomplete` (409: R2 does not have all the parts), `internal_error` (500). A new upload, and a new host, end the one before.

### Test vectors

[These](https://github.com/Giamme/tickflare/blob/main/test/vectors/relay.json) have frames as hex with the number and the packets they hold, and frames that a reader has to refuse.
