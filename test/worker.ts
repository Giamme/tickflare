import { BLOB, initialShapes, SCRIPTS, type Shapes } from "./shapes.js";
import {
  Accounts,
  LockstepRoom,
  Matchmaker,
  Room,
  parseWith,
  recentMatches,
  recordMatches,
  reject,
  RelayRoom,
  routeToMatchmaker,
  routeToRoom,
  tokenAuth,
  type AccountsOptions,
  type Authenticated,
  type PasswordReset,
  type Player,
  type StandardSchemaV1,
} from "../src/server/index.js";

export interface TestState {
  total: number;
  /** Hook calls, in order, so tests can see what the kernel invoked. */
  log: string[];
  /** One private value per player; `view` hides everyone else's. */
  secrets: Record<string, string>;
  /** While true, `onLeave` refuses. */
  locked: boolean;
}

export type TestCommand =
  | { type: "add"; n: number }
  | { type: "secret"; value: string }
  | { type: "noop" }
  | { type: "half" }
  | { type: "boom" }
  | { type: "async" }
  | { type: "timer"; name: string; ms: number }
  | { type: "timerThenReject"; name: string; ms: number }
  | { type: "cancel"; name: string }
  | { type: "kick"; id: string }
  | { type: "kickThenReject"; id: string }
  | { type: "lock" }
  | { type: "finish" }
  | { type: "finishThenReject" }
  | { type: "move"; to: string; gold: number }
  | { type: "moveThenReject"; to: string }
  | { type: "signal"; to: string; text: string; quiet?: boolean }
  | { type: "signalThenReject"; to: string }
  | { type: "tell"; to: string; text: string }
  | { type: "shout"; text: string }
  | { type: "tellThenReject"; to: string }
  | { type: "kickWithNote"; id: string }
  | { type: "delete" }
  | { type: "deleteThenReject" }
  | { type: "finishAndDelete" };

const COMMANDS = [
  "add", "secret", "noop", "half", "boom", "async",
  "timer", "timerThenReject", "cancel", "kick", "kickThenReject", "lock",
  "finish", "finishThenReject", "move", "moveThenReject", "signal", "signalThenReject",
  "tell", "shout", "tellThenReject", "kickWithNote", "delete", "deleteThenReject", "finishAndDelete",
];

/** A room that exercises every kernel feature; not a game. */
export class TestRoom extends Room<TestState, TestCommand> {
  protected override maxPlayers = 2;
  protected override matchQueue = this.env.MATCHES;
  protected override rooms = this.env.ROOMS;
  protected override maxMessageLength = 256;

  protected initialState(): TestState {
    return { total: 0, log: [], secrets: {}, locked: false };
  }

  protected parseCommand(raw: unknown): TestCommand {
    const input = raw as { type?: unknown; n?: unknown; value?: unknown } | null;
    if (typeof input?.type !== "string" || !COMMANDS.includes(input.type)) {
      throw new Error("unknown command");
    }
    if (input.type === "add" && typeof input.n !== "number") reject("n_must_be_a_number");
    if (input.type === "secret" && typeof input.value !== "string") reject("value_must_be_a_string");
    return input as TestCommand;
  }

  protected override onJoin(player: Player): void {
    if (player.id === "banned") reject("not_welcome");
    this.state.log.push(`join:${player.id}`);
    if (this.invited) this.state.log.push(`invited:${this.invited.join(",")}`);
    if (this.teams) this.state.log.push(`teams:${this.teams.map((team) => team.join(",")).join("|")}`);
  }

  protected override onDisconnect(player: Player): void {
    this.state.log.push(`leave:${player.id}`);
  }

  protected override onReconnect(player: Player): void {
    this.state.log.push(`back:${player.id}`);
  }

  protected override onLeave(player: Player): void {
    if (this.state.locked) reject("locked");
    this.state.log.push(`left:${player.id}`);
  }

  /** What becomes of an empty room goes by its name, so that the other tests see no difference. */
  protected override onEmpty(): void {
    const id = this.roomId ?? "";
    if (id.startsWith("hollow-")) this.state.log.push(`empty:${this.players.length}`);
    if (id.startsWith("fleeting-")) this.deleteRoom();
    if (id.startsWith("sour-")) {
      this.state.log.push("empty");
      throw new TypeError("onEmpty kaboom");
    }
  }

  protected override onTimer(name: string): void {
    this.state.log.push(`timer:${name}`);
    if (name === "boom") throw new TypeError("kaboom");
    if (name === "relay") this.setTimer("relayed", 20);
    if (name === "close") this.deleteRoom();
  }

