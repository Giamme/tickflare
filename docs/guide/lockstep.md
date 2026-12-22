# Lockstep

In lockstep the room never runs the game. It checks each player's inputs, puts them in order, cuts them into numbered turns and sends every player the same turns. Each client runs the same deterministic simulation over those turns, so everyone ends up in the same state without the state ever crossing the network.

Bandwidth depends on how often players act, not on how many units exist. That is what real-time strategy games need, and it gives you replays for free: a match is its seed plus its inputs.

## The room

```ts
import { LockstepRoom, reject } from "tickflare";

export type Order = { type: "move"; x: number; y: number };

export class Skirmish extends LockstepRoom<Order> {
  protected override tickRate = 10; // turns a second
  protected override seatTimeoutMs = 60_000;

  // Every client will feed what this returns to its simulation, so be strict.
  protected parseInput(raw: unknown): Order {
    const input = raw as Partial<Order> | null;
    if (input?.type !== "move" || !Number.isFinite(input.x) || !Number.isFinite(input.y)) {
      return reject("invalid_order");
    }
    return { type: "move", x: Math.round(input.x!), y: Math.round(input.y!) };
  }
}
```

`parseInput` can also hand the checking to a schema, as [`parseCommand` can](./rooms#checking-commands-with-a-schema): `return parseWith(Order, raw)`.

That is the whole server side. `LockstepRoom` is a `Room`, so the gateway, seats, `seatTimeoutMs`, `maxPlayers`, matchmaking and match results work as for any other room. Two more options:

- `maxInputsPerTurn` (default 32): inputs one player may send within a single turn. More are refused.
- `onDesync(turn, players)`: called when two players report different hashes for the same turn, with the ids of the two. `onDesyncExplained(desync)` follows when the room has found [where they differ](#finding-a-desync).
- `snapshotIntervalMs` (default one minute) and `maxSnapshotLength`: see [Snapshots](#snapshots).

If you override `onJoin`, `onDisconnect` or `onReconnect`, call `super` so the event still reaches the turn stream.

## The client

```ts
import { LockstepClient, seededRandom, type SeededRandom, type TurnEntry } from "tickflare/client";
import type { Order } from "../src/skirmish";

interface World {
  random: SeededRandom;
  squads: Record<string, { x: number; y: number; tx: number; ty: number }>;
}

const client = new LockstepClient<Order, World>(`wss://${location.host}/rooms/skirmish`, {
  token: accounts.tokenSource,

  create: (seed) => ({ random: seededRandom(seed), squads: {} }),

  step(world, entries: TurnEntry<Order>[], turn) {
    for (const entry of entries) {
      if (entry.event === "join") {
        world.squads[entry.player] = { x: 100, y: 100, tx: 100, ty: 100 };
      } else if (entry.event === "leave") {
        delete world.squads[entry.player];
      } else if (entry.input) {
        const squad = world.squads[entry.player];
        if (squad) Object.assign(squad, { tx: entry.input.x, ty: entry.input.y });
      }
    }
    for (const squad of Object.values(world.squads)) {
      squad.x += Math.sign(squad.tx - squad.x);
      squad.y += Math.sign(squad.ty - squad.y);
    }
  },

  // Optional: the simulation as JSON, and back. With these the room notices when two
  // clients' simulations disagree, and a player who joins late starts from a snapshot.
  save: (world) => ({ squads: world.squads, random: world.random.state }),
  load: (saved: any) => ({ squads: saved.squads, random: seededRandom(saved.random) }),

  onTurn: (world) => render(world),
});

canvas.addEventListener("click", (event) => {
  client.input({ type: "move", x: event.offsetX, y: event.offsetY });
});
```

`step` receives each turn's entries in the order every client must apply them. An entry is a player's input, or a player joining, leaving, dropping or coming back:

```ts
interface TurnEntry<Input> {
  player: string;
  input?: Input;
  event?: "join" | "leave" | "disconnect" | "reconnect";
}
```

The simulation lives in `client.sim` once it has caught up (`client.ready`), and `client.turn` is the turn it is at.

## How turns work

- **Turns.** `tickRate` times a second the room closes a turn: whatever inputs arrived since the last one, in arrival order. It does so on a timer of its own, or [when a player's client asks](#letting-the-room-sleep-between-turns). Every player gets the same turn. An input takes effect in the turn the room puts it in, for everyone at once, so there is nothing to predict or roll back.
- **Players are part of the stream.** Joining, leaving, dropping and reconnecting arrive as entries with `event` set, so every simulation sees them at the same turn. Every way of losing a seat (leaving, `seatTimeoutMs`, `removePlayer`) arrives as `leave`.
- **Even pacing.** A real network delivers turns in fits. The client holds one turn in reserve (`bufferTurns`, default 1) and advances at the room's pace, so movement doesn't stutter. An order is visible one to two turns after it reaches the room; [show the player their click](#the-wait-for-an-order) straight away.
- **Catching up.** On every connect and reconnect the client asks the room for what it is missing, then follows the live turns. A client that dropped and still has its simulation is sent the turns it missed. One that has none, after a reload or on another device, starts from the room's latest [snapshot](#snapshots) and the turns since, or from turn 1 of the recording if there is no snapshot. Either way it ends in the same state as everyone else's.
- **Desyncs.** Every `hashEvery` turns (default 20) each client reports a hash of its simulation: [`fingerprint`](#snapshots) of what `save` returns, or your own `hash(sim)`, a number or a string of at most 64 characters. Without `save` or `hash` nothing is reported. When two players disagree about the same turn, the room records it in the view's `desync`, `onDesync(turn, players)` runs on the server, and every client's `onDesync` fires. One player alone can't trigger it. The room then [finds out where the two differ](#finding-a-desync).

### Finding a desync

A desync is a bug in the simulation: something in `step` that is not the same on every machine. Knowing the turn is rarely enough to find it, so the room also says whose simulations differed and where. With a simulation that has `save`, there is nothing to set up:

```ts
const game = new LockstepClient<Order, Sim>(url, {
  create, step, save, load,
  onDesync: (turn, desync) => console.warn(`desync at turn ${turn} between`, desync.players),
  onDesyncExplained: (desync) => console.table(desync.differs),
});
// path           values
// units.tank.x   ["14", "14.5"]
// random         ["2891336453", "1012194634"]
```

- **Who.** `desync.players` are the two players whose hashes differed, in the order the room heard from them. With more players in the room, compare with who else is still in step to see which side is the odd one out.
- **Where.** Each client keeps what `save` returned at the last two turns it reported a hash for. When the room flags a desync, the two clients send it what they had at that turn, the room compares the two, and puts the first eight places where they differ in `desync.differs`: a path into what `save` returns, and the two values as JSON text in the order of `players`. Every client's `onDesyncExplained` fires, and `onDesyncExplained(desync)` runs on the server, which is the place to log it.
- **What it finds is where the two had come apart by that turn**, which is up to `hashEvery` turns after the step that went wrong. One unit a little off usually points at the code that moves it. The random generator's state differing means one client drew a number the other did not.
- **An empty list** means what the two saved is the same: the difference is in something `save` leaves out, or that only a `hash` of your own covers.
- **With a `hash` of your own** the client saves nothing between snapshots, since that is what the hash is there to avoid. Pass `explainDesyncs: true` to have it keep what `save` returns at every hashed turn anyway.
- **It costs** two copies of the saved simulation in memory on each client, and two uploads of it per desync, no longer than `maxSnapshotLength`. A match desyncs once: the first is the only one the room records.

`differences(a, b)` is the comparison the room makes, exported from `tickflare` and `tickflare/client`. It is useful in a test of your own that runs one recording twice, or on two machines, and expects nothing to differ:

```ts
import { differences, runReplay } from "tickflare";

expect(differences(save(runReplay(replay, simulation)), save(runReplay(replay, simulation)))).toEqual([]);
```

## Drawing between turns

Turns come ten times a second or so, and a screen draws sixty times. Drawn where the simulation has them, units jump from turn to turn. Draw each one part of the way from where it was a turn ago to where it is now instead. `client.turnProgress()` says how far: 0 when a turn has just run, 1 when the next is due.

```ts
type Places = Record<string, { x: number; y: number }>;
let before: Places = {};
let latest: Places = {};
/** A copy: `step` changes the simulation in place. */
const places = (world: World): Places =>
  Object.fromEntries(Object.entries(world.squads).map(([id, { x, y }]) => [id, { x, y }]));

const client = new LockstepClient<Order, World>(url, {
  create, step, save, load,
  onTurn(world) {
    before = latest;
    latest = places(world);
  },
  // Caught up, maybe over many turns: start from where everything is.
  onReady(world) {
    before = latest = places(world);
  },
});

function draw() {
  const t = client.turnProgress();
  for (const [id, now] of Object.entries(latest)) {
    const from = before[id] ?? now; // it has just appeared
    drawSquad(id, from.x + (now.x - from.x) * t, from.y + (now.y - from.y) * t);
  }
  requestAnimationFrame(draw);
}
requestAnimationFrame(draw);
```

- **Keep the earlier places outside the simulation**, as here. What is only for the screen has no business in what `save` returns and the hash covers.
- **It keeps the pace of the turns the client plays**, not of the ones that arrive: twice as fast while it plays off turns that came in a bunch, and at 1 while a turn is late, so units wait where they are instead of running on to a place the simulation may never put them.
- **It draws up to one turn behind the simulation**, since a unit reaches its latest place as the next turn is due. At ten turns a second that is a tenth of a second, on top of the wait for the order itself.
- **Something that jumps on purpose**, such as a unit that respawns across the map, would slide there. Draw it at its latest place when the two are further apart than it can move in a turn.

### The wait for an order

Lockstep predicts nothing, by design. An order takes effect in the turn the room puts it in, on every screen at once, so nothing ever has to be taken back. The price is a wait between the click and the first movement: the trip to the room and back, half a turn on average until the turn closes, and the turns the client holds in reserve (`bufferTurns`). At ten turns a second with one in reserve, that is about 150 ms on top of the round trip.

Players notice a click that nothing answers far more than a unit that sets off a moment late. So answer the click at once, on the player's own screen only, with something that is not part of the simulation: a marker where they clicked, a sound, the unit's "yes, sir".

```ts
let marker: { x: number; y: number; at: number } | null = null;

canvas.addEventListener("pointerdown", (event) => {
  marker = { x: event.offsetX, y: event.offsetY, at: performance.now() }; // draw() fades it out
  client.input({ type: "move", x: event.offsetX, y: event.offsetY });
});
```

Do not move the unit itself early: its place is the simulation's to decide, and it would have to jump back when the turn says otherwise. To shorten the wait, raise `tickRate`, or set `bufferTurns: 0` where the network is even. The [skirmish example](./examples#skirmish-lockstep) draws between turns and marks each click.

## Letting the room sleep between turns

A lockstep room closes its turns on a timer, so it is awake, and billed, for as long as the match lasts, even while nobody gives an order. One line changes that:

<<< @/snippets/asleep/skirmish.ts{11}

With `turnClock = "players"` the room has no timer. `LockstepClient` keeps time for it: one player's client asks the room for each turn as it falls due, and the room closes it and goes back to sleep. Nothing changes in your simulation or in the page.

- **The room still decides what time it is.** A request closes as many turns as the room's own clock says have passed, never more. Asking more often does not make the game run faster, and one player cannot hold it back while anyone else is connected.
- **One client asks at a time.** The one whose request closed the latest turn keeps asking, once a turn. The others stand by, each waiting a little longer than the one before it, and the first of them takes over if turns stop arriving: a closed tab, a dropped connection, a tab in the background that the browser has slowed down.
- **Orders are as fast as before.** An order still waits for the next turn to close, half a turn on average. Measured on one machine with `bufferTurns: 0`, an order took effect 57 ms after it was sent on average, with the room's clock and with the players' alike.
- **Players coming and going do not wait.** A join, a leave, a drop or a return is put in a turn at once, in the same write as the change of seats.

Three things are different, and worth knowing before you choose it:

- **The game stands still while nobody is connected.** With no one to ask, no turns close. When someone comes back, the room closes at most thirty turns, three seconds' worth at ten a second, and carries on from there.
- **After a restart it skips ahead instead of going back.** The turn counter is saved every `saveIntervalMs`. With the room's clock a restart goes back by up to that much of empty turns; with the players' it passes over that many, so that no number a connected player has seen is used twice.
- **It costs requests instead of time.** Each request for turns is a message to the room. [What it costs](./costs#lockstep-let-the-room-sleep) has the sums: for the guide's RTS example it is about a quarter of the price.

The turns themselves arrive as messages instead of in the view; `LockstepClient` handles both. If you write your own client, [the protocol](../reference/protocol#lockstep) has the frames.

## Snapshots

A match that has run for half an hour is eighteen thousand turns. Without snapshots, a player who reloads the page runs all of them again before they see the game. With them, they load the simulation as it stood at most a minute ago and run the turns since.

The room cannot make a snapshot: it has no simulation. Your clients make them. Give the simulation two more functions:

```ts
save: (world) => ({ squads: world.squads, random: world.random.state }),
load: (saved: any) => ({ squads: saved.squads, random: seededRandom(saved.random) }),
```

`save` returns the simulation as JSON, and `load` rebuilds it from that. Save everything `step` reads. The random generator is one whole number, `random.state`, and `seededRandom(state)` carries on from it. JSON has no `-0`, `NaN` or `Infinity`: a simulation in whole numbers has none either.

That is all there is to do. What happens with it:

- **One client sends, everyone vouches.** Every `snapshotIntervalMs` (a minute by default; 0 turns snapshots off) there is a turn of which a snapshot is due. At that turn every client reports its hash, and the client of the connected player whose id sorts first also sends what `save` returned.
- **The room keeps a snapshot only when the players agree on it.** It is kept once every other connected player has reported the same hash for that turn. A player who is alone in the room is taken at their word; one whose opponents are merely away is not, and the room goes on serving the last snapshot they all agreed on. After a [desync](#how-turns-work) the room takes no more.
- **The client that loads one checks it again.** It runs `load`, hashes the result, and uses it only if the hash is the one the players reported. Otherwise it catches up from the recording, as if there were no snapshot. This is also what catches a `load` that does not give back what `save` was given.
- **The recording stays whole.** A snapshot shortens catching up, not the replay: `/replay` and `finishMatch` still give the match from its first turn.
- **A restart does not cost the match its snapshot.** The room resumes at the snapshot's turn or later, so the snapshot and the recording always fit together.

**The hash.** With `save`, the hash clients report is `fingerprint(save(sim))`: the first 32 hex digits of the SHA-256 of the saved JSON. It covers everything you save, so a snapshot that passes the check is the simulation the players reported, and nobody can craft another one that passes. It costs about a millisecond for each 100 KB of saved JSON, every `hashEvery` turns; a simulation of 20,000 units, 1.3 MB of JSON, took 13 ms on one machine. If that is too much, raise `hashEvery`, or pass a cheaper `hash` of your own. A snapshot is then checked only as far as your hash goes: a hash of the unit positions lets through a snapshot whose positions are right and whose random generator is not.

Only the latest snapshot is kept, in one row of the room's storage, or a few when it is longer than 1.5 MB. `maxSnapshotLength` (default 8,000,000 characters) is the longest the room accepts. Clients that pass no `save` and `load` send none and are sent none. While you roll out a client that has them, no snapshot is agreed on until everyone connected has the new one. If the old client has a `hash` of its own, keep it in the new one until the old one is gone: two clients that hash differently look like a desync.

## Making the simulation deterministic

Every client must compute exactly the same thing from the same turns. In practice:

- **Take randomness only from `seededRandom(seed)`**, never from `Math.random()`. Create one generator in `create` and keep it in the simulation. Its `state` is one number, for [`save`](#snapshots).
- **Don't read the clock.** Time is the turn number.
- **Prefer whole numbers.** `+ - * /` and `Math.sqrt` give the same result everywhere. `Math.sin`, `Math.cos` and other transcendental functions are not guaranteed to, across browsers and machines.
- **Iterate in a fixed order.** Object keys keep insertion order, which is the same on every client because joins arrive in the same order. Don't iterate a `Set` of things that were added in different orders on different clients.
- **Keep rendering out of `step`.** Draw from the page's own animation loop, [between turns](#drawing-between-turns) for smooth motion.

## Replays

Every turn in which something happened is stored in the room. The recording is served at `/rooms/<id>/replay`, behind the same `authenticate` as the WebSocket, and `runReplay` plays one back with the same simulation:

```ts
import { runReplay, stepThrough, type Replay } from "tickflare/client";

const replay = (await (await fetch(`/rooms/${id}/replay?token=${token}`)).json()) as Replay<Order>;
const world = runReplay(replay, { create, step });            // the end of the match
const halfway = runReplay(replay, { create, step }, Math.floor(replay.turn / 2));
stepThrough(halfway, replay, { create, step }, Math.floor(replay.turn / 2));  // and on to the end
```

`stepThrough` advances a simulation you already have, which is what a replay viewer wants for its play button.

When the match ends, call `this.finishMatch(result)` from a hook. With `matchBucket` set, the recording is stored in R2 as the match's replay. See [Match results and replays](./match-results).

## What is not there yet

- A game whose simulation cannot be saved as JSON gets no snapshots: a client that reloads replays the recording from turn 1.
- A desync tells you when two simulations differed, whose, and [where](#finding-a-desync), not which of the two is wrong, and nothing puts them back in step.
- A lockstep client doesn't follow a [handover](./worlds) to another room.