  protected onCommand(player: Player, command: TestCommand): void | Promise<void> {
    switch (command.type) {
      case "add":
        this.state.total += command.n;
        return;
      case "secret":
        this.state.secrets[player.id] = command.value;
        return;
      case "noop":
        return;
      case "half":
        this.state.total += 1000;
        reject("changed_my_mind");
      case "boom":
        this.state.total += 1000;
        throw new TypeError("kaboom");
      case "async":
        return Promise.resolve().then(() => {
          this.state.total += 1000;
        });
      case "timer":
        this.setTimer(command.name, command.ms);
        return;
      case "timerThenReject":
        this.setTimer(command.name, command.ms);
        reject("changed_my_mind");
      case "cancel":
        this.clearTimer(command.name);
        return;
      case "kick":
        this.removePlayer(command.id, "kicked");
        return;
      case "kickThenReject":
        this.removePlayer(command.id, "kicked");
        reject("changed_my_mind");
      case "lock":
        this.state.locked = true;
        return;
      case "finish":
        this.finishMatch({ winner: player.id, total: this.state.total });
        return;
      case "finishThenReject":
        this.finishMatch({ winner: player.id });
        reject("changed_my_mind");
      case "move":
        this.movePlayer(player.id, command.to, { from: this.roomId, gold: command.gold });
        return;
      case "moveThenReject":
        this.movePlayer(player.id, command.to);
        reject("changed_my_mind");
      case "signal":
        this.signal(command.to, { text: command.text }, { onlyIfWatched: command.quiet });
        return;
      case "signalThenReject":
        this.signal(command.to, { text: "never sent" });
        reject("changed_my_mind");
      case "tell":
        this.state.total += 1;
        this.send(command.to, { from: player.id, text: command.text });
        return;
      case "shout":
        this.broadcast({ from: player.id, text: command.text });
        return;
      case "tellThenReject":
        this.send(command.to, { text: "never sent" });
        reject("changed_my_mind");
      case "kickWithNote":
        this.send(command.id, { text: "you are out" });
        this.removePlayer(command.id, "kicked");
        return;
      case "delete":
        this.deleteRoom();
        return;
      case "deleteThenReject":
        this.deleteRoom();
        reject("changed_my_mind");
      case "finishAndDelete":
        this.finishMatch({ winner: player.id });
        this.deleteRoom();
        return;
    }
  }

  protected override onSignal(fromRoomId: string, data: unknown): void {
    this.state.log.push(`heard:${fromRoomId}:${(data as { text: string }).text}`);
  }


  protected override onArrive(player: Player, carry: unknown): void {
    this.state.log.push(`arrive:${player.id}:${JSON.stringify(carry)}`);
  }

  protected override view(player: Player): unknown {
    const mine = this.state.secrets[player.id];
    return { ...this.state, secrets: mine === undefined ? {} : { [player.id]: mine } };
  }
}

/** TestRoom, except that a player who stays away for 150 ms loses their seat. */
export class AwayRoom extends TestRoom {
  protected override seatTimeoutMs = 150;
}

export type ShapesCommand = { script: string; then?: "reject" | "throw" | "finish" };

/** A room whose commands run the scripts in ./shapes.ts, then stand, are refused, or fail. */
export class ShapesRoom extends Room<Shapes, ShapesCommand> {
  protected override matchQueue = this.env.MATCHES;
  protected override matchBucket = this.env.REPLAYS;

  protected initialState(): Shapes {
    return initialShapes();
  }

  protected parseCommand(raw: unknown): ShapesCommand {
    const command = raw as ShapesCommand;
    if (!Object.hasOwn(SCRIPTS, command.script)) reject("no_such_script");
    return command;
  }

  protected onCommand(_player: Player, command: ShapesCommand): void {
    // The scripts change `state` through the room, as a game's own code does.
    const room = this;
    SCRIPTS[command.script]!({
      get state() {
        return room.state;
      },
      set state(value: Shapes) {
        room.state = value;
      },
    });
    if (command.then === "reject") reject("changed_my_mind");
    if (command.then === "throw") throw new TypeError("kaboom");
    // A match whose recording is too long for one row on its way to R2.
    if (command.then === "finish") this.finishMatch({ script: command.script }, { recording: BLOB });
  }
}

/** ShapesRoom on the plain state: every hook is compared whole, as before changes were tracked. */
export class PlainShapesRoom extends ShapesRoom {
  protected override trackChanges = false;
}

export interface TickState {
  phase: "lobby" | "playing" | "over";
  /** Goes up by one per tick. */
  count: number;
  /** Per player, `count` times their seat number. `view` hides everyone else's. */
  secrets: Record<string, number>;
  /** Never changes: there to show that patches leave it out. */
  ballast: Record<string, string>;
  bumps: number;
  broken: boolean;
  log: string[];
}

export type TickCommand =
  | { type: "start" | "stop" | "bump" | "half" | "break" | "fix" | "later" }
  | { type: "timer"; ms: number };

/** A ticking room: 50 ticks a second while `phase` is "playing". */
export class TickRoom extends Room<TickState, TickCommand> {
  protected override tickRate = 50;
  protected override saveIntervalMs = 100;

  protected initialState(): TickState {
    const ballast: Record<string, string> = {};
    for (let i = 0; i < 50; i++) ballast[`k${i}`] = "x".repeat(20);
    return { phase: "playing", count: 0, secrets: {}, ballast, bumps: 0, broken: false, log: [] };
  }

  protected parseCommand(raw: unknown): TickCommand {
    return raw as TickCommand;
  }

  protected override shouldTick(): boolean {
    return this.state.phase === "playing";
  }

  /** Rooms named "onward-…" play on with nobody connected, until the count reaches 150. */
  protected override ticksWhileEmpty(): boolean {
    return this.roomId?.startsWith("onward-") === true;
  }

  protected override onTick(): void {
    if (this.state.broken) throw new TypeError("tick kaboom");
    // Rooms named "still-…" tick without anything happening in them.
    if (this.roomId?.startsWith("still-")) return;
    this.state.count += 1;
    if (this.ticksWhileEmpty() && this.state.count >= 150) this.state.phase = "over";
    this.players.forEach((player, seat) => {
      this.state.secrets[player.id] = this.state.count * (seat + 1);
    });
  }

  /** For reading only, as onHttp is. */
  protected override onHttp(): Response {
    return Response.json({ bumps: this.state.bumps, count: this.state.count });
  }

  protected onCommand(_player: Player, command: TickCommand): void | Promise<void> {
    switch (command.type) {
      case "later":
        // Not allowed: a hook may not return a promise.
        return Promise.resolve();
      case "start":
        this.state.phase = "playing";
        return;
      case "stop":
        this.state.phase = "lobby";
        return;
      case "bump":
        this.state.bumps += 1;
        return;
      case "half":
        this.state.count += 1000;
        reject("changed_my_mind");
      case "break":
        this.state.broken = true;
        return;
      case "fix":
        this.state.broken = false;
        return;
      case "timer":
        this.setTimer("bell", command.ms);
        return;
    }
  }

  protected override onTimer(name: string): void {
    this.state.log.push(`timer:${name}`);
  }

  protected override view(player: Player): unknown {
    const mine = this.state.secrets[player.id];
    return { ...this.state, secrets: mine === undefined ? {} : { [player.id]: mine } };
  }
}

export type TurnInput = { type: "add"; n: number };

/** A lockstep room that sleeps between turns: 20 a second, asked for by its players. */
export class AskedTurnRoom extends LockstepRoom<TurnInput> {
  protected override tickRate = 20;
  protected override turnClock = "players" as const;
  protected override saveIntervalMs = 500; // a checkpoint every ten turns
  protected override seatTimeoutMs = 400;
  protected override snapshotIntervalMs = 0;

  protected parseInput(raw: unknown): TurnInput {
    const input = raw as { type?: unknown; n?: unknown } | null;
    if (input?.type !== "add" || typeof input.n !== "number") reject("bad_input");
    return { type: "add", n: input.n };
  }
}

/** A lockstep room at 50 turns a second that takes a snapshot every ten turns. */
export class SnapRoom extends LockstepRoom<TurnInput> {
  protected override tickRate = 50;
  protected override snapshotIntervalMs = 200;
  protected override maxSnapshotLength = 3_000_000;
  protected override seatTimeoutMs = 2_000;

  protected parseInput(raw: unknown): TurnInput {
    const input = raw as { type?: unknown; n?: unknown } | null;
    if (input?.type !== "add" || typeof input.n !== "number") reject("bad_input");
    return { type: "add", n: input.n };
  }
}

/** The same, with the players asking for the turns: twenty a second, a snapshot every ten. */
export class AskedSnapRoom extends SnapRoom {
  protected override tickRate = 20;
  protected override turnClock = "players" as const;
  protected override snapshotIntervalMs = 500;
  protected override saveIntervalMs = 500;
}

/** A relay with a short temper: small packets, few bytes, and a host who is not waited for long. */
export class Relayed extends RelayRoom {
  protected override maxPlayers = 8;
  protected override maxPacketBytes = 1_000;
  protected override maxBytesPerSecond = 20_000;
  protected override maxFramesPerSecond = 200;
  protected override rooms = this.env.RELAYS;
  protected override hostGraceMs = 250;
  protected override keepSaves = 2;
  protected override maxSaveBytes = 40 * 1024 * 1024;
  protected override saves = {
    bucket: this.env.REPLAYS,
    bucketName: "worlds",
    endpoint: "https://s3.test/local/",
    accessKeyId: "an-id",
    secretAccessKey: "a-secret",
  };
  #changes: string[] = [];

  protected override mayHost(player: Player): boolean {
    if (player.id.startsWith("banned")) reject("banned");
    return !player.id.startsWith("guest");
  }

  protected override onJoin(player: Player): void {
    // Whoever hosts when an usher comes is shown to another room.
    if (player.id === "usher" && this.host !== null) this.movePlayer(this.host, `${this.roomId}-next`);
    if (this.roomId?.startsWith("ticking-")) this.tickRate = 1;
  }

  protected override onHostChange(host: string | null, before: string | null): void {
    this.#changes.push(`${before}>${host}`);
    if (host === "faulty") throw new Error("on purpose");
  }

  protected override onDisconnect(player: Player): void {
    if (player.id === "clumsy") throw new Error("on purpose");
  }

  protected override onHttp(): Response {
    return Response.json({ changes: this.#changes, host: this.host });
  }
}

/** A relay whose players may talk to each other, and where a host is only ever one who asked. */
export class CalmRelayed extends RelayRoom {
  protected override hostSuccession = "wait" as const;
  protected override playersMayTalk = true;
  protected override hostGraceMs = 100;
  protected override silentAfterMs = 300;
}

/** A lockstep room at 50 turns a second. */
export class TurnRoom extends LockstepRoom<TurnInput> {
  protected override tickRate = 50;
  // Ignored: a lockstep room sends every turn. Every lockstep test would fail if it were not.
  protected override patchRate = 5;
  protected override maxInputsPerTurn = 3;
  protected override seatTimeoutMs = 400;
  protected override matchQueue = this.env.MATCHES;
  protected override matchBucket = this.env.REPLAYS;

  // The match is over when the last player gives up their seat.
  protected override onLeave(player: Player): void {
    if (this.players.length === 1) {
      this.finishMatch({ reason: "everyone_left" });
      // Rooms named "once-…" are for one match, and delete themselves when it is over.
      if (this.roomId?.startsWith("once-")) this.deleteRoom();
    }
  }

  protected parseInput(raw: unknown): TurnInput {
    const input = raw as { type?: unknown; n?: unknown } | null;
    if (input?.type !== "add" || typeof input.n !== "number") reject("bad_input");
    return { type: "add", n: input.n };
  }
}

/** Pairs players and reserves a TestRoom for each pair. */
export class TestMatchmaker extends Matchmaker {
  protected override rooms = this.env.ROOMS;
}

/**
 * Waits for four players, but starts with two or more once the first has
 * waited 600 ms: long enough that four who arrive together are four on a
 * slow machine too.
 */
export class PatientMatchmaker extends TestMatchmaker {
  protected override matchSize = 4;
  protected override minPlayers = 2;
  protected override maxWaitMs = 600;
}

/**
 * Pairs players whose ratings, given as `?rating=`, are within 100 of each
 * other. A player who gives none can be matched with anyone, and
 * `?rating=boom` is a rating that cannot be looked up.
 */
export class RankedMatchmaker extends TestMatchmaker {
  protected override ratingGap = 100;

  protected override ratingOf(_player: string, request: Request): number | undefined {
    const rating = new URL(request.url).searchParams.get("rating");
    if (rating === "boom") throw new Error("no ratings today");
    return rating === null ? undefined : Number(rating);
  }
}

/** RankedMatchmaker, where the gap a player accepts grows by 100 for every 100 ms they wait. */
export class WideningMatchmaker extends RankedMatchmaker {
  protected override ratingGapPerSecond = 1000;
}

/** Threes, by rating. */
export class RankedTrios extends RankedMatchmaker {
  protected override matchSize = 3;
}

/** Fours, with parties: the first of a party waits 400 ms for the rest. */
export class PartyMatchmaker extends TestMatchmaker {
  protected override matchSize = 4;
  protected override partyWaitMs = 400;
}

/** Fours in two teams of two, by the ratings given as `?rating=`. */
export class TeamMatchmaker extends TestMatchmaker {
  protected override matchSize = 4;
  protected override teams = 2;

  protected override ratingOf(_player: string, request: Request): number | undefined {
    const rating = new URL(request.url).searchParams.get("rating");
    return rating === null ? undefined : Number(rating);
  }
}

/** Pairs players of one region, given as `?region=`, for their first 400 ms in the queue. */
export class RegionalMatchmaker extends TestMatchmaker {
  protected override regionWaitMs = 400;

  protected override regionOf(_player: string, request: Request): string | undefined {
    return new URL(request.url).searchParams.get("region") ?? undefined;
  }
}

/** TickRoom that takes a connection for dead after 600 ms of silence, and writes down who dropped. */
export class QuietRoom extends TickRoom {
  protected override silentAfterMs = 600;

  protected override onDisconnect(player: Player): void {
    this.state.log.push(`gone:${player.id}`);
  }
}

export interface LedgerState {
  /** How many times each command was applied, by the key it came with. Anything but 1 is a fault. */
  seen: Record<string, number>;
  /** The keys in the order they were applied. */
  order: string[];
  /** Goes up by one a tick, in the ticking kind. */
  ticks: number;
}

export type LedgerCommand = { type: "mark" | "refuse"; key: string };

/**
 * A room that writes down every command it applies, for the tests that drop
 * connections and restart rooms at random: a command that was lost shows as
 * a key that is missing, and one applied twice as a count of two.
 */
export class LedgerRoom extends Room<LedgerState, LedgerCommand> {
  protected override maxCommandsPerSecond = Number.POSITIVE_INFINITY;

  protected initialState(): LedgerState {
    return { seen: {}, order: [], ticks: 0 };
  }

  protected parseCommand(raw: unknown): LedgerCommand {
    const input = raw as { type?: unknown; key?: unknown } | null;
    if ((input?.type !== "mark" && input?.type !== "refuse") || typeof input.key !== "string") reject("bad_command");
    return { type: input.type, key: input.key };
  }

  protected onCommand(_player: Player, command: LedgerCommand): void {
    this.state.seen[command.key] = (this.state.seen[command.key] ?? 0) + 1;
    this.state.order.push(command.key);
    // Refused after it has written: none of it may stay.
    if (command.type === "refuse") reject("no");
  }
}

/** LedgerRoom with a simulation: 50 ticks a second, saved every 150 ms, so that a restart goes back a little. */
export class TickLedgerRoom extends LedgerRoom {
  protected override tickRate = 50;
  protected override saveIntervalMs = 150;

  protected override onTick(): void {
    this.state.ticks += 1;
  }
}

export interface PacedState {
  ticks: number;
  /** What each player's commands added up to. */
  sums: Record<string, number>;
  /** Asked to stop: it does at the next tick that sends a message. */
  stopping: boolean;
  over: boolean;
}

export type PacedCommand = { type: "add"; n: number } | { type: "stop" } | { type: "kick"; who: string };

/** A schema written by hand to the Standard Schema specification, as a library's would be. */
const pacedCommand: StandardSchemaV1<unknown, PacedCommand> = {
  "~standard": {
    version: 1,
    vendor: "tickflare-test",
    validate(value) {
      const input = value as { type?: unknown; n?: unknown; who?: unknown } | null;
      if (input?.type === "stop") return { value: { type: "stop" } };
      if (input?.type === "kick") {
        return typeof input.who === "string" ? { value: { type: "kick", who: input.who } } : { issues: [{ message: "Expected a player", path: ["who"] }] };
      }
      if (input?.type !== "add") return { issues: [{ message: "Unknown command", path: ["type"] }] };
      // What the schema gives back is what the room gets: a number sent as text is made one.
      const n = typeof input.n === "string" ? Number(input.n) : input.n;
      return typeof n === "number" && Number.isFinite(n) ? { value: { type: "add", n } } : { issues: [{ message: "Expected a number", path: ["n"] }] };
    },
  },
};

/** Ticks fifty times a second and sends ten times: every fifth tick. */
export class PacedRoom extends Room<PacedState, PacedCommand> {
  protected override tickRate = 50;
  protected override patchRate = 10;

  protected initialState(): PacedState {
    return { ticks: 0, sums: {}, stopping: false, over: false };
  }

  protected parseCommand(raw: unknown): PacedCommand {
    return parseWith(pacedCommand, raw);
  }

  protected override shouldTick(): boolean {
    return !this.state.over;
  }

  protected override onTick(): void {
    this.state.ticks += 1;
    // A message from a tick that is followed by no patch of its own. A room that was asked to
    // stop does so in such a tick, with the message still waiting for a patch.
    if (this.state.ticks % 5 === 2) {
      this.broadcast({ beat: this.state.ticks });
      if (this.state.stopping) this.state.over = true;
    }
    for (const player of this.players) {
      if (this.state.sums[player.id] === -1) {
        this.send(player.id, { bye: this.state.ticks });
        this.removePlayer(player.id, "kicked");
      }
    }
  }

  protected onCommand(player: Player, command: PacedCommand): void {
    if (command.type === "add") this.state.sums[player.id] = (this.state.sums[player.id] ?? 0) + command.n;
    else if (command.type === "stop") this.state.stopping = true;
    // Removed by the next tick, whichever that is.
    else this.state.sums[command.who] = -1;
  }
}

/** A rate that does not divide the tick rate: the gaps between patches are two ticks and three. */
export class UnevenRoom extends PacedRoom {
  protected override patchRate = 20;
}

/** Asks for more patches than there are ticks, which is one a tick. */
export class EagerRoom extends PacedRoom {
  protected override patchRate = 80;
}

export interface HistoryState {
  /** Where the runner is: one further with every tick. */
  x: number;
  playing: boolean;
  /** Each shot, with where the runner was at the tick it named and where it was when the shot arrived. */
  shots: { tick: number; was: number | null; now: number; hit: boolean }[];
  /** What a "span" command found the room to have: see `HistoryRoom.onCommand`. */
  spans: { tick: number; has: boolean[]; latest: number | null }[];
}
export type HistoryCommand =
  | { type: "shoot"; tick: number; x: number }
  | { type: "span" }
  | { type: "scribble"; tick: number }
  | { type: "play"; on: boolean };

/**
 * Ticks fifty times a second and keeps the state of its last ten ticks.
 * Rooms named "none-…" keep none, and those named "short-…" keep three.
 */
export class HistoryRoom extends Room<HistoryState, HistoryCommand> {
  protected override tickRate = 50;
  protected override historyTicks = 10;

  protected initialState(): HistoryState {
    return { x: 0, playing: true, shots: [], spans: [] };
  }

  protected parseCommand(raw: unknown): HistoryCommand {
    return raw as HistoryCommand;
  }

  protected override shouldTick(): boolean {
    return this.state.playing;
  }

  protected override onTick(): void {
    if (this.roomId?.startsWith("none-")) this.historyTicks = 0;
    if (this.roomId?.startsWith("short-")) this.historyTicks = 3;
    this.state.x += 1;
  }

  protected onCommand(_player: Player, command: HistoryCommand): void {
    switch (command.type) {
      case "shoot": {
        const then = this.stateAt(command.tick);
        this.state.shots.push({ tick: command.tick, was: then?.x ?? null, now: this.state.x, hit: then?.x === command.x });
        break;
      }
      case "span":
        this.state.spans.push({
          tick: this.tick,
          // The tick to come, the latest, and those nine, ten, three and two before it.
          has: [-1, 0, 9, 10, 3, 2].map((back) => this.stateAt(this.tick - back) !== undefined),
          latest: this.stateAt(this.tick)?.x ?? null,
        });
        break;
      case "scribble": {
        const then = this.stateAt(command.tick);
        if (then) then.x = -1;
        break;
      }
      case "play":
        this.state.playing = command.on;
        break;
    }
  }
}

export interface WatchedState {
  count: number;
  /** One number per player, which `ClosedRoom` hides from everyone else. */
  hands: Record<string, number>;
  log: string[];
}
export type WatchedCommand =
  | { type: "add"; n: number }
  | { type: "shout"; text: string }
  | { type: "census" }
  | { type: "kick"; who: string };

/** Event mode. Two may watch, and see what the players see. Nobody whose id starts with "banned". */
export class WatchedRoom extends Room<WatchedState, WatchedCommand> {
  protected override maxSpectators = 2;

  protected initialState(): WatchedState {
    return { count: 0, hands: {}, log: [] };
  }

  protected parseCommand(raw: unknown): WatchedCommand {
    return raw as WatchedCommand;
  }

  protected override onJoin(player: Player): void {
    this.state.hands[player.id] = 7 + Object.keys(this.state.hands).length;
    this.state.log.push(`join:${player.id}`);
  }

  protected override onDisconnect(player: Player): void {
    this.state.log.push(`drop:${player.id}`);
  }

  protected override onEmpty(): void {
    this.state.log.push("empty");
  }

  protected override onSpectate(player: Player): void {
    if (player.id.startsWith("banned")) throw reject("banned");
    this.state.log.push(`watch:${player.id}:${player.connected ? "seated" : "unseated"}`);
  }

  protected onCommand(player: Player, command: WatchedCommand): void {
    switch (command.type) {
      case "add":
        this.state.count += command.n;
        break;
      case "shout":
        this.broadcast({ said: command.text, by: player.id });
        this.send(player.id, { whispered: command.text });
        break;
      case "census":
        this.state.log.push(`watching:${this.spectators}`);
        break;
      case "kick":
        this.removePlayer(command.who, "kicked");
        break;
    }
  }
}

/** The same, with the spectators 400 ms behind. */
export class LateRoom extends WatchedRoom {
  protected override spectatorDelayMs = 400;
}

/** Shows each player their own hand only, and does not say what a spectator may see. */
export class ClosedRoom extends WatchedRoom {
  protected override view(player: Player): unknown {
    return { count: this.state.count, hand: this.state.hands[player.id] ?? null };
  }
}

/** The same, and it says: a spectator sees the count and how many hands there are. */
export class HiddenRoom extends ClosedRoom {
  protected override spectatorView(): unknown {
    return { count: this.state.count, hands: Object.keys(this.state.hands).length };
  }
}

/** Ticks fifty times a second, with the spectators 300 ms behind. */
export class LateTicks extends Room<{ n: number }, { type: "noop" }> {
  protected override tickRate = 50;
  protected override maxSpectators = 2;
  protected override spectatorDelayMs = 300;

  protected initialState(): { n: number } {
    return { n: 0 };
  }

  protected parseCommand(raw: unknown): { type: "noop" } {
    return raw as { type: "noop" };
  }

  protected override onTick(): void {
    this.state.n += 1;
    if (this.state.n % 10 === 0) this.broadcast({ beat: this.state.n });
  }

  protected onCommand(): void {}
}

/** Signs the join tokens accepted under /secure. */
export const TEST_SECRET = "test-secret-0123456789";

/** TestRoom that writes down the names its players come with. */
export class NameRoom extends TestRoom {
  protected override onJoin(player: Player): void {
    this.state.log.push(`join:${player.id}:${player.name ?? "-"}`);
    this.send(player.id, { hello: player.name ?? player.id });
  }

  protected override onReconnect(player: Player): void {
    this.state.log.push(`back:${player.id}:${player.name ?? "-"}`);
  }

  protected override onHttp(_request: Request, player: Player): Response {
    return Response.json({ id: player.id, name: player.name ?? null });
  }
}

/** The password resets the test accounts were asked to send, in place of emails. */
export const sentResets: PasswordReset[] = [];

export function testAccounts(env: Cloudflare.Env, options: Partial<AccountsOptions> = {}): Accounts {
  return new Accounts(env.DB, {
    secret: TEST_SECRET,
    sendPasswordReset: (reset) => void sentResets.push(reset),
    allowedOrigins: ["https://allowed.test"],
    data: {
      avatar: { read: "public", write: "owner" },
      settings: { write: "owner" },
      rating: { read: "public" },
    },
    maxDataKeys: 4,
    maxDataBytes: 1024,
    // Accounts brought over from elsewhere carry "plain:<password>", which nobody should ever do.
    verifyImportedPassword: (hash, password) => hash === `plain:${password}`,
    ...options,
  });
}

function whoIs(request: Request): string | Response {
  const player = new URL(request.url).searchParams.get("player");
  return player ?? new Response("Who are you?", { status: 401 });
}

/**
 * `whoIs`, and the party as `?party=<id>:<size>`. Only for tests: a real game
 * takes the party from something the player cannot write, such as a join token.
 */
function whoIsInParty(request: Request): Authenticated | Response {
  const url = new URL(request.url);
  const player = url.searchParams.get("player");
  if (!player) return new Response("Who are you?", { status: 401 });
  const party = url.searchParams.get("party");
  if (!party) return player;
  const [id, size] = party.split(":");
  return { id: player, party: { id: id!, size: Number(size) } };
}

// ---------------------------------------------------------------------------
// Fixtures for the awkward cases: slow deliveries, restarts mid-simulation, values that cannot be saved.
// ---------------------------------------------------------------------------

/**
 * TestRoom with a handover that takes 100 ms, as an RPC to a cold room might,
 * that fails for rooms called "nowhere-...", and a few extra commands.
 */
export class EdgeRoom extends TestRoom {
  protected override maxPlayers = 4;
  protected override matchBucket = this.env.REPLAYS;
  protected override rooms = this.env.EDGE;

  protected override parseCommand(raw: unknown): TestCommand {
    const type = (raw as { type?: unknown } | null)?.type;
    if (typeof type === "string" && type.startsWith("edge:")) return raw as TestCommand;
    return super.parseCommand(raw);
  }

  protected override onJoin(player: Player): void {
    const me = this.players.find((p) => p.id === player.id);
    this.state.log.push(`join:${player.id}:${me?.connected}`);
  }

  protected override onCommand(player: Player, command: TestCommand): void | Promise<void> {
    const c = command as unknown as { type: string; id?: string; to?: string };
    switch (c.type) {
      case "edge:finishBig":
        this.state.total += 5;
        this.finishMatch({ n: BigInt(1) as unknown as number });
        return;
      case "edge:moveAndDelete":
        this.movePlayer(player.id, c.to!, { gold: 7 });
        this.deleteRoom();
        return;
      case "edge:scribbleAndDelete":
        this.ctx.storage.sql.exec("CREATE TABLE IF NOT EXISTS notes (text TEXT NOT NULL)");
        this.ctx.storage.sql.exec("INSERT INTO notes (text) VALUES ('goes with the room')");
        this.deleteRoom();
        return;
      case "edge:tellThenDelete":
        // What a room does to take itself off a list somewhere before it goes.
        this.defer(async () => {
          await scheduler.wait(150);
          await this.env.REPLAYS.put(`farewell/${this.roomId}`, "gone");
        });
        this.deleteRoom();
        return;
      case "edge:moveOther":
        this.movePlayer(c.id!, c.to!, { gold: 7 });
        return;
      case "edge:carryBad":
        this.state.total += 5;
        this.movePlayer(player.id, c.to!, { n: BigInt(1) });
        return;
      case "edge:later":
        this.state.log.push("asked");
        this.defer(async () => {
          await scheduler.wait(20);
          const outcome = await this.act(() => {
            this.state.log.push("later");
          });
          await this.act(() => {
            this.state.log.push(`outcome:${outcome.ok}`);
          });
        });
        return;
      case "edge:laterThenReject":
        this.defer(() => this.act(() => void this.state.log.push("never")));
        return reject("changed_my_mind");
      case "edge:actRejects":
        this.defer(async () => {
          const outcome = await this.act(() => {
            this.state.total += 1000;
            reject("not_now");
          });
          await this.act(() => void this.state.log.push(`refused:${outcome.ok ? "" : outcome.reason}`));
        });
        return;
      case "edge:scribble": {
        // A hook that keeps something in the room's database itself, then changes its mind.
        const sql = this.ctx.storage.sql;
        sql.exec("CREATE TABLE IF NOT EXISTS notes (text TEXT NOT NULL)");
        sql.exec("INSERT INTO notes (text) VALUES ('written by a hook that failed')");
        return reject("changed_my_mind");
      }
    }
    return super.onCommand(player, command);
  }

  /** Reading is all onHttp is for. This one changes the state anyway. */
  protected override onHttp(): Response {
    this.state.total += 1000;
    return new Response("poked");
  }

  protected override async handOver(roomId: string, playerId: string, carry: unknown): Promise<void> {
    await scheduler.wait(100);
    if (roomId.startsWith("nowhere-")) throw new Error("that room cannot be reached");
    await super.handOver(roomId, playerId, carry);
  }
}

/** TickRoom that never reaches its save interval during a test, and can finish a match. */
export class LazyTickRoom extends TickRoom {
  protected override saveIntervalMs = 60_000;
  protected override matchQueue = this.env.MATCHES;

  protected override onCommand(player: Player, command: TickCommand): void {
    if ((command as { type: string }).type === "win") {
      this.state.bumps = 99;
      this.finishMatch({ winner: player.id });
      return;
    }
    super.onCommand(player, command);
  }
}

/** One command every two seconds. */
export class HalfRate extends TestRoom {
  protected override maxCommandsPerSecond = 0.5;
}

/** A matchmaker whose reservation takes 100 ms and is written down. */
export class SlowLobby extends TestMatchmaker {
  protected override async reserveRoom(
    roomId: string,
    players: string[],
    locationHint: DurableObjectLocationHint | undefined,
  ): Promise<void> {
    await scheduler.wait(100);
    await this.ctx.storage.put(`reserved:${roomId}`, players);
    await super.reserveRoom(roomId, players, locationHint);
  }
}

/** A matchmaker whose first reservation fails. */
export class FlakyLobby extends TestMatchmaker {
  #failed = false;

  protected override async reserveRoom(
    roomId: string,
    players: string[],
    locationHint: DurableObjectLocationHint | undefined,
  ): Promise<void> {
    if (!this.#failed) {
      this.#failed = true;
      throw new Error("no room to be had");
    }
    await super.reserveRoom(roomId, players, locationHint);
  }
}

export interface ZoneState {
  /** One zone per player: what they see, and its version. */
  zones: Record<string, { n: number; v: number }>;
}

export type ZoneCommand =
  /** Changes a zone and its version. */
  | { type: "poke"; zone: string }
  /** Changes a zone without its version: not something a game should do, there to show what is skipped. */
  | { type: "sneak"; zone: string };

/** A ticking room whose views have versions: each player sees their own zone. */
export class ZoneRoom extends Room<ZoneState, ZoneCommand> {
  protected override tickRate = 50;
  /** How many times each player's view was built. */
  #built = new Map<string, number>();

  protected initialState(): ZoneState {
    return { zones: {} };
  }

  protected parseCommand(raw: unknown): ZoneCommand {
    return raw as ZoneCommand;
  }

  protected override onJoin(player: Player): void {
    this.state.zones[player.id] = { n: 0, v: 0 };
  }

  protected onCommand(_player: Player, command: ZoneCommand): void {
    const zone = this.state.zones[command.zone];
    if (!zone) reject("no_zone");
    zone.n += 1;
    if (command.type === "poke") zone.v += 1;
  }

  protected override view(player: Player): unknown {
    this.#built.set(player.id, (this.#built.get(player.id) ?? 0) + 1);
    return { mine: this.state.zones[player.id] ?? null };
  }

  protected override viewVersion(player: Player): unknown {
    return this.state.zones[player.id]?.v;
  }

  protected override onHttp(): Response {
    return Response.json({ built: Object.fromEntries(this.#built), tick: this.tick });
  }
}

/** The same in event mode: a change is sent as it is made. */
export class EventZoneRoom extends ZoneRoom {
  protected override tickRate = 0;
}

export default {
  async fetch(request, env): Promise<Response> {
    const accounts = testAccounts(env);
    const response =
      (await accounts.route(request)) ??
      (await routeToRoom(request, { rooms: env.NAMES, prefix: "/named", authenticate: accounts.authenticate })) ??
      (await routeToRoom(request, { rooms: env.NAMES, prefix: "/members", authenticate: accounts.requireAccount })) ??
      (await routeToRoom(request, { rooms: env.NAMES, prefix: "/tokens", authenticate: tokenAuth({ secret: TEST_SECRET }) })) ??
      (await routeToRoom(request, { rooms: env.NAMES, prefix: "/greet", authenticate: whoIs })) ??
      (await routeToRoom(request, { rooms: env.ROOMS, authenticate: whoIs })) ??
      (await routeToRoom(request, { rooms: env.TICKS, prefix: "/ticks", authenticate: whoIs })) ??
      (await routeToRoom(request, { rooms: env.ZONES, prefix: "/zones", authenticate: whoIs })) ??
      (await routeToRoom(request, { rooms: env.EVENTZONES, prefix: "/eventzones", authenticate: whoIs })) ??
      (await routeToRoom(request, { rooms: env.QUIET, prefix: "/quiet", authenticate: whoIs })) ??
      (await routeToRoom(request, { rooms: env.RELAYS, prefix: "/relays", authenticate: whoIs })) ??
      (await routeToRoom(request, { rooms: env.CALMRELAYS, prefix: "/calmrelays", authenticate: whoIs })) ??
      (await routeToRoom(request, { rooms: env.TURNS, prefix: "/turns", authenticate: whoIs })) ??
      (await routeToRoom(request, { rooms: env.ASKED, prefix: "/asked", authenticate: whoIs })) ??
      (await routeToRoom(request, { rooms: env.SNAPS, prefix: "/snaps", authenticate: whoIs })) ??
      (await routeToRoom(request, { rooms: env.ASKEDSNAPS, prefix: "/askedsnaps", authenticate: whoIs })) ??
      (await routeToMatchmaker(request, { matchmakers: env.MATCHMAKER, authenticate: whoIs })) ??
      (await routeToRoom(request, { rooms: env.AWAY, prefix: "/away", authenticate: whoIs })) ??
      (await routeToRoom(request, { rooms: env.SHAPES, prefix: "/shapes", authenticate: whoIs })) ??
      (await routeToRoom(request, { rooms: env.PLAIN, prefix: "/plain", authenticate: whoIs })) ??
      (await routeToMatchmaker(request, { matchmakers: env.PATIENT, prefix: "/patient", authenticate: whoIs })) ??
      (await routeToRoom(request, { rooms: env.EDGE, prefix: "/edge", authenticate: whoIs })) ??
      (await routeToRoom(request, { rooms: env.LAZY, prefix: "/lazy", authenticate: whoIs })) ??
      (await routeToRoom(request, { rooms: env.PACED, prefix: "/paced", authenticate: whoIs })) ??
      (await routeToRoom(request, { rooms: env.UNEVEN, prefix: "/uneven", authenticate: whoIs })) ??
      (await routeToRoom(request, { rooms: env.EAGER, prefix: "/eager", authenticate: whoIs })) ??
      (await routeToRoom(request, { rooms: env.HISTORY, prefix: "/history", authenticate: whoIs })) ??
      (await routeToRoom(request, { rooms: env.WATCHED, prefix: "/watched", authenticate: whoIs })) ??
      (await routeToRoom(request, { rooms: env.LATE, prefix: "/late", authenticate: whoIs })) ??
      (await routeToRoom(request, { rooms: env.CLOSED, prefix: "/closed", authenticate: whoIs })) ??
      (await routeToRoom(request, { rooms: env.HIDDEN, prefix: "/hidden", authenticate: whoIs })) ??
      (await routeToRoom(request, { rooms: env.LATETICKS, prefix: "/lateticks", authenticate: whoIs })) ??
      (await routeToRoom(request, { rooms: env.LEDGER, prefix: "/ledger", authenticate: whoIs })) ??
      (await routeToRoom(request, { rooms: env.TICKLEDGER, prefix: "/tickledger", authenticate: whoIs })) ??
      (await routeToRoom(request, { rooms: env.HALF, prefix: "/half", authenticate: whoIs })) ??
      (await routeToMatchmaker(request, { matchmakers: env.RANKED, prefix: "/ranked", authenticate: whoIs })) ??
      (await routeToMatchmaker(request, { matchmakers: env.PARTIES, prefix: "/parties", authenticate: whoIsInParty })) ??
      (await routeToMatchmaker(request, { matchmakers: env.PARTIES, prefix: "/forged", authenticate: whoIs })) ??
      (await routeToMatchmaker(request, { matchmakers: env.PARTIES, prefix: "/partytokens", authenticate: tokenAuth({ secret: TEST_SECRET }) })) ??
      (await routeToMatchmaker(request, { matchmakers: env.TEAMS, prefix: "/teams", authenticate: whoIsInParty })) ??
      (await routeToMatchmaker(request, { matchmakers: env.WIDENING, prefix: "/widening", authenticate: whoIs })) ??
      (await routeToMatchmaker(request, { matchmakers: env.TRIOS, prefix: "/trios", authenticate: whoIs })) ??
      (await routeToMatchmaker(request, { matchmakers: env.REGIONAL, prefix: "/regional", authenticate: whoIs })) ??
      (await routeToMatchmaker(request, { matchmakers: env.SLOW, prefix: "/slow", authenticate: whoIs })) ??
      (await routeToMatchmaker(request, { matchmakers: env.FLAKY, prefix: "/flaky", authenticate: whoIs })) ??
      (await routeToRoom(request, {
        rooms: env.ROOMS,
        prefix: "/secure",
        authenticate: tokenAuth({ secret: TEST_SECRET }),
      }));
    if (response) return response;
    if (new URL(request.url).pathname === "/matches") {
      return Response.json(await recentMatches(env.DB, 100));
    }
    return new Response("Not found", { status: 404 });
  },

  async queue(batch, env): Promise<void> {
    await recordMatches(batch, env.DB);
  },
} satisfies ExportedHandler<Cloudflare.Env, import("../src/protocol.js").MatchResult>;
