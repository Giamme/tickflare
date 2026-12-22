import { DurableObject } from "cloudflare:workers";
import {
  CloseCode,
  PING,
  PONG,
  PROTOCOL_VERSION,
  type MatchResult,
  type Player,
  type ServerMessage,
} from "../protocol.js";
import { BINARY_PATCHES } from "../binary.js";
import { DeltaSender, type SeatedSocket } from "./delta.js";
import { SpectatorLine, SPECTATOR_ID_TAG, SPECTATOR_TAG } from "./spectators.js";
import { MAX_CLOSE_REASON, readFrame, refuse, type ClientFrame } from "./frames.js";
import { NAME_HEADER, PLAYER_HEADER, ROOM_HEADER, SPECTATOR_HEADER, type RoomNamespace } from "./gateway.js";
import { RateLimiter } from "./limiter.js";
import { SignalSender, type Signal } from "./signals.js";
import { Tracker } from "./tracked.js";
import { RoomStorage, type OutboxEntry } from "./storage.js";

/** Thrown by a hook to refuse a command, a join or a leave. The reason is sent to the client. */
export class Rejection extends Error {
  /** Sent to the client as the reason. */
  readonly reason: string;

  constructor(reason: string) {
    super(reason);
    this.name = "Rejection";
    this.reason = reason;
  }
}

/** What `act` reports: the hook's changes were committed, or it was refused and why. */
export type ActOutcome =
  | {
      /** The hook's changes were committed and sent. */
      ok: true;
    }
  | {
      /** The hook was refused: nothing it did was kept. */
      ok: false;
      /** What it passed to `reject()`, or `internal_error` if it threw. */
      reason: string;
    };

/** What one room or matchmaker asks of another over RPC. @internal */
export type RoomCall =
  | { op: "arrive"; roomId: string; playerId: string; carry: unknown }
  | { op: "signal"; from: string | null; data: unknown }
  | { op: "reserve"; roomId: string; players: string[]; teams?: string[][] };

/** Refuse what the current hook was asked to do. Everything the hook changed is rolled back. */
export function reject(reason: string): never {
  throw new Rejection(reason);
}

type Outcome = { ok: true } | { ok: false; reason: string };

/** Everything a hook may change, as JSON. A hook that fails is rolled back to this. */
interface Committed {
  state: string;
  roster: string;
  timers: string;
}

const SOCKET_OPEN = 1;

/** Marks the socket of a client that asked for patches in binary. No player's id starts with a control character. */
const BINARY_TAG = "\u0001patches=b1";
/** Marks the socket of a client that speaks version 2 of the protocol: it knows array patches. */
const V2_TAG = "\u0001v=2";
/** Marks the socket of a client that speaks version 3: it is told who came and went, not the whole list of players. */
const V3_TAG = "\u0001v=3";
/** Marks the socket of a client that speaks version 4: it is told the room's clock. */
const V4_TAG = "\u0001v=4";
/** Marks the socket of a client that speaks version 5: it can be told which of its commands were handled. */
const V5_TAG = "\u0001v=5";
/** Starts the tag that holds the name a client of version 5 gave itself. */
const CLIENT_TAG = "\u0001c=";
/** What a client may name itself: short, and nothing that needs escaping anywhere. */
const CLIENT_NAME = /^[\w-]{1,64}$/;
/** How many of a client's latest refused commands the room remembers the reasons of. */
const REFUSALS_KEPT = 8;
/** How much of each of those reasons it remembers, in characters. */
const REASON_KEPT = 120;
/**
 * The most that is written to the room's row of which commands were handled,
 * in characters: about fifteen hundred clients. The row holds the state and
 * the seats too, and Cloudflare allows it 2 MB. Past this the clients that
 * connected longest ago are left out, and are told nothing when they come
 * back after the room has slept.
 */
const HANDLED_CHARS = 100_000;
const isMark = (tag: string) => tag.charCodeAt(0) === 1;

/**
 * What the room remembers of the commands of one client, by the player it
 * plays for. A client that names itself numbers its commands upwards for
 * as long as it lives, so one number says how far the room has got with
 * them, and a command that is sent again after a lost connection is known
 * for what it is.
 */
interface Handled {
  /** The name the client gave itself: another client of the same player starts over. */
  client: string;
  /** The `id` of the latest command or leave of its that was handled, applied or refused. 0 for none. */
  last: number;
  /**
   * The room can say what became of the commands after this one, up to
   * `last`, and not of those up to it. 0 while it can say of every one. It
   * moves when a command arrives that is not the next: the ones between were
   * given up by the client, or were handled here without a write (refused,
   * or applied and changing nothing) before the room slept, and are gone
   * from what it remembers. And when a refusal is forgotten for a newer one.
   */
  from: number;
  /** The latest of them that were refused, oldest first, each with its reason. */
  refused: [id: number, reason: string][];
  /** This record as it goes into the room's row, until it changes. */
  json?: string;
}

/**
 * What the room notes on a socket itself, where it outlasts this instance.
 * `replaced`: a newer connection of the same player took over. `silent`: it
 * was closed by the room, for its silence or for a packet, and its player
 * dropped then. `untracked`: the room came back from an older
 * save under it, see `#load`.
 */
interface SocketNote {
  replaced?: boolean;
  silent?: boolean;
  untracked?: boolean;
}

/** What a socket's tags say: whose it is, and what its client asked for. */
interface SocketInfo {
  id: string | undefined;
  /** Whether it has any tag besides the player's id. */
  marked: boolean;
  binary: boolean;
  arrays: boolean;
  /** Version 3: presence as changes. */
  presence: boolean;
  /** Version 4: told the room's clock. */
  clock: boolean;
  /** Version 5: can be told which of its commands were handled. */
  resumes: boolean;
  /** The name its client gave itself, if it gave one. */
  client: string | undefined;
  /** It is a spectator's: `id` is then undefined, since nobody's seat is behind it. */
  spectator: boolean;
}
/**
 * In a room with more than `PRESENCE_CROWD` connections, the least time
 * between two tellings of who is here, in milliseconds. What changes sooner
 * than that after the last is told together when it is up: a hundred players
 * who arrive or drop in the same moment are one frame to everyone, not a
 * hundred. In a smaller room every change is told at once.
 */
const PRESENCE_GAP_MS = 100;
const PRESENCE_CROWD = 64;
/** Prefix of every timer name the kernel keeps for itself. */
const KERNEL_TIMER = "tickflare:";
/** Prefix of the kernel's own timers, which give up the seats of players who stay away. */
const AWAY_TIMER = "tickflare:away:";
/** Set by `deleteRoom()`: when it fires, the room deletes everything it stored. */
const DELETE_TIMER = "tickflare:delete";
/** A room that still owes a delivery puts its deletion off by this much, and tries the delivery again. */
const DELETE_RETRY_MS = 30_000;
/**
 * While the simulation runs, the room keeps an alarm this far ahead of
 * itself, and sets it again each time it fires.
 *
 * Cloudflare takes an object that has had no incoming event for 70 to 140
 * seconds out of memory, simulation and all. A keepalive does not count:
 * Cloudflare answers it without waking the room. A pending timer
 * holds the object for at most 15 minutes. So without this, a match in which
 * nobody sends a command would stop, and stay stopped until someone did. An
 * alarm is an event, and when Cloudflare restarts the room for any other
 * reason, it is also what brings the simulation back.
 *
 * Each firing costs a row written and a request. The deadline is kept in
 * memory, not with the timers, so setting it again writes nothing else.
 */
const AWAKE_MS = 30_000;
/** Where earlier versions kept the deadline, with the timers. A room saved by one may still have it. */
const AWAKE_TIMER = "tickflare:awake";
/** How long a room that is being deleted waits for deferred work that is still running. */
const DELETE_PATIENCE_MS = 10_000;
/**
 * How long a room keeps sending a player on to the room it handed them to,
 * counted from the moment it first told them. Long enough for a client whose
 * connection dropped just then to come back and be told again.
 */
const FORWARD_GRACE_MS = 30_000;
/** Consecutive failed ticks after which the simulation pauses until the next event. */
const MAX_FAILED_TICKS = 5;
/**
 * Rooms that send a patch for every tick, even when they catch up several at
 * once: a lockstep room's view is one turn, and a client must see each.
 */
const patchesEachTick = new WeakSet<object>();

/** Has `room` send a patch for every tick it runs, also when catching up. @internal */
export function patchEachTick(room: object): void {
  patchesEachTick.add(room);
}

/** Set by a relay room whose host has dropped: when it fires, the role is given up for them. */
const HOST_TIMER = "tickflare:host";
/** How often a room that passes packets on looks for connections that have gone silent, in milliseconds. */
const PACKET_SWEEP_MS = 5_000;

/**
 * What a room that passes packets on plugs into the kernel. The first four
 * are called inside a hook: what they change in the state is kept or rolled
 * back with it.
 *
 * @internal
 */
export interface PacketHandler {
  /** `player` has a new connection, in place of any they had. It is not open yet. */
  connecting(player: Player): void;
  /** `playerId` has no connection any more, and keeps their seat for now. */
  dropped(playerId: string): void;
  /** `playerId` has lost their seat, or has been moved to another room. */
  removed(playerId: string): void;
  /** The timer set with `setHostTimer` has fired. */
  hostTimeout(): void;
  /** `ws` is the connection of `playerId`. Told once for each, and for all of them again when the room wakes. */
  linked(ws: WebSocket, playerId: string): void;
  /** Those among the players it holds for connected who are not in `connected`: the room lost them without being told. */
  missing(connected: Set<string>): string[];
  /** A binary frame. Returns a reason if the connection has to be closed over it. */
  packet(ws: WebSocket, playerId: string, frame: ArrayBuffer): string | undefined;
}

const packetHandlers = new WeakMap<object, PacketHandler>();

/** Has `room` hand its binary frames to `handler`. @internal */
export function passPackets(room: object, handler: PacketHandler): void {
  packetHandlers.set(room, handler);
}

/**
 * Sets, or with undefined clears, the timer that ends in `hostTimeout`.
 * Returns when it fires. Call from inside a hook.
 *
 * @internal
 */
export let setHostTimer: (room: Room<any, any, any>, delayMs: number | undefined) => number | undefined;

/** While the simulation runs, how often clients of version 4 are told the room's clock, in milliseconds. */
const CLOCK_EVERY_MS = 5_000;

/**
 * An authoritative game room: one Durable Object per room.
 *
 * Event mode (the default) has no tick loop. The room wakes when a player
 * connects, sends a command, drops or leaves, or when a timer fires. It runs
 * the matching hook, saves what changed and sends each connected player their
 * view of the state. Between events it hibernates while the WebSockets stay
 * open, and rebuilds itself from storage on the next event.
 *
 * State sync adds a simulation: set `tickRate` and the room calls `onTick`
 * that many times a second while players are connected, sending each player
 * only what changed in their view since the previous tick.
 *
 * Hooks are synchronous and change `this.state` in place. The state must be
 * JSON-serializable. A hook that calls `reject()` or throws leaves no trace:
 * state, seats and timers go back to what they were.
 */
export abstract class Room<State, Command = unknown, Env = Cloudflare.Env> extends DurableObject<Env> {
  static {
    setHostTimer = (room, delayMs) => {
      room.#timers.delete(HOST_TIMER);
      if (delayMs === undefined || !Number.isFinite(delayMs)) return undefined;
      const firesAt = Date.now() + Math.ceil(Math.max(0, delayMs));
      room.#timers.set(HOST_TIMER, firesAt);
      return firesAt;
    };
  }

  /** How many distinct players may hold a seat at once. */
  protected maxPlayers = Number.POSITIVE_INFINITY;

  /** Longest client frame accepted, in characters. */
  protected maxMessageLength = 16 * 1024;

  /**
   * How long a disconnected player keeps their seat, in milliseconds. When it
   * runs out, `onLeave` is called and the seat is given up, as if the player
   * had left; a later connection from them is a new join. The default,
   * `Infinity`, keeps seats until the player leaves or is removed, which is
   * what a game played over days wants. A real-time room should set it, or
   * closed tabs fill the room for good.
   */
  protected seatTimeoutMs = Number.POSITIVE_INFINITY;

  /**
   * How many frames a second one player may send, and also how many they may
   * send in a single burst. Frames over the limit are refused with
   * `rate_limited` and never reach `parseCommand`. `Infinity` turns it off.
   */
  protected maxCommandsPerSecond = 30;

  /**
   * Whether the room remembers which commands of each client it has handled,
   * so that a client whose connection dropped can be told when it is back,
   * send again the ones that never arrived, and have none applied twice.
   * `RoomClient` does this by itself. On by default.
   *
   * What was handled is saved with the state, in the same row, so the two
   * are always of the same moment. A ticking room that also records commands
   * somewhere of its own as they arrive should call `saveNow()` in the same
   * hook, as for anything else it writes itself, or turn this off: after a
   * restart the room would otherwise take a command that is sent again for
   * new, though its own record has it.
   */
  protected rememberCommands = true;

  /**
   * Where `finishMatch` announces a finished match. Set it to a Queue binding:
   * `protected override matchQueue = this.env.MATCHES;`
   */
  protected matchQueue: Queue<MatchResult> | undefined;

  /**
   * Where `finishMatch` stores the replay it is given, if any. Set it to an R2
   * binding: `protected override matchBucket = this.env.REPLAYS;`
   */
  protected matchBucket: R2Bucket | undefined;

  /**
   * Where the other rooms are, for `movePlayer` and `signal`: the Durable
   * Object namespace they live in, usually this room's own.
   * `protected override rooms = this.env.ROOMS;`
   */
  protected rooms: RoomNamespace | undefined;

  /** Simulation rate in ticks per second. 0, the default, is event mode: no tick loop. */
  protected tickRate = 0;

  /**
   * How many times a second a ticking room sends what changed, when that is
   * to be less often than it simulates. 0, the default, sends after every
   * tick, and so does any rate that is not below `tickRate`.
   *
   * With `tickRate = 60` and `patchRate = 20` the room moves things sixty
   * times a second and sends every third tick, in one patch that takes each
   * player's view from the last one sent to now. What a patch costs, the
   * comparison of every player's view and the bytes, is then paid a third
   * as often; a tick costs what it did. With a rate that does not divide
   * `tickRate` the gaps between patches differ by a tick, and average out.
   *
   * What waits for the patch: the `ack` of a command, since it says that
   * the view shows the command, and messages sent with `send()` and
   * `broadcast()` from `onTick`, so that they still arrive after the patch
   * that shows their tick. Whatever is waiting goes out at once when the
   * simulation stops, and in a tick that removes a player. A lockstep room
   * sends every turn, whatever this says.
   *
   * `RoomClient.patchRate` tells the client, and `BufferedInterpolator`
   * keeps as much more of a delay as it takes to always have two patches to
   * draw between.
   */
  protected patchRate = 0;

  /**
   * How many connections may watch the room without a seat in it. 0, the
   * default, lets nobody watch.
   *
   * A spectator connects with `?spectate=1` (`new RoomClient(url, {
   * spectate: true })`) and is sent `spectatorView()`, kept up to date as a
   * player's view is. They take no seat: they are not among `players`, no
   * hook but `onSpectate` hears of them, what they send is refused, and a
   * room with nobody but spectators connected is empty. They also hear what
   * the room sends with `broadcast()`, and who is here.
   *
   * Not for lockstep rooms, whose state is on the clients.
   */
  protected maxSpectators = 0;

  /**
   * How far behind the room its spectators are, in milliseconds. 0, the
   * default, sends them every change as the players are sent it.
   *
   * With a delay, nothing reaches a spectator sooner than that after the
   * players: not the view, not who is here, not a broadcast. It is what
   * keeps someone who watches from telling someone who plays what they
   * cannot see yet. A spectator who connects waits this long for their first
   * view, unless others are watching already.
   *
   * What it costs: the changes of that long are held in memory, and a room
   * that would be asleep stays awake for as long after each change, while
   * someone watches.
   */
  protected spectatorDelayMs = 0;

  /**
   * How many ticks of the state a ticking room keeps to look back at with
   * `stateAt`. 0, the default, keeps none.
   *
   * It is for judging a command by what its player was looking at when they
   * sent it, which is a moment ago: a shot at a runner drawn where they were
   * a tenth of a second back. Set it to as many ticks as the lag you mean to
   * forgive: 12 at 60 ticks a second is 200 ms. It is also as far as a client
   * that lies about what it saw can reach back, so no more than that.
   *
   * Kept in memory, as the JSON the room has of each tick anyway: it costs no
   * work in a tick, and as many states of memory as it is long. A room that
   * restarts, or whose simulation stops, has none until it has ticked again.
   */
  protected historyTicks = 0;

  /**
   * While the room is ticking, the most ticks it runs back to back to catch
   * up when it wakes late. The simulation keeps to a fixed clock: tick `n`
   * is due `n / tickRate` seconds after the clock started, and a room that
   * wakes late, because a tick or an event took long or the machine was
   * busy, runs every tick that has come due since, each with the same `dt`,
   * and sends one patch for all of them.
   *
   * When more than this many are due, after a stall of a fraction of a
   * second, the room runs this many and lets the rest go: the clock moves on,
   * and the game is that much behind the wall clock for good, instead of
   * fast-forwarding through a burst of ticks. 1 never catches up, which is
   * how rooms ran before 0.2.
   */
  protected maxCatchUpTicks = 5;

  /**
   * While the room is ticking, how often the state is written to storage, in
   * milliseconds. It is also written whenever the simulation stops. A room
   * that is torn down mid-simulation (a deploy, a crash) resumes from the
   * last write.
   */
  protected saveIntervalMs = 5_000;

  /**
   * While the room is ticking, how long a connection may send nothing, not
   * a command and not a keepalive, before it is taken for dead and closed
   * with `CloseCode.Silent`. The player is then away, as after any other
   * drop: `onDisconnect` runs and their seat timeout starts.
   *
   * A room ticks for as long as someone is connected, and is billed for it.
   * A connection whose other end is gone without the room being told would
   * keep it awake for nobody, and this is what ends that. Tickflare's
   * clients send a keepalive every 25 seconds, so the default of two
   * minutes never closes one that is there; a client of your own has to
   * send `ping` at least this often. 0 never closes a connection for
   * silence. A room that is not ticking never does either: it is asleep.
   */
  protected silentAfterMs = 120_000;

  /**
   * Whether the kernel follows what each hook writes to the state, rather
   * than turning the whole state into JSON after every hook to see what
   * changed and to be able to undo it. On by default: a hook then costs what
   * it touches, not what the state weighs.
   *
   * It means that inside a hook other than `onTick`, `this.state` and
   * everything reached through it are proxies of the state's objects. They
   * read and write like the objects themselves, with two exceptions: a proxy
   * is not `===` to an object that did not come from the state, and
   * `structuredClone` refuses one. `plain(value)` gives the object underneath
   * for those. Reach the state through `this.state` in every hook, rather
   * than through a reference kept from an earlier one: a change made through
   * such a reference is not seen until the next tick or save, and is not
   * undone if the hook is refused.
   *
   * Set to false to have every hook work on the plain state, at the old cost.
   */
  protected trackChanges = true;

  /**
   * The authoritative state. Change it only inside hooks, through
   * `this.state`: see `trackChanges` for what a hook is handed.
   */
  protected get state(): State {
    return this.#tracker.active ? this.#tracker.wrap(this.#state) : this.#state;
  }

  /** Replaces the whole state. Like any other change, only inside hooks. */
  protected set state(value: State) {
    if (!this.#tracker.active) {
      this.#state = value;
      return;
    }
    const before = this.#state;
    this.#tracker.note(() => {
      this.#state = before;
    });
    this.#state = this.#tracker.clean(value);
  }

  /** The state itself: plain objects, never proxies. */
  #state!: State;
  #tracker = new Tracker();
  /**
   * The state has changed since `#committed.state` was written. Happens while
   * ticking, when a tracked hook changes the state and nothing needs its JSON
   * yet. Whatever does need it calls `#snapshot` first.
   */
  #stale = false;

  #loaded = false;
  /** The room's database. Set by `#load`. */
  #store!: RoomStorage;
  #seq = 0;
  #roster: string[] = [];
  /** Timer name to the time it fires, in epoch milliseconds. */
  #timers = new Map<string, number>();
  #committed: Committed = { state: "", roster: "[]", timers: "[]" };
  /** What the spectators are sent, and when: see `SpectatorLine`. */
  #line = new SpectatorLine(() => this.#watching());
  /** The state after each of the last `historyTicks` ticks, by tick: see `stateAt`. In order of tick. */
  #history = new Map<number, string>();
  /** Seats given up during this event. Their sockets are closed once the event is over. */
  #removed: { id: string; reason: string }[] = [];
  /** The timers changed, so the object's alarm has to be moved before the event ends. */
  #alarmStale = false;

  /** The id this room is known by. Learned from the gateway or from `reserve`. */
  #roomId: string | null = null;
  /** If set, only these players may take a seat. Set by a matchmaker through `reserve`. */
  #invited: string[] | null = null;
  /** The sides a matchmaker split the invited players into, if it did. */
  #teams: string[][] | null = null;
  /** Players the current hook is handing to another room, not yet committed. */
  #moved: { player: string; to: string; carry: unknown }[] = [];
  /** Messages for other rooms sent by the current hook, not yet committed. */
  #signals: Signal[] = [];
  /** Messages for players, as frames, waiting for the end of the event. `to` null is everyone. */
  #mail: { to: string | null; frame: string }[] = [];
  /** Messages sent from ticks that no patch has followed yet: see `patchRate`. */
  #heldMail: { to: string | null; frame: string }[] = [];
  /** While ticking: the commands each socket has had applied and not yet been told about. */
  #owed = new Map<WebSocket, number[]>();
  /** The command being handled, and who sent it. */
  #answering: { ws: WebSocket; id: number } | undefined;
  /** Work for after the event, from `defer`. */
  #deferred: (() => unknown)[] = [];
  /** Deferred tasks that have started and not finished. */
  #working = new Set<Promise<unknown>>();
  /** Messages for other rooms that are committed and waiting to go out. */
  #outgoing = new SignalSender();
  #flushing = false;
  /** Seats changed in a way the remaining players have not been told about yet. */
  #presenceStale = false;
  /** When each connection last sent a frame, while this instance has been in memory. */
  #heard = new WeakMap<WebSocket, number>();
  /** Since when this instance has been in memory: what it knows of no connection's silence before. */
  readonly #since = Date.now();
  /** When connections are next looked at for silence. */
  #sweepAt = 0;
  /** While the simulation should be running: when the alarm that keeps it going next fires. See `AWAKE_MS`. */
  #awakeAt: number | undefined;
  /**
   * The players as they were last told to everyone, by id. Clients that are
   * told changes hold this list. Unknown after a restart, until the next
   * time the whole list goes out.
   */
  #told: Map<string, Player> | undefined;
  /** When who is here was last told to everyone. */
  #toldAt = 0;
  /** Set while a telling is put off until `PRESENCE_GAP_MS` after the last. */
  #tellLater: ReturnType<typeof setTimeout> | undefined;
  /**
   * The connections welcomed since the last telling. Each holds the list as
   * it was when it connected, which is not what `#told` says.
   */
  #welcomed = new Set<WebSocket>();
  /** Finished matches announced by the current hook, not yet committed. */
  #finished: { message: MatchResult; replay?: string }[] = [];
  /** There are finished matches or handovers in storage that still have to be delivered. */
  #outboxPending = false;
  /** The current hook asked for its changes to be written at once. */
  #saveAsked = false;
  /** The player whose join or reconnect hook is running. Their socket is not accepted yet. */
  #connecting: string | null = null;
  /** A hook has returned a promise, so the state may be changed behind the kernel's back. */
  #suspect = false;
  /** `onHttp` calls that have not returned yet. They may not change the state either. */
  #reading = 0;

  /** Holds each player to `maxCommandsPerSecond`. */
  #limiter = new RateLimiter();
  /**
   * Which commands of each seated player's client have been handled: see
   * `Handled`. Saved in the room's row whenever the state is, so that what
   * storage says was handled is what the saved state shows.
   */
  #handled = new Map<string, Handled>();

  /** Ticks run since the room was created. */
  #tick = 0;
  /** Set while the simulation is running: the timer for the next wake-up. */
  #loop: ReturnType<typeof setTimeout> | undefined;
  /**
   * The simulation's clock: tick `#clockTick` was due at `#clockAt`, in epoch
   * milliseconds, and each tick after it `1000 / tickRate` later. Set when
   * the simulation starts, and moved on when ticks are let go.
   */
  #clockTick = 0;
  #clockAt = 0;
  /** Goes up each time the clock starts over or moves on: a client keeps a clock per epoch. */
  #epoch = 0;
  /** When clients were last told the clock, in epoch milliseconds. */
  #clockToldAt = 0;
  /** The committed state is newer than what is in storage. Only happens while ticking. */
  #unsaved = false;
  #ticksSinceSave = 0;
  #failedTicks = 0;
  /** onTick kept failing, so the loop stays off until something else happens. */
  #stalled = false;
  /** Knows what each socket holds, to send it only the difference at the next tick. */
  #deltas = new DeltaSender();

  constructor(ctx: DurableObjectState, env: Env) {
    super(ctx, env);
    // Keepalives are answered by the runtime, so they never wake the room.
    ctx.setWebSocketAutoResponse(new WebSocketRequestResponsePair(PING, PONG));
  }

  /** The state of a brand new room. */
  protected abstract initialState(): State;

  /**
   * Turn an untrusted client payload into a command. Check everything here:
   * `raw` is whatever the client sent. Throwing refuses the command.
   */
  protected abstract parseCommand(raw: unknown): Command;

  /** Apply a command. Call `reject()` to refuse it. */
  protected abstract onCommand(player: Player, command: Command): void;

  /** A player takes a seat for the first time. Call `reject()` to turn them away. */
  protected onJoin(_player: Player): void {}

  /** A seated player's last connection closed. They keep their seat. */
  protected onDisconnect(_player: Player): void {}

  /** A seated player connected again after being fully disconnected. */
  protected onReconnect(_player: Player): void {}

  /**
   * A player is giving up their seat: they asked to leave, or they stayed
   * disconnected for longer than `seatTimeoutMs`. Tidy up after them here;
   * they are removed when this returns. Call `reject()` to make them stay.
   */
  protected onLeave(_player: Player): void {}

  /**
   * The last seat was given up: nobody is in the room any more, whichever way
   * they went (they left, stayed away too long, were removed, or moved to
   * another room). `this.players` is empty. Nothing ends a room by itself, so
   * this is where to say what becomes of it: `deleteRoom()`, a timer that
   * deletes it unless somebody comes back, or nothing, for a room that waits
   * for its next players. Not called for a room nobody ever sat in.
   *
   * It runs as a hook of its own, straight after the one that emptied the
   * room. If it fails it alone is undone: the players are still gone.
   */
  protected onEmpty(): void {}

  /** A timer set with `setTimer(name, ...)` ran out. */
  protected onTimer(_name: string): void {}

  /**
   * Advance the simulation by one step of `dt` seconds (always `1 / tickRate`).
   * Runs `tickRate` times a second while the room is ticking, on a fixed
   * clock: a room that wakes late runs the ticks it owes back to back. See
   * `maxCatchUpTicks`.
   */
  protected onTick(_dt: number): void {}

  /**
   * Whether the simulation should be running. Checked after every event and
   * every tick, so base it on the state, e.g. `this.state.phase === "playing"`.
   * While it returns false the room behaves as in event mode and can
   * hibernate. The room does not tick while nobody is connected, unless
   * `ticksWhileEmpty()` says so.
   */
  protected shouldTick(): boolean {
    return true;
  }

  /**
   * Whether the simulation keeps running while nobody is connected, for a
   * match that has to reach its end whoever is watching. `shouldTick()` has
   * to agree. Checked like `shouldTick()`, so base it on the state.
   *
   * Give such a room an end. It is awake, and billed, for every second it
   * ticks, and nobody is there to notice one that never stops: have `onTick`
   * finish or delete the room when the match is over or has run too long.
   * After a deploy or a crash it carries on from its last save within
   * twenty seconds.
   */
  protected ticksWhileEmpty(): boolean {
    return false;
  }

  /**
   * A plain HTTP request for this room, sent to `{prefix}/{roomId}/...` and
   * already authenticated by the gateway. For reading from the room, e.g. a
   * replay or a scoreboard: changes made to the state here are not saved or
   * sent to anyone.
   */
  protected onHttp(_request: Request, _player: Player): Response | Promise<Response> {
    return new Response("Not found", { status: 404 });
  }

  /** What `player` is allowed to see. Defaults to the whole state. */
  protected view(_player: Player): unknown {
    return this.state;
  }

  /**
   * What spectators see: one view for all of them. Defaults to the whole
   * state, in a room where that is what players see too. A room with a
   * `view()` of its own hides something from its players, and has to say
   * here what someone who watches may see: until it does, it takes no
   * spectators.
   */
  protected spectatorView(): unknown {
    return this.state;
  }

  /**
   * Someone asks to watch, in a room with `maxSpectators`. Throw
   * `reject("reason")` to turn them away. `player.connected` says whether
   * they also hold a seat and are connected to it. A hook like the others:
   * what it changes is kept.
   */
  protected onSpectate(_player: Player): void {}

  /** How many spectators are connected. */
  protected get spectators(): number {
    return this.#watching().length;
  }

  /**
   * A number or string that changes whenever what `view(player)` returns
   * would change, so that a player whose view has the same version as the
   * one they were last sent is skipped: their `view()` is not called and
   * nothing is compared. Without it, every view is built for every change and
   * every tick. Undefined, the default, means "build the view".
   *
   * Make it a version, not a flag for "changed just now": it is compared with
   * the version of what the player was last sent, which can be several ticks
   * back. Counters that only go up are the usual way, such as one for each
   * cell of a grid that goes up whenever anything in the cell changes, summed
   * over the cells the player can see. If it stays the same when the view
   * changes, the player misses the change until it moves again.
   */
  protected viewVersion(_player: Player): unknown {
    return undefined;
  }

  /** Everyone with a seat, in join order. */
  protected get players(): Player[] {
    // One pass over the sockets, not one per player: a join tells everyone this list.
    const connected = this.#connectedIds();
    return this.#roster.map((id) => ({ id, connected: id === this.#connecting || connected.has(id) }));
  }

  /** Number of state changes so far. */
  protected get seq(): number {
    return this.#seq;
  }

  /** Number of ticks run so far. */
  protected get tick(): number {
    return this.#tick;
  }

  /**
   * The state as it was after tick `tick`, which is what the patch of that
   * tick showed, or undefined if the room does not have it: `historyTicks`
   * is 0, the tick is older than that many ticks or has not run yet, or the
   * simulation has stopped or the room restarted since. The latest it has is
   * `stateAt(this.tick)`, the state as the last tick left it, without what
   * commands did since. Where there is none, judge by `this.state`.
   *
   * A tick with a fraction, as `BufferedInterpolator.drawnTick()` gives it,
   * is taken as the nearest whole one. Where half a tick matters, take the
   * ticks on either side and blend what you need from them.
   *
   * It is the whole state, not a player's view of it, and a copy of your
   * own, made from that tick's JSON on every call: it costs what the state
   * weighs to parse, so call it once for a command and keep what it gave.
   * Changing the copy changes nothing in the room.
   */
  protected stateAt(tick: number): State | undefined {
    const kept = this.#history.get(Math.round(tick));
    return kept === undefined ? undefined : (JSON.parse(kept) as State);
  }

  /** The id this room is reached under, once someone has connected through the gateway. */
  protected get roomId(): string | null {
    return this.#roomId;
  }

  /**
   * The players a matchmaker reserved this room for, or null if it was not
   * reserved. Only they can take a seat (players handed over from another
   * room aside), so a match can start once all of them have joined.
   */
  protected get invited(): readonly string[] | null {
    return this.#invited;
  }

  /**
   * The sides the matchmaker split the invited players into, each a list of
   * player ids, or null if it did not: see `Matchmaker.teams`.
   */
  protected get teams(): readonly (readonly string[])[] | null {
    return this.#teams;
  }

  /**
   * Have what the current hook changes written to storage as soon as the hook
   * returns, instead of at the next save interval. Only matters while the
   * room is ticking; outside the simulation every change is written at once.
   * Use it when the hook also writes to the room's database itself, so the
   * two cannot come apart. Call from inside a hook.
   */
  protected saveNow(): void {
    this.#saveAsked = true;
  }

  /**
   * Announce that a match is over. `result` is yours to define (winner,
   * scores, ...). It is put on `matchQueue` together with the room id and the
   * players, for a queue consumer such as `recordMatches` to store. Pass a
   * `replay` to have it written to `matchBucket` first; the message then
   * carries its key. Call from inside a hook.
   *
   * The announcement is saved with the room and sent after the hook has
   * committed. If sending fails it is tried again on the room's next event.
   */
  protected finishMatch(result: Record<string, unknown> = {}, replay?: unknown): void {
    if (!this.matchQueue) throw new TypeError("finishMatch() needs matchQueue to be set");
    const message: MatchResult = {
      id: crypto.randomUUID(),
      room: this.#roomId,
      endedAt: Date.now(),
      players: [...this.#roster],
      result,
    };
    if (replay !== undefined && this.matchBucket) {
      message.replayKey = `replays/${message.id}.json`;
      this.#finished.push({ message, replay: JSON.stringify(replay) });
    } else {
      this.#finished.push({ message });
    }
  }

  /**
   * Hand a player over to another room, for worlds that are split across
   * rooms. Their seat here is given up; once the other room has accepted
   * them, their connection is closed with `CloseCode.Moved` and the client
   * reconnects there by itself. `carry` (JSON) is delivered to the other
   * room's `onArrive`: put in it whatever the player takes along. Remove
   * their part of this room's state yourself. Call from inside a hook, and
   * set `rooms`.
   *
   * A player who is not connected at that moment is sent on when they next
   * connect here.
   */
  protected movePlayer(playerId: string, toRoomId: string, carry?: unknown): void {
    if (!this.roomsFor(toRoomId) && this.handOver === Room.prototype.handOver) {
      throw new TypeError("movePlayer() needs `rooms` to be set");
    }
    const seat = this.#roster.indexOf(playerId);
    if (seat === -1) return;
    this.#roster.splice(seat, 1);
    this.#timers.delete(AWAY_TIMER + playerId);
    this.#moved.push({ player: playerId, to: toRoomId, carry: carry ?? null });
    packetHandlers.get(this)?.removed(playerId);
  }

  /**
   * Deliver a player to another room, through `roomsFor`. If it throws, the
   * handover is tried again on this room's next event.
   */
  protected async handOver(roomId: string, playerId: string, carry: unknown): Promise<void> {
    await this.#roomStub(roomId).tickflare({ op: "arrive", roomId, playerId, carry });
  }

  /**
   * A player handed over by another room takes their seat. `carry` is what
   * that room passed to `movePlayer`. Defaults to treating them as a new
   * player.
   */
  protected onArrive(player: Player, _carry: unknown): void {
    this.onJoin(player);
  }

  async #arrive(roomId: string, playerId: string, carry: unknown): Promise<void> {
    this.#load();
    this.#learnRoomId(roomId);
    this.#store.atomically(() => {
      this.#store.putArrival(playerId, carry);
      // They are coming back, so stop sending them to where they went.
      this.#store.removeForward(playerId);
    });
    await this.#finish();
  }

  /**
   * Send a message to one player, outside the state: an event they should
   * hear about once ("you were hit", a result with more in it than an ack),
   * or a stream you keep in step yourself. The client receives it in
   * `onMessage`.
   *
   * Messages go out when the event that sent them is over, in the order they
   * were sent: after the state frame that event caused, or in a ticking room
   * after the tick's patch. A message sent while handling a command can so
   * arrive before the next tick shows the command's effect. A message to a
   * player who is not connected is dropped, and so is everything a hook sent
   * if that hook is refused. Unlike the state, nothing is sent again on
   * reconnect: send what a returning player needs from `onReconnect`.
   */
  protected send(playerId: string, message: unknown): void {
    this.#mail.push({ to: playerId, frame: messageFrame(message) });
  }

  /** `send` to every player who is connected, and to those who watch: see `maxSpectators`. */
  protected broadcast(message: unknown): void {
    this.#mail.push({ to: null, frame: messageFrame(message) });
  }

  /**
   * Run `task` once this event is over, outside the hook: for talking to the
   * world, which hooks cannot do because they are synchronous. Writing to
   * D1, calling another Durable Object, `fetch`. Dropped if the hook is
   * refused. Not awaited by anything and not retried: failures are logged.
   * To change the state with what comes back, use `act`; to be sure it gets
   * done across restarts, keep what is owed in the state and a timer that
   * tries again.
   */
  protected defer(task: () => unknown): void {
    this.#deferred.push(task);
  }

  /**
   * Run `hook` like any other hook, from code that is not one: the end of a
   * deferred task, a promise that resolved, an RPC method of your own. Its
   * changes are committed and sent, or all taken back if it throws or calls
   * `reject()`, which is what the returned outcome reports.
   */
  protected async act(hook: () => void): Promise<ActOutcome> {
    this.#load();
    const outcome = this.#apply(hook);
    await this.#finish();
    return outcome;
  }

  /**
   * Send a message to another room, which receives it in `onSignal`. It goes
   * out once after this hook has committed. It is not saved and not retried:
   * use it for things that are replaced by the next one anyway, such as a
   * snapshot of what is near a border. Call from inside a hook, and set
   * `rooms`.
   *
   * With `onlyIfWatched`, a room that reports nobody connected is left alone
   * for two seconds at a time, so an empty neighbour is not kept awake.
   */
  protected signal(roomId: string, data: unknown, options: { onlyIfWatched?: boolean } = {}): void {
    if (!this.roomsFor(roomId) && this.relay === Room.prototype.relay) {
      throw new TypeError("signal() needs `rooms` to be set");
    }
    // A signal goes out after the hook, so it takes a copy: what it was given may be part of the state.
    const copy: unknown = this.#tracker.active ? JSON.parse(JSON.stringify(data ?? null)) : (data ?? null);
    this.#signals.push({ to: roomId, data: copy, onlyIfWatched: options.onlyIfWatched === true });
  }

  /**
   * Deliver a signal to another room, through `roomsFor`, resolving to
   * whether anyone is connected there.
   */
  protected async relay(roomId: string, data: unknown): Promise<boolean> {
    const watched = await this.#roomStub(roomId).tickflare({ op: "signal", from: this.roomId, data });
    return watched === true;
  }

  /** Another room sent this one a message with `signal`. */
  protected onSignal(_fromRoomId: string, _data: unknown): void {}

  /**
   * How rooms and matchmakers reach each other over RPC: handing a player
   * over, delivering a signal, reserving a room for a match. Reserved for
   * Tickflare: don't call it, and don't name a method of your own `tickflare`.
   * @internal
   */
  async tickflare(call: RoomCall): Promise<unknown> {
    switch (call.op) {
      case "arrive":
        return this.#arrive(call.roomId, call.playerId, call.carry);
      case "signal":
        return this.#hear(call.from ?? "", call.data);
      case "reserve":
        return this.#reserve(call.roomId, call.players, call.teams);
    }
  }

  /**
   * The namespace the room called `roomId` lives in. Defaults to `rooms`.
   * Override it when handovers and signals go to rooms of more than one
   * class, e.g. by the id's prefix.
   */
  protected roomsFor(_roomId: string): RoomNamespace | undefined {
    return this.rooms;
  }

  #roomStub(roomId: string): { tickflare(call: RoomCall): Promise<unknown> } {
    const rooms = this.roomsFor(roomId);
    if (!rooms) throw new TypeError("reaching another room needs `rooms` to be set");
    return rooms.get(rooms.idFromName(roomId)) as unknown as { tickflare(call: RoomCall): Promise<unknown> };
  }

  async #hear(fromRoomId: string, data: unknown): Promise<boolean> {
    this.#load();
    this.#apply(() => this.onSignal(fromRoomId, data));
    await this.#finish();
    return this.#anySeated();
  }

  /**
   * A matchmaker is about to send a match's players here: the room is created
   * where the matchmaker asked for it and closed to everyone but `playerIds`.
   */
  async #reserve(roomId: string, playerIds: string[], teams?: string[][]): Promise<void> {
    this.#load();
    this.#learnRoomId(roomId);
    this.#invited = [...playerIds];
    this.#store.setMeta("invited", JSON.stringify(playerIds));
    if (teams) {
      this.#teams = teams.map((team) => [...team]);
      this.#store.setMeta("teams", JSON.stringify(teams));
    }
    await this.#finish();
  }

  /**
   * Run `onTimer(name)` once, `delayMs` from now. A timer with the same name
   * is replaced. Returns the time it fires in epoch milliseconds, which you
   * can put in the state to show a countdown. Call from inside a hook.
   *
   * Timers are saved with the room, so they survive hibernation and restarts.
   */
  protected setTimer(name: string, delayMs: number): number {
    if (!name) throw new TypeError("A timer needs a name");
    if (name.startsWith(KERNEL_TIMER)) throw new TypeError(`Timer names starting with "${KERNEL_TIMER}" are reserved`);
    if (!Number.isFinite(delayMs) || delayMs < 0) {
      throw new RangeError("delayMs must be a non-negative number");
    }
    const firesAt = Date.now() + Math.ceil(delayMs);
    this.#timers.set(name, firesAt);
    return firesAt;
  }

  /**
   * End this room for good. Shortly after the current event, everyone still
   * connected is disconnected with `CloseCode.Removed` and the reason
   * `"room_deleted"`, and everything the room stored is deleted: its state,
   * seats and timers, a lockstep recording, and any tables of your own. With
   * nothing stored the Durable Object itself ceases to exist.
   *
   * What the room still owes is delivered first: a finished match's result,
   * a player on their way to another room. Until it is, the room stays.
   * Work passed to `defer()` that is still running is given ten seconds to
   * finish.
   *
   * The room id is not used up. Someone who comes to it later finds a new,
   * empty room. Call from inside a hook.
   */
  protected deleteRoom(): void {
    this.#timers.set(DELETE_TIMER, Date.now());
  }

  /** Cancel a timer. Does nothing if it is not set. Call from inside a hook. */
  protected clearTimer(name: string): void {
    this.#timers.delete(name);
  }

  /**
   * Take a player's seat away and close their connection with
   * `CloseCode.Removed` and `reason`. `onLeave` is not called: clean up their
   * part of the state yourself. Call from inside a hook.
   */
  protected removePlayer(playerId: string, reason = "removed"): void {
    const seat = this.#roster.indexOf(playerId);
    if (seat === -1) return;
    this.#roster.splice(seat, 1);
    this.#timers.delete(AWAY_TIMER + playerId);
    this.#removed.push({ id: playerId, reason });
    packetHandlers.get(this)?.removed(playerId);
  }

  /** Durable Object entry point for connections and HTTP requests from the gateway. Tickflare's: override `onHttp` instead. */
  override async fetch(request: Request): Promise<Response> {
    // Someone who asks to watch comes under a header of their own: see `routeToRoom`.
    const watcherId = request.headers.get(SPECTATOR_HEADER);
    const playerId = request.headers.get(PLAYER_HEADER) ?? watcherId;
    if (!playerId) {
      return new Response("Missing player identity", { status: 401 });
    }
    this.#load();
    const roomId = request.headers.get(ROOM_HEADER);
    if (roomId) this.#learnRoomId(roomId);
    const name = nameFrom(request);
    if (request.headers.get("Upgrade")?.toLowerCase() !== "websocket") {
      // While onHttp runs, the state is compared with `#committed.state` to see that it left it alone.
      this.#freshen();
      this.#reading += 1;
      try {
        const player: Player = { id: playerId, connected: this.#isConnected(playerId) };
        if (name !== undefined) player.name = name;
        return await this.onHttp(request, player);
      } finally {
        // onHttp is for reading. Whatever it changed is not kept.
        this.#reading -= 1;
        this.#undoDrift();
        await this.#finish();
      }
    }
    const asked = new URL(request.url).searchParams;
    // By the header, or by the query alone when the gateway in front is not `routeToRoom`.
    if (watcherId !== null || asked.get("spectate") === "1") {
      const response = this.#spectate(playerId, name);
      await this.#finish();
      return response;
    }
    const marks: string[] = [];
    if (asked.get("patches") === BINARY_PATCHES) marks.push(BINARY_TAG);
    if (Number(asked.get("v")) >= 2) marks.push(V2_TAG);
    if (Number(asked.get("v")) >= 3) marks.push(V3_TAG);
    if (Number(asked.get("v")) >= 4) marks.push(V4_TAG);
    if (Number(asked.get("v")) >= 5) {
      marks.push(V5_TAG);
      const client = asked.get("client");
      if (this.rememberCommands && client !== null && CLIENT_NAME.test(client)) marks.push(CLIENT_TAG + client);
    }
    const response = this.#connect(playerId, name, marks);
    await this.#finish();
    return response;
  }

  /** Durable Object entry point for incoming frames. Tickflare's: override `parseCommand` and `onCommand` instead. */
  override async webSocketMessage(ws: WebSocket, message: string | ArrayBuffer): Promise<void> {
    this.#heard.set(ws, Date.now());
    const packets = typeof message === "string" ? undefined : packetHandlers.get(this);
    if (packets) return this.#pass(ws, message as ArrayBuffer, packets);
    this.#load();
    this.#receive(ws, message);
    await this.#finish();
  }

  /**
   * A packet for others, in a room that passes them on. It changes nothing
   * in the room, so it goes through none of what a command does: there can
   * be hundreds a second.
   */
  async #pass(ws: WebSocket, frame: ArrayBuffer, packets: PacketHandler): Promise<void> {
    const woke = !this.#loaded;
    this.#load();
    const playerId = this.#playerOf(ws);
    const refused = playerId === undefined ? undefined : packets.packet(ws, playerId, frame);
    if (refused !== undefined) this.#shut(ws, CloseCode.PacketRefused, refused);
    // Such a room has no simulation to look for silent connections in, and it is these that a
    // host who is gone without a word leaves behind.
    const now = Date.now();
    const sweep = this.silentAfterMs > 0 && now >= this.#sweepAt;
    if (sweep) {
      this.#sweepAt = now + Math.min(PACKET_SWEEP_MS, this.silentAfterMs / 2);
      this.#closeSilent(now);
    }
    if (woke || sweep || refused !== undefined || this.tickRate > 0) await this.#finish();
  }

  /** Closes a connection from this side, and has its player drop now rather than when the other end answers. */
  #shut(ws: WebSocket, code: number, reason: string): void {
    try {
      // Marked: the player drops now, once. If the other end answers the close, that is not a
      // second drop.
      this.#note(ws, { silent: true });
      ws.close(code, reason);
    } catch {
      // Already closed.
    }
    this.#dropped(ws, true);
  }

  /** Durable Object entry point for closed connections. Tickflare's: override `onDisconnect` instead. */
  override async webSocketClose(ws: WebSocket, code: number, reason: string): Promise<void> {
    // Runtimes with a compatibility date before 2026-04-07 need the close echoed back.
    try {
      ws.close(code === 1005 || code === 1006 ? 1000 : code, reason);
    } catch {
      // Already closed.
    }
    this.#load();
    this.#dropped(ws);
    await this.#finish();
  }

  /** Durable Object entry point for broken connections. Tickflare's: override `onDisconnect` instead. */
  override async webSocketError(ws: WebSocket): Promise<void> {
    this.#load();
    this.#dropped(ws);
    await this.#finish();
  }

  /** Durable Object entry point for the alarm that drives timers and retries. Tickflare's: override `onTimer` instead. */
  override async alarm(): Promise<void> {
    this.#load();
    // The alarm is always set for the earliest timer, so that one is due even
    // if this clock reads a little early.
    const now = Math.max(Date.now(), this.#nextTimer() ?? 0);
    const due = [...this.#timers]
      .filter(([, firesAt]) => firesAt <= now)
      .sort((a, b) => a[1] - b[1]);

    let doomed = false;
    for (const [name, firesAt] of due) {
      // A timer that fired earlier in this batch may have cleared or moved this one.
      if (this.#timers.get(name) !== firesAt) continue;
      // Deleting comes last, after everything else that is due and after what is owed has gone out.
      if (name === DELETE_TIMER) {
        doomed = true;
        continue;
      }
      // Spend the timer first, on its own, so a failing hook cannot bring it back.
      this.#apply(() => this.#timers.delete(name));
      if (name.startsWith(AWAY_TIMER)) this.#giveUpSeat(name.slice(AWAY_TIMER.length));
      // Saved at once, even while ticking: the timer is spent, so its effect must not be lost.
      else if (name === HOST_TIMER) this.#apply(() => packetHandlers.get(this)?.hostTimeout(), true);
      else this.#apply(() => this.onTimer(name), true);
    }
    this.#alarmStale = true;
    await this.#finish();
    if (doomed) await this.#delete();
  }

  /** `deleteRoom()` was called, and its moment has come. */
  async #delete(): Promise<void> {
    // Deferred work that is under way gets to finish: it may be telling someone that this room is going.
    const patience = scheduler.wait(DELETE_PATIENCE_MS);
    while (this.#working.size > 0) {
      const waited = await Promise.race([Promise.allSettled([...this.#working]).then(() => true), patience.then(() => false)]);
      if (!waited) break;
    }
    if (this.#store.hasOutbox()) {
      // Something is still owed, and `#finish` has just failed to deliver it. Keep the room, and
      // let the next alarm try again.
      this.#apply(() => this.#timers.set(DELETE_TIMER, Date.now() + DELETE_RETRY_MS));
      this.#alarmStale = true;
      await this.#finish();
      return;
    }
    for (const ws of this.ctx.getWebSockets()) {
      try {
        ws.close(CloseCode.Removed, "room_deleted");
      } catch {
        // Already closed.
      }
    }
    await this.ctx.storage.deleteAlarm();
    await this.ctx.storage.deleteAll();
    // Wait until the deletion is on disk. That is also when the close frames above are let out.
    await this.ctx.storage.sync();
    // Whatever this instance still holds in memory describes a room that is gone. Start over:
    // the next event, if one ever comes, finds a new room. Cloudflare logs the reason as an
    // uncaught error, so it says what it is.
    (this.ctx.abort as (reason?: string, options?: { retryAlarm?: boolean }) => void)(
      "deleteRoom(): this room deleted itself and its storage. Not a failure.",
      { retryAlarm: false },
    );
  }

  #connect(playerId: string, name: string | undefined, marks: string[] = []): Response {
    const pair = new WebSocketPair();
    const client = pair[0];
    const server = pair[1];
    const player: Player = { id: playerId, connected: true };
    if (name !== undefined) player.name = name;
    /** The player had their seat before this connection: what their client sent before was sent to this seat. */
    const seated = this.#roster.includes(playerId);
    /** The name the client gave itself, if the room remembers commands and it gave one. */
    const named = marks.find((mark) => mark.startsWith(CLIENT_TAG))?.slice(CLIENT_TAG.length);
    const packets = packetHandlers.get(this);

    if (!seated) {
      const arrival = this.#store.arrival(playerId);
      // A player handed over by another room is always let in.
      if (arrival === undefined) {
        const forward = this.#store.forward(playerId);
        if (forward && !forward.delivered) {
          // This room is still handing them over. Hold the connection without a seat:
          // it is closed with `Moved` as soon as the other room has them.
          this.#replaceSockets(playerId);
          this.ctx.acceptWebSocket(server, [playerId]);
          return new Response(null, { status: 101, webSocket: client });
        }
        if (forward && (forward.expires === null || forward.expires > Date.now())) {
          // They were handed over while away, or the news did not reach them. Send them on.
          if (forward.expires === null) this.#store.expireForward(playerId, Date.now() + FORWARD_GRACE_MS);
          return refuse(client, server, CloseCode.Moved, forward.room);
        }
        if (forward) this.#store.removeForward(playerId);
        if (this.#invited && !this.#invited.includes(playerId)) {
          return refuse(client, server, CloseCode.JoinRejected, "not_invited");
        }
        if (this.#roster.length >= this.maxPlayers) {
          return refuse(client, server, CloseCode.RoomFull, "room_full");
        }
      }
      // A new seat starts over: nothing sent to an earlier one counts. Noted before the join is
      // saved, so that the same write holds it.
      this.#handled.delete(playerId);
      if (named !== undefined) this.#handled.set(playerId, { client: named, last: 0, from: 0, refused: [] });
      const joined = this.#apply(() => {
        this.#roster.push(playerId);
        this.#connecting = playerId;
        packets?.connecting(player);
        if (arrival !== undefined) {
          this.onArrive(player, JSON.parse(arrival));
          this.#store.removeArrival(playerId);
        } else {
          this.onJoin(player);
        }
      });
      if (!joined.ok) {
        this.#handled.delete(playerId);
        return refuse(client, server, CloseCode.JoinRejected, joined.reason);
      }
    } else {
      // On its own, as when they drop. Also for a connection in place of one that is still open,
      // which no hook hears of: what was on its way on the old one is lost.
      if (packets) {
        this.#apply(() => {
          this.#connecting = playerId;
          packets.connecting(player);
        });
      }
      if (!this.#isConnected(playerId)) {
        this.#apply(() => {
          this.#timers.delete(AWAY_TIMER + playerId);
          this.#connecting = playerId;
          this.onReconnect(player);
        });
      }
    }
    // A hook may have removed the very player who is connecting.
    if (!this.#roster.includes(playerId)) {
      const reason = this.#removed.find((seat) => seat.id === playerId)?.reason ?? "removed";
      return refuse(client, server, CloseCode.Removed, reason);
    }

    // One connection per player: the newest wins.
    this.#replaceSockets(playerId);
    // What the client asked for is kept with the socket, where it outlasts the room's sleep.
    this.ctx.acceptWebSocket(server, [playerId, ...marks]);
    this.#heard.set(server, Date.now());
    packets?.linked(server, playerId);
    let resumed: Handled | undefined;
    if (named !== undefined && seated) {
      const known = this.#handled.get(playerId);
      if (known?.client === named) {
        // The client the seat last heard from, on a new connection: it is told how far the room
        // got with its commands.
        resumed = known;
      } else {
        // Another client than the one the room remembers: a page that was loaded again, or a
        // second device. Whether the room ever heard from it is not known, so it is told nothing,
        // and counts from here. Written now: a client the room knows is one in storage.
        this.#handled.set(playerId, { client: named, last: 0, from: 0, refused: [] });
        this.#saveHandled();
      }
    }
    this.#welcome(server, player, this.#loop !== undefined, resumed);
    this.#broadcastPresence(server);

    return new Response(null, { status: 101, webSocket: client });
  }

  /** Someone asks to watch: see `maxSpectators`. */
  #spectate(playerId: string, name: string | undefined): Response {
    const pair = new WebSocketPair();
    const client = pair[0];
    const server = pair[1];
    const tag = SPECTATOR_ID_TAG + playerId;
    // Cloudflare takes no tag longer than this.
    if (!(this.maxSpectators > 0) || patchesEachTick.has(this) || tag.length > 256) {
      return refuse(client, server, CloseCode.JoinRejected, "no_spectators");
    }
    if (this.view !== Room.prototype.view && this.spectatorView === Room.prototype.spectatorView) {
      console.error(
        "[tickflare] this room has a view() of its own and no spectatorView(): it has to say what a spectator may see before it takes any.",
      );
      return refuse(client, server, CloseCode.JoinRejected, "no_spectators");
    }
    const others = this.#watching().filter((ws) => !this.ctx.getTags(ws).includes(tag));
    if (others.length >= this.maxSpectators) {
      return refuse(client, server, CloseCode.RoomFull, "spectators_full");
    }
    const player: Player = { id: playerId, connected: this.#isConnected(playerId) };
    if (name !== undefined) player.name = name;
    const asked = this.#apply(() => this.onSpectate(player));
    if (!asked.ok) return refuse(client, server, CloseCode.JoinRejected, asked.reason);

    // One connection per spectator: the newest wins.
    for (const old of this.ctx.getWebSockets(tag)) {
      try {
        old.close(CloseCode.Replaced, "replaced");
      } catch {
        // Already closed.
      }
    }
    // Before this socket is among those the line sends to: what a line without a delay lets out
    // at once is in the welcome.
    if (!this.#line.running) this.#show(true);
    this.ctx.acceptWebSocket(server, [SPECTATOR_TAG, tag]);
    this.#heard.set(server, Date.now());
    // Nothing of the room as it is now: who they are, then what the others have been shown. For
    // the first to watch there is no such view yet, and it follows when its time has come.
    this.#send(server, {
      t: "spectating",
      v: 5,
      you: playerId,
      tickRate: this.tickRate,
      ...(this.#patchRate() > 0 ? { patchRate: this.#patchRate() } : {}),
      delay: Math.max(0, this.spectatorDelayMs),
      players: this.#line.players ?? [],
    });
    const shown = this.#line.shown;
    if (shown) this.#send(server, { t: "state", seq: shown.seq, tick: shown.tick, state: shown.view });
    return new Response(null, { status: 101, webSocket: client });
  }

  /** The open sockets of the spectators. */
  #watching(): WebSocket[] {
    return this.ctx.getWebSockets(SPECTATOR_TAG).filter((ws) => ws.readyState === SOCKET_OPEN);
  }

  /**
   * The players have just been sent the state as it is now: the spectators'
   * line takes their view of it. `starting` when it is to start whoever is
   * watching, for a spectator who is about to be.
   */
  #show(starting = false): void {
    if (!this.#line.running && !starting) {
      // Stopped while someone watches: it held too much, and starts over.
      if (!(this.maxSpectators > 0) || this.#watching().length === 0) return;
      starting = true;
    }
    if (!starting && !this.#line.keep(this.#watching().length > 0)) return;
    let view: unknown;
    try {
      view = this.spectatorView();
    } catch (err) {
      console.error("[tickflare] spectatorView() failed; the spectators keep the view they have:", err);
      return;
    }
    const delay = Math.max(0, this.spectatorDelayMs);
    const begins = !this.#line.running;
    this.#line.take(view, this.#seq, this.#tick, delay);
    if (begins) this.#line.tell(this.players, delay);
  }

  /**
   * Sends a socket everything from the start: who they are, the players and
   * their whole view. `resumed`, on a new connection of a client that held
   * the seat before, also tells it which of its commands were handled.
   */
  #welcome(ws: WebSocket, player: Player, ticking: boolean, resumed?: Handled): void {
    const welcome = JSON.stringify({
      t: "welcome",
      v: this.#versionOf(ws),
      you: player.id,
      seq: this.#seq,
      tick: this.#tick,
      tickRate: this.tickRate,
      ...(this.#loop !== undefined && this.#socketInfo(ws).clock ? this.#clockReading(Date.now()) : {}),
      ...(this.#patchRate() > 0 ? { patchRate: this.#patchRate() } : {}),
      ...(resumed ? { c: resumed.last } : {}),
      ...(resumed && resumed.from > 0 ? { from: resumed.from } : {}),
      ...(resumed && resumed.refused.length > 0 ? { refused: resumed.refused } : {}),
      state: this.view(player),
      players: this.players,
    } satisfies ServerMessage);
    ws.send(welcome);
    this.#welcomed.add(ws);
    if (ticking || this.view !== Room.prototype.view) {
      // Remember exactly what this socket has, as a copy the room cannot touch. Outside the
      // simulation and without a custom view there is no need: it has the state as it is saved.
      this.#deltas.remember(ws, (JSON.parse(welcome) as { state: unknown }).state, this.#seq, this.#viewVersionOf(player.id));
    }
  }

  /** Closes a player's open connections because a newer one is taking over. */
  #replaceSockets(playerId: string): void {
    for (const old of this.ctx.getWebSockets(playerId)) {
      this.#owed.delete(old);
      try {
        // Marked, so that its close is not taken for the player dropping.
        this.#note(old, { replaced: true });
        old.close(CloseCode.Replaced, "replaced");
      } catch {
        // Already closed.
      }
    }
  }

  #receive(ws: WebSocket, message: string | ArrayBuffer): void {
    const playerId = this.#playerOf(ws);
    if (!playerId && this.#socketInfo(ws).spectator) {
      // Watching is all a spectator does. Answered by id, so that a client's promise settles.
      if (typeof message !== "string" || message.length > this.maxMessageLength) return;
      let frame: ClientFrame | undefined;
      try {
        frame = readFrame(JSON.parse(message));
      } catch {
        return;
      }
      if (frame) this.#send(ws, { t: "reject", id: frame.id, reason: "spectator" });
      return;
    }
    // A socket whose seat is gone is about to be closed; ignore what it still sends.
    if (!playerId || !this.#roster.includes(playerId)) return;
    // What the room notes on the socket of a client that named itself decides what its commands
    // count for: see `#handledFor`.
    const client = this.#socketInfo(ws).client;
    const note = client === undefined ? null : (ws.deserializeAttachment() as SocketNote | null);
    // A newer connection took over. If it is the same client's, it sends again whatever was not
    // handled when it was welcomed, and what still arrives here would be handled twice. If it is
    // another's, this one has been told to stop.
    if (note?.replaced) return;
    // The same, where the mark is missing: a connection that was closing already when the newer
    // one came is not among the room's sockets any more, and what it sent before it closed can
    // still arrive. The room keeps count for the client that connected last, so a socket of
    // another client is an older one. Its commands would be applied as they come, repeats too.
    if (client !== undefined && (this.#handled.get(playerId)?.client ?? client) !== client) return;

    // Every frame counts against the limit, including the ones refused below.
    const allowed = this.#limiter.spend(playerId, this.maxCommandsPerSecond);
    if (typeof message !== "string") {
      return this.#send(ws, { t: "error", reason: allowed ? "binary_not_supported" : "rate_limited" });
    }
    if (message.length > this.maxMessageLength) {
      return this.#send(ws, { t: "error", reason: allowed ? "message_too_large" : "rate_limited" });
    }

    let parsed: unknown;
    try {
      parsed = JSON.parse(message);
    } catch {
      return this.#send(ws, { t: "error", reason: allowed ? "invalid_json" : "rate_limited" });
    }
    const frame = readFrame(parsed);
    if (!frame) {
      return this.#send(ws, { t: "error", reason: allowed ? "invalid_message" : "rate_limited" });
    }
    // While the simulation runs, what a command changed is sent with the next tick.
    const ticking = this.#loop !== undefined;
    /** An ack means "you have seen the result": at once, or with the tick that sends the result. */
    const ack = () => {
      if (!ticking || frame.t !== "cmd") return this.#send(ws, { t: "ack", id: frame.id, seq: this.#seq });
      const owed = this.#owed.get(ws);
      if (owed) owed.push(frame.id);
      else this.#owed.set(ws, [frame.id]);
    };

    const handled = this.#handledFor(ws, playerId, note);
    if (handled && frame.id <= handled.last) {
      // Sent before, on a connection that was lost before its answer arrived, and handled
      // then: answered as it was, and not applied again.
      const refusal = handled.refused.find(([id]) => id === frame.id);
      return refusal ? this.#send(ws, { t: "reject", id: frame.id, reason: refusal[1] }) : ack();
    }
    // From here on the command is handled, whatever becomes of it. If it changes the state, the
    // save that holds the change says so too: they are written together.
    if (handled) {
      // Not the one after the last: of those between, the room cannot say what became. The client
      // gave them up, or they were handled without a write before the room slept: a refusal, or a
      // command that changed nothing. Taking them for applied, as the count alone would have it,
      // could tell a client that a command it was refused went through.
      if (frame.id > handled.last + 1) handled.from = frame.id - 1;
      handled.last = frame.id;
      handled.json = undefined;
    }
    const refuse = (reason: string) => {
      if (handled) {
        handled.refused.push([frame.id, reason.slice(0, REASON_KEPT)]);
        // A refusal the room forgets is one it can no longer tell from a command it applied.
        if (handled.refused.length > REFUSALS_KEPT) handled.from = Math.max(handled.from, handled.refused.shift()![0]);
        handled.json = undefined;
      }
      this.#send(ws, { t: "reject", id: frame.id, reason });
    };
    if (!allowed) {
      // Answered by id, so the client's pending command settles instead of hanging.
      return refuse("rate_limited");
    }

    const player: Player = { id: playerId, connected: true };
    let outcome: Outcome;
    if (frame.t === "leave") {
      outcome = this.#apply(() => {
        this.onLeave(player);
        this.removePlayer(playerId, "left");
      });
      // They are going: what they were still waiting to hear is said now.
      if (outcome.ok) this.#answer(ws);
    } else {
      let command: Command;
      try {
        command = this.parseCommand(frame.data);
      } catch (err) {
        return refuse(err instanceof Rejection ? err.reason : "invalid_command");
      }
      // If this changes what the player sees, the frame that says so says whose command it shows.
      this.#answering = { ws, id: frame.id };
      try {
        outcome = this.#apply(() => this.onCommand(player, command));
      } finally {
        this.#answering = undefined;
      }
    }

    if (!outcome.ok) return refuse(outcome.reason);
    // The state frame, if any, has already gone out.
    ack();
  }

  /**
   * What the room remembers of the commands of the client on `ws`, to tell
   * a command that is sent again from a new one. Undefined for a client
   * that did not name itself, and for one the room has no record of: its
   * commands are applied as they come.
   */
  #handledFor(ws: WebSocket, playerId: string, note: SocketNote | null): Handled | undefined {
    const client = this.#socketInfo(ws).client;
    if (client === undefined) return undefined;
    const handled = this.#handled.get(playerId);
    if (handled?.client !== client) return undefined;
    if (note?.untracked) {
      // The room came back from an older save under this connection. Commands the save does not
      // hold may be followed here by later ones, so their numbers no longer say which the room
      // has. From the first that arrives, the record is not to be trusted: it goes, and this
      // client is told nothing when it next connects.
      this.#handled.delete(playerId);
      return undefined;
    }
    return handled;
  }

  /** Adds to what is noted on a socket itself: see `SocketNote`. */
  #note(ws: WebSocket, note: SocketNote): void {
    ws.serializeAttachment({ ...(ws.deserializeAttachment() as SocketNote | null), ...note });
  }

  /**
   * Writes which commands were handled, now. Outside the simulation the
   * state in storage is the state as it is, and the one column is all that
   * differs. In it, the state goes along, so that the two stay of one moment.
   */
  #saveHandled(): void {
    if (this.#loop === undefined && !this.#unsaved && this.#store.writeHandled(this.#handledJson())) return;
    this.#writeRoom();
  }

  /** Acks the commands `ws` is still owed an answer to, or everyone's. */
  #answer(ws?: WebSocket): void {
    if (this.#owed.size === 0) return;
    const owed = ws ? new Map([[ws, this.#owed.get(ws) ?? []]]) : this.#owed;
    if (ws) this.#owed.delete(ws);
    else this.#owed = new Map();
    for (const [to, ids] of owed) {
      for (const id of ids) this.#send(to, { t: "ack", id, seq: this.#seq, tick: this.#tick });
    }
  }

  #dropped(ws: WebSocket, silent = false): void {
    const playerId = this.#playerOf(ws);
    // Players who left or were removed are not "disconnected": their seat is gone.
    if (!playerId || !this.#roster.includes(playerId)) return;
    // A newer connection for the same player took over: nothing to announce, now or
    // when this close arrives after the newer connection has itself gone.
    const mark = ws.deserializeAttachment() as SocketNote | null;
    // Or the room closed it, and the player's going was dealt with then.
    if (mark?.replaced || (mark?.silent && !silent)) return;
    if (this.#isConnected(playerId, ws)) return;

    const packets = packetHandlers.get(this);
    // On its own: a game whose hook fails has still lost the player.
    if (packets) this.#apply(() => packets.dropped(playerId));
    this.#apply(() => this.onDisconnect({ id: playerId, connected: false }));
    this.#apply(() => this.#startSeatTimeout(playerId));
    this.#broadcastPresence(ws);
  }

  #startSeatTimeout(playerId: string): void {
    if (Number.isFinite(this.seatTimeoutMs) && this.#roster.includes(playerId)) {
      this.#timers.set(AWAY_TIMER + playerId, Date.now() + Math.max(0, this.seatTimeoutMs));
    }
  }

  /** A player stayed away for `seatTimeoutMs`: let the game tidy up, then take the seat back. */
  #giveUpSeat(playerId: string): void {
    if (!this.#roster.includes(playerId) || this.#isConnected(playerId)) return;
    this.#apply(() => {
      this.onLeave({ id: playerId, connected: false });
      this.removePlayer(playerId, "away");
    });
  }

  /**
   * The end of every event and every tick: close the sockets of removed
   * players, move the alarm, and start or stop the simulation.
   */
  async #finish(afterEvent = true): Promise<void> {
    // Before anyone removed is disconnected, so they hear why.
    if (this.#mail.length > 0) this.#deliverMail();
    if (this.#removed.length > 0 || this.#presenceStale) {
      this.#presenceStale = false;
      for (const { id, reason } of this.#removed.splice(0)) {
        // A seat taken again starts over.
        if (!this.#roster.includes(id)) this.#handled.delete(id);
        for (const ws of this.ctx.getWebSockets(id)) {
          try {
            ws.close(CloseCode.Removed, reason.slice(0, MAX_CLOSE_REASON));
          } catch {
            // Already closed.
          }
        }
      }
      this.#broadcastPresence();
    }

    this.#stayAwake();
    if (this.#alarmStale) {
      this.#alarmStale = false;
      const next = this.#nextTimer();
      if (next === undefined) await this.ctx.storage.deleteAlarm();
      else await this.ctx.storage.setAlarm(next);
    }

    if (this.#outgoing.pending) await this.#outgoing.send((to, data) => this.relay(to, data));
    if (this.#outboxPending && !this.#flushing) {
      // One at a time: an event that arrives while a delivery is under way must not repeat it.
      // What that event adds to the outbox is picked up by the delivery already running.
      this.#flushing = true;
      try {
        await this.#flushOutbox();
      } finally {
        this.#flushing = false;
      }
    }

    if (afterEvent) this.#stalled = false;
    this.#syncLoop();

    for (const task of this.#deferred.splice(0)) {
      const running = Promise.resolve()
        .then(task)
        .catch((err) => console.error("[tickflare] deferred task failed:", err))
        .finally(() => this.#working.delete(running));
      this.#working.add(running);
      this.ctx.waitUntil(running);
    }
  }

  /**
   * Delivers what is waiting in storage. A finished match: replay to R2, then
   * the message to the queue. A handover: the player to the other room, then
   * their connection is closed so the client follows.
   */
  async #flushOutbox(): Promise<void> {
    let failed = false;
    let last = 0;
    // Read one entry at a time: hooks that commit while a delivery is awaited add to the outbox.
    for (let next = this.#store.nextInOutbox(last); next; next = this.#store.nextInOutbox(last)) {
      last = next.id;
      try {
        await this.#deliver(next.entry);
        this.#store.removeFromOutbox(next.id);
      } catch (err) {
        // Left in storage; the next event tries again. The entries after it still go out.
        failed = true;
        console.error("[tickflare] could not deliver a finished match or a handover:", err);
      }
    }
    // Nothing has been awaited since the last read came back empty, so this cannot hide an entry.
    this.#outboxPending = failed;
  }

  async #deliver(entry: OutboxEntry): Promise<void> {
    if (entry.move) {
      const { player, to, carry } = entry.move;
      await this.handOver(to, player, carry);
      let told = false;
      for (const ws of this.ctx.getWebSockets(player)) {
        if (ws.readyState === SOCKET_OPEN) told = true;
        try {
          ws.close(CloseCode.Moved, to);
        } catch {
          // Already closed.
        }
      }
      // If they were away, they are told when they next connect here.
      this.#store.deliverForward(player, to, told ? Date.now() + FORWARD_GRACE_MS : null);
      return;
    }
    const { message, replay } = entry;
    if (replay !== undefined && message.replayKey && this.matchBucket) {
      await this.matchBucket.put(message.replayKey, replay, {
        httpMetadata: { contentType: "application/json" },
      });
    }
    await this.matchQueue?.send(message);
  }

  /** Whether the simulation should be running now. `connected` is whether anybody is. */
  #wantsTicks(connected: boolean, evenIfStalled = false): boolean {
    if (this.tickRate <= 0 || (this.#stalled && !evenIfStalled)) return false;
    try {
      return this.shouldTick() === true && (connected || this.ticksWhileEmpty() === true);
    } catch (err) {
      console.error("[tickflare] shouldTick() or ticksWhileEmpty() failed:", err);
      return false;
    }
  }

  /**
   * A room whose simulation should be running keeps an alarm `AWAKE_MS`
   * ahead of itself, with players connected or without: see `AWAKE_MS`. A
   * simulation that keeps failing is woken too, since every alarm is an event
   * and lets it try again.
   */
  #stayAwake(): void {
    const wanted = this.#wantsTicks(this.#anySeated(), true);
    const now = Date.now();
    if (wanted) {
      // Set again once it has fired. A clock that reads a little early still counts it as fired.
      if (this.#awakeAt !== undefined && this.#awakeAt > now + 1_000) return;
      this.#awakeAt = now + AWAKE_MS;
    } else {
      if (this.#awakeAt === undefined) return;
      this.#awakeAt = undefined;
    }
    this.#alarmStale = true;
  }

  /** Starts the simulation if it should be running and stops it if it should not. */
  #syncLoop(): void {
    const wanted = this.#wantsTicks(this.#anySeated());
    if (wanted && this.#loop === undefined) {
      // A clock of its own for every run: the time the simulation spent stopped is not owed back.
      const now = Date.now();
      this.#clockTick = this.#tick;
      this.#clockAt = now;
      this.#epoch += 1;
      this.#schedule(now);
      this.#tellClock(now);
    } else if (!wanted && this.#loop !== undefined) {
      clearTimeout(this.#loop);
      this.#loop = undefined;
      // Send what changed since the last patch, or it would never go out.
      this.#broadcastTick();
      if (this.#heldMail.length > 0) {
        this.#mail.unshift(...this.#heldMail.splice(0));
        this.#deliverMail();
      }
      if (this.#unsaved) this.#writeRoom();
      // From here on the players are shown every change as it is made: no tick stands for what
      // they see, so there is none to look back at.
      this.#history.clear();
      this.#tellClock(Date.now());
    }
  }

  /** When tick `tick` is due by the simulation's clock, in epoch milliseconds. */
  #dueAt(tick: number): number {
    return this.#clockAt + ((tick - this.#clockTick) * 1000) / this.tickRate;
  }

  /** Sets the timer for the moment the next tick is due. */
  #schedule(now: number): void {
    const wait = Math.max(0, Math.ceil(this.#dueAt(this.#tick + 1) - now));
    this.#loop = setTimeout(() => this.#wake(), wait);
  }

  /**
   * The simulation's timer fired: run every tick that has come due since the
   * last wake-up, up to `maxCatchUpTicks`, then send one patch for them all.
   */
  #wake(): void {
    const now = Date.now();
    const elapsed = ((now - this.#clockAt) * this.tickRate) / 1000;
    // A hair of slack, so that floating point does not put a tick that is due a moment later.
    const due = this.#clockTick + Math.floor(elapsed + 1e-6);
    const cap = Math.max(1, Math.floor(this.maxCatchUpTicks) || 1);
    let moved = false;
    if (due - this.#tick > cap) {
      // Too far behind to catch up: let the rest go, and move the clock on by as many ticks.
      this.#clockTick -= due - this.#tick - cap;
      this.#epoch += 1;
      moved = true;
    }
    const until = Math.min(due, this.#tick + cap);
    const eachTick = patchesEachTick.has(this);
    const before = this.#tick;
    let ran = 0;
    let halted = false;
    while (this.#tick < until) {
      // What the last tick did may have stopped the simulation: checked after every tick, as ever.
      if (ran > 0 && !this.#wantsTicks(this.#anySeated())) {
        halted = true;
        break;
      }
      if (ran > 0 && eachTick) this.#broadcastTick();
      this.#runTick();
      ran += 1;
    }
    if (halted) {
      // `#finish` stops the simulation in a moment. Until it does, no tick is due at once.
      this.#loop = setTimeout(() => this.#wake(), 1000 / this.tickRate);
    } else {
      this.#schedule(now);
    }
    if (ran === 0) return; // Woke a little early: nothing is due yet.

    if (this.silentAfterMs > 0 && now >= this.#sweepAt) {
      this.#sweepAt = now + Math.min(5_000, this.silentAfterMs / 2);
      this.#closeSilent(now);
    }
    // Counted in ticks, as ever: catching up does not change when saves happen.
    this.#ticksSinceSave += ran;
    if (this.#ticksSinceSave * 1000 >= this.saveIntervalMs * this.tickRate) {
      this.#ticksSinceSave = 0;
      if (this.#unsaved) this.#writeRoom();
    }
    if (this.#patchDue(before) || this.#removed.length > 0) {
      // Before what these ticks sent, which `#finish` delivers: messages follow the patch.
      if (this.#heldMail.length > 0) this.#mail.unshift(...this.#heldMail.splice(0));
      this.#broadcastTick();
    } else if (this.#mail.length > 0) {
      // No patch for these ticks yet. What they sent waits for it, so that a message never
      // arrives before the state it is about. A player who is being removed has to hear why
      // before the connection closes, which is why such a tick sends.
      this.#heldMail.push(...this.#mail.splice(0));
    }
    if (moved || now - this.#clockToldAt >= CLOCK_EVERY_MS) this.#tellClock(now);
    this.#finish(false).catch((err) => console.error("[tickflare] tick cleanup failed:", err));
  }

  /** `patchRate` where it holds anything back, and 0 where the room sends after every tick. */
  #patchRate(): number {
    const rate = this.patchRate;
    return rate > 0 && rate < this.tickRate && !patchesEachTick.has(this) ? rate : 0;
  }

  /**
   * Whether a patch is due now that the ticks after `before` have run. With
   * a `patchRate`, patches fall due that many times a second by the count of
   * ticks, so a room that catches up sends no more often than one that
   * keeps time.
   */
  #patchDue(before: number): boolean {
    const rate = this.#patchRate();
    if (rate === 0) return true;
    return Math.floor((this.#tick * rate) / this.tickRate) > Math.floor((before * rate) / this.tickRate);
  }

  #runTick(): void {
    this.#tick += 1;
    const ticked = this.#apply(() => this.onTick(1 / this.tickRate), false, true);
    if (ticked.ok) {
      this.#failedTicks = 0;
    } else if (++this.#failedTicks >= MAX_FAILED_TICKS) {
      console.error("[tickflare] onTick keeps failing; the simulation is paused until the next event");
      this.#failedTicks = 0;
      this.#stalled = true;
    }
    this.#remember();
  }

  /** Keeps the state the tick that just ran left, and lets go of those older than `historyTicks`. */
  #remember(): void {
    const keep = Math.floor(this.historyTicks) || 0;
    if (keep <= 0) {
      if (this.#history.size > 0) this.#history.clear();
      return;
    }
    // `onEmpty` may have run after the tick, and what it wrote is not in the JSON yet.
    this.#freshen();
    const json = this.#committed.state;
    const last = this.#history.get(this.#tick - 1);
    // A tick that changed nothing keeps the string the one before it keeps, not one more like it.
    this.#history.set(this.#tick, last === json ? last : json);
    for (const tick of this.#history.keys()) {
      if (tick > this.#tick - keep) break;
      this.#history.delete(tick);
    }
  }

  /** Where the clock is at `now`, for a client of version 4: see `ClockFrame`. */
  #clockReading(now: number): { ms: number; epoch: number } {
    return { ms: Math.max(0, Math.round(now - this.#dueAt(this.#tick))), epoch: this.#epoch };
  }

  /** Tells every client of version 4 where the clock is, or that it stopped. */
  #tellClock(now: number): void {
    this.#clockToldAt = now;
    let frame: string | undefined;
    for (const ws of this.ctx.getWebSockets()) {
      if (ws.readyState !== SOCKET_OPEN || !this.#socketInfo(ws).clock) continue;
      frame ??= JSON.stringify({
        t: "clock",
        tick: this.#tick,
        ...(this.#loop !== undefined ? this.#clockReading(now) : {}),
      } satisfies ServerMessage);
      try {
        ws.send(frame);
      } catch {
        // Socket is closing.
      }
    }
  }

  /**
   * Closes the connections that have sent nothing for `silentAfterMs`. What
   * counts as sending: a frame, or a keepalive, which Cloudflare answers
   * without waking the room but remembers the time of.
   */
  #closeSilent(now: number): void {
    for (const ws of this.ctx.getWebSockets()) {
      if (ws.readyState !== SOCKET_OPEN) continue;
      const heard = Math.max(
        this.#since,
        this.#heard.get(ws) ?? 0,
        this.ctx.getWebSocketAutoResponseTimestamp(ws)?.getTime() ?? 0,
      );
      if (now - heard <= this.silentAfterMs) continue;
      this.#shut(ws, CloseCode.Silent, "silent");
    }
  }

  /** Reads the room from storage the first time an event arrives after a (re)start. */
  #load(): void {
    if (this.#loaded) {
      if (this.#suspect || this.#reading > 0) this.#undoDrift();
      return;
    }
    this.#store = new RoomStorage(this.ctx.storage);
    this.#store.purgeForwards(Date.now());
    const room = this.#store.room();

    let state: string;
    if (room) {
      state = room.state;
    } else {
      state = JSON.stringify(this.initialState());
      if (state === undefined) {
        throw new TypeError("initialState() must return a JSON-serializable value");
      }
    }
    const meta = this.#store.meta();
    // Rooms saved before the counter moved into the room's own row still have it here.
    this.#tick = Math.max(room?.tick ?? 0, Number(meta.get("tick") ?? 0));
    this.#roomId = meta.get("room") ?? null;
    this.#invited = meta.has("invited") ? (JSON.parse(meta.get("invited")!) as string[]) : null;
    this.#teams = meta.has("teams") ? (JSON.parse(meta.get("teams")!) as string[][]) : null;
    this.#outboxPending = this.#store.hasOutbox();
    this.#seq = room?.seq ?? 0;
    this.#handled = readHandled(room?.handled);
    let timers = this.#store.timers();
    if (timers.some(([name]) => name === AWAKE_TIMER)) {
      // The deadline lives in memory now. Left with the timers, it would fire for ever.
      timers = timers.filter(([name]) => name !== AWAKE_TIMER);
      this.#store.replaceTimers(timers);
    }
    this.#committed = {
      state,
      roster: room?.roster ?? "[]",
      timers: JSON.stringify(timers),
    };
    // Start from the JSON round-trip, so new and resumed rooms behave the same.
    this.#restore();
    this.#loaded = true;

    // A room that comes back with its simulation due and players connected was taken out of
    // memory while it ran. It resumes from its last save, which is older than what the players
    // hold, and whatever they were waiting to hear is gone with the old instance. So each of them
    // starts again from the whole view, as after a reconnect, without having to reconnect.
    if (this.tickRate > 0) {
      const sockets = this.#seatedSockets();
      if (sockets.length > 0 && this.#wantsTicks(true)) {
        for (const { ws, id } of sockets) {
          try {
            // Commands this client sent since the save are gone with the old instance, and later
            // ones may still be on their way here: see `#handledFor`.
            if (this.#socketInfo(ws).client !== undefined) this.#note(ws, { untracked: true });
            this.#welcome(ws, { id, connected: true }, true);
          } catch (err) {
            console.error(`[tickflare] could not send the state to ${id}:`, err);
          }
        }
      }
    }

    // Spectators whose connections outlasted the instance: what was on its way to them went with
    // it, so their view starts over. A room that no longer takes any lets them go.
    const watching = this.#watching();
    if (watching.length > 0 && this.maxSpectators > 0) {
      this.#show(true);
    } else {
      for (const ws of watching) {
        try {
          ws.close(CloseCode.JoinRejected, "no_spectators");
        } catch {
          // Already closed.
        }
      }
    }

    const packets = packetHandlers.get(this);
    if (packets) {
      const missing = packets.missing(this.#connectedIds());
      if (missing.length > 0) this.#apply(() => missing.forEach((id) => packets.dropped(id)));
      for (const { ws, id } of this.#seatedSockets()) {
        if (!(ws.deserializeAttachment() as SocketNote | null)?.replaced) packets.linked(ws, id);
      }
    }

    // Seats left by players who dropped while no timeout was running for them (the option was
    // added or shortened since, or the room was torn down mid-event) get one now.
    const connected = this.#connectedIds();
    const adrift = this.#roster.filter((id) => !this.#timers.has(AWAY_TIMER + id) && !connected.has(id));
    if (adrift.length > 0 && Number.isFinite(this.seatTimeoutMs)) {
      this.#apply(() => adrift.forEach((id) => this.#startSeatTimeout(id)));
    }
  }

  /** Puts state, seats and timers back to what was last committed. */
  #restore(): void {
    this.#state = JSON.parse(this.#committed.state) as State;
    this.#stale = false;
    this.#restoreSeats();
  }

  /** Puts seats and timers back to what was last committed. */
  #restoreSeats(): void {
    this.#roster = JSON.parse(this.#committed.roster) as string[];
    this.#timers = new Map(JSON.parse(this.#committed.timers) as [string, number][]);
  }

  /** Brings `#committed.state` up to date with the state. Throws if the state is not JSON. */
  #snapshot(): void {
    const state = JSON.stringify(this.#state);
    if (state === undefined) throw new TypeError("Room state must be JSON-serializable");
    this.#committed = { ...this.#committed, state };
    this.#stale = false;
  }

  /**
   * `#snapshot`, for where there is no hook to blame. A state that cannot be
   * turned into JSON got that way through a reference kept from outside a
   * hook, since what hooks write is checked as it is written. There is no
   * knowing which change it was, so the state goes back to the last JSON
   * there is.
   */
  #freshen(): void {
    if (!this.#stale) return;
    try {
      this.#snapshot();
    } catch (err) {
      console.error("[tickflare] the state can no longer be saved; going back to the last state that could:", err);
      this.#restore();
    }
  }

  /**
   * Puts the state back if something changed it outside a hook: `onHttp`, or
   * a hook that returned a promise and carried on after it was refused. Such
   * a change was never checked, saved or sent, and must not ride along with
   * the next commit. Comparing costs a pass over the state, so this is only
   * called where one of the two can have happened.
   */
  #undoDrift(): void {
    let live: string | undefined;
    try {
      live = JSON.stringify(this.#state);
    } catch {
      // Not even serializable: certainly not what was committed.
    }
    if (live === this.#committed.state) return;
    console.error(
      "[tickflare] the state was changed outside a hook (in onHttp, or by a hook that returned a promise); the change was discarded",
    );
    this.#restore();
  }

  /** Writes the state as it is now. */
  #writeRoom(): void {
    this.#freshen();
    this.#store.atomically(() => this.#persist(this.#seq, this.#committed));
    this.#unsaved = false;
  }

  #persist(seq: number, committed: Committed): void {
    this.#store.writeRoom({
      seq,
      state: committed.state,
      roster: committed.roster,
      tick: this.#tick,
      handled: this.#handledJson(),
    });
  }

  /**
   * Which commands were handled, for the room's row: by player, the client's
   * name, its latest `id` and, if any, the refusals. "" when no client named
   * itself, as in every room whose clients are older than version 5.
   */
  #handledJson(): string {
    if (this.#handled.size === 0) return "";
    const seated = new Set(this.#roster);
    const records: string[] = [];
    let length = 1;
    for (const [id, handled] of this.#handled) {
      if (!seated.has(id)) {
        // A seat that was given up: a seat taken again starts over.
        this.#handled.delete(id);
        continue;
      }
      const { client, last, from, refused } = handled;
      handled.json ??= `${JSON.stringify(id)}:${JSON.stringify(from > 0 ? [client, last, refused, from] : refused.length > 0 ? [client, last, refused] : [client, last])}`;
      records.push(handled.json);
      length += handled.json.length + 1;
    }
    // See `HANDLED_CHARS`. The oldest are first.
    let skip = 0;
    while (length > HANDLED_CHARS) length -= records[skip++]!.length + 1;
    return skip >= records.length ? "" : `{${(skip > 0 ? records.slice(skip) : records).join(",")}}`;
  }

  /** Remembers the id this room is reached under, the first time it hears it. */
  #learnRoomId(roomId: string): void {
    if (this.#roomId === roomId) return;
    this.#roomId = roomId;
    this.#store.rememberRoomId(roomId);
  }

  /**
   * Runs a hook, then commits what it changed. If the hook fails, everything
   * it touched is put back and the reason is returned. That includes what it
   * wrote to the room's database: hook and commit run in one transaction.
   *
   * Outside the simulation a commit is saved and broadcast at once. While the
   * room is ticking, state changes are only kept in memory here: the next tick
   * sends them and the save interval writes them. The exception is a commit
   * that also changes something which is always saved at once (seats, timers,
   * the outbox) or that asks for it (`durable`, `saveNow()`): the state is
   * written with it, so storage never holds one without the other.
   *
   * What the hook did to the state is known in one of two ways. A tracked
   * hook writes through proxies that note each write: the kernel knows at
   * once whether anything changed and how to undo it, and turns the state
   * into JSON only if this commit saves or sends it. Otherwise the whole
   * state is turned into JSON after the hook and compared with the JSON from
   * before, which is also what it is put back from. That is how `onTick`
   * runs (`plainly`), since a simulation reads far more than a proxy should
   * be asked to pass on, and how every hook runs with `trackChanges` off or
   * while something may be changing the state behind the kernel's back.
   */
  #apply(hook: () => void, durable = false, plainly = false): Outcome {
    if (this.#suspect || this.#reading > 0) this.#undoDrift();
    const removedBefore = this.#removed.length;
    const mailBefore = this.#mail.length;
    const deferredBefore = this.#deferred.length;
    this.#finished.length = 0;
    this.#moved.length = 0;
    this.#signals.length = 0;
    this.#saveAsked = false;
    const ticking = this.#loop !== undefined;
    const seated = this.#roster.length;
    const tracked = this.trackChanges && !plainly && !this.#suspect && this.#reading === 0;
    let committed = false;
    try {
      // Comparing needs a "before" that is up to date, and so does putting the state back from it.
      if (!tracked && this.#stale) this.#snapshot();
      const was = this.#committed;
      if (tracked) this.#tracker.begin();
      const { next, seq, stateChanged, saved, current } = this.#store.atomically(() => {
        const returned = hook() as unknown;
        if (isThenable(returned)) {
          returned.then(undefined, () => {});
          this.#suspect = true;
          throw new TypeError("Room hooks must be synchronous");
        }
        const roster = JSON.stringify(this.#roster);
        const timers = JSON.stringify([...this.#timers].sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0)));
        // Serialized before anything is written, so a value that cannot be is caught here.
        const owed = [
          ...this.#finished.map((finished) => JSON.stringify(finished satisfies OutboxEntry)),
          ...this.#moved.map((move) => JSON.stringify({ move } satisfies OutboxEntry)),
        ];
        const rosterChanged = roster !== was.roster;
        const timersChanged = timers !== was.timers;
        // What must never be in storage without the state it belongs to.
        const anchored = rosterChanged || timersChanged || owed.length > 0 || durable || this.#saveAsked;
        // Whether a state that is newer than storage is written by this commit.
        const writes = !ticking || anchored;

        // A tracked hook that wrote nothing changed nothing. One that did, while nothing needs
        // the state as JSON, is taken at its word, and `#committed.state` falls behind.
        const touched = !tracked || this.#tracker.changed;
        let state = was.state;
        let stateChanged = false;
        let current = !this.#stale;
        if (!tracked || ((touched || this.#stale) && writes)) {
          const json = JSON.stringify(this.#state);
          if (json === undefined) throw new TypeError("Room state must be JSON-serializable");
          stateChanged = touched && json !== was.state;
          state = json;
          current = true;
        } else if (touched) {
          stateChanged = true;
          current = false;
        }
        const next: Committed = { state, roster, timers };
        const seq = stateChanged ? this.#seq + 1 : this.#seq;
        const saved = rosterChanged || ((stateChanged || this.#unsaved) && writes);

        if (saved) this.#persist(seq, next);
        if (timersChanged) this.#store.replaceTimers(this.#timers);
        for (const body of owed) this.#store.addToOutbox(body);
        for (const move of this.#moved) this.#store.putForward(move.player, move.to);
        return { next, seq, stateChanged, saved, current };
      });
      this.#tracker.end();

      if (saved) this.#unsaved = false;
      else if (stateChanged) this.#unsaved = true;
      if (next.timers !== was.timers) this.#alarmStale = true;
      if (this.#finished.length > 0 || this.#moved.length > 0) this.#outboxPending = true;
      if (this.#moved.length > 0) this.#presenceStale = true;
      this.#finished.length = 0;
      this.#moved.length = 0;
      this.#outgoing.add(this.#signals.splice(0));

      this.#seq = seq;
      this.#committed = next;
      this.#stale = !current;
      committed = true;
      // Where packets are passed on, who is connected has to be known before the first packet of
      // theirs arrives, which does not wait for a tick.
      if (stateChanged && (!ticking || packetHandlers.has(this))) this.#broadcastState(was.state);
      // No await between the two commits, so storage holds both or neither.
      if (seated > 0 && this.#roster.length === 0) this.#apply(() => this.onEmpty());
      return { ok: true };
    } catch (err) {
      if (committed) {
        // The hook's changes stand. What failed came after them: telling the players.
        console.error("[tickflare] could not send the state:", err);
        return { ok: true };
      }
      if (this.#tracker.active) {
        this.#tracker.undo();
        this.#restoreSeats();
      } else {
        this.#restore();
      }
      this.#removed.length = removedBefore;
      this.#mail.length = mailBefore;
      this.#deferred.length = deferredBefore;
      this.#finished.length = 0;
      this.#moved.length = 0;
      this.#signals.length = 0;
      // From here on every hook compares against `#committed.state`, so it has to be current.
      if (this.#suspect) this.#freshen();
      if (err instanceof Rejection) return { ok: false, reason: err.reason };
      console.error("[tickflare] room hook failed:", err);
      if (tracked && (err as { name?: unknown } | null)?.name === "DataCloneError") {
        console.error(
          "[tickflare] inside a hook, `this.state` and what is read from it are proxies, which cannot be cloned. Use `plain(value)` from tickflare to get the object itself.",
        );
      }
      return { ok: false, reason: "internal_error" };
    } finally {
      this.#connecting = null;
    }
  }

  /**
   * Sends everyone what this change did to their view. Used outside the
   * simulation, where every change is sent as it is made.
   *
   * `before` is the state as JSON as it was before the change. Without a
   * custom view that is what every seated socket holds, since each was sent
   * every change so far, so a socket nothing is known about (the room has
   * slept since, or the socket has just joined) can still be sent a patch.
   * With a custom view only what was actually sent to a socket will do, and
   * one that nothing is known about gets its whole view.
   */
  #broadcastState(before: string): void {
    this.#show();
    const sockets = this.#seatedSockets();
    if (sockets.length === 0) return;
    const custom = this.view !== Room.prototype.view;
    // Not for a room that is about to simulate again: one that was taken out of memory in the
    // middle of a simulation saved its state some ticks before its players last heard from it.
    if (!custom && !this.#deltas.knows(sockets) && !this.#wantsTicks(true)) {
      this.#deltas.seed(sockets, this.#seq - 1, () => JSON.parse(before) as unknown);
    }
    const answering = this.#answering;
    this.#deltas.send(
      sockets,
      this.#seq,
      this.#tick,
      this.#state,
      custom ? (id) => this.view({ id, connected: true }) : undefined,
      true,
      answering && new Map([[answering.ws, answering.id]]),
      this.#viewVersions(),
    );
  }

  /**
   * The version of a player's view, for a room with a custom view and
   * `viewVersion()`. Undefined if either is missing or it could not be had:
   * the view is built.
   */
  #viewVersionOf(id: string): unknown {
    if (this.view === Room.prototype.view || this.viewVersion === Room.prototype.viewVersion) return undefined;
    try {
      return this.viewVersion({ id, connected: true });
    } catch (err) {
      console.error(`[tickflare] viewVersion() failed for ${id}:`, err);
      return undefined;
    }
  }

  /** What `DeltaSender.send` asks for the version of each view, if this room gives views versions. */
  #viewVersions(): ((id: string) => unknown) | undefined {
    if (this.view === Room.prototype.view || this.viewVersion === Room.prototype.viewVersion) return undefined;
    return (id) => this.viewVersion({ id, connected: true });
  }

  /** Sends everyone what changed in their view since the last tick. */
  #broadcastTick(): void {
    const custom = this.view !== Room.prototype.view;
    // Commands handled since the last tick: this is the state that shows them.
    let shows: Map<WebSocket, number> | undefined;
    if (this.#owed.size > 0) {
      shows = new Map();
      for (const [ws, ids] of this.#owed) shows.set(ws, ids[ids.length - 1]!);
    }
    this.#deltas.send(
      this.#seatedSockets(),
      this.#seq,
      this.#tick,
      this.#state,
      custom ? (id) => this.view({ id, connected: true }) : undefined,
      false,
      shows,
      this.#viewVersions(),
    );
    this.#answer();
    this.#show();
  }

  /** The version of the protocol spoken on this socket: the one its client asked for, or the newest this room knows. */
  #versionOf(ws: WebSocket): number {
    const info = this.#socketInfo(ws);
    return info.resumes ? 5 : info.clock ? 4 : info.presence ? 3 : info.arrays ? 2 : 1;
  }

  /**
   * Tells everyone who is here. Clients of version 3 are told what changed
   * since the last time, the others the whole list: with it, a join in a
   * room of a thousand is a thousand frames of a thousand players each.
   */
  #broadcastPresence(except?: WebSocket): void {
    const sockets = this.#seatedSockets();
    const now = Date.now();
    const wait = this.#toldAt + PRESENCE_GAP_MS - now;
    if (wait > 0 && sockets.length > PRESENCE_CROWD) {
      // Told a moment ago. This goes out with whatever else changes until the moment is up.
      this.#tellLater ??= setTimeout(() => {
        this.#tellLater = undefined;
        try {
          this.#broadcastPresence();
        } catch (err) {
          console.error("[tickflare] could not tell the players who is here:", err);
        }
      }, wait);
      return;
    }
    if (this.#tellLater !== undefined) {
      clearTimeout(this.#tellLater);
      this.#tellLater = undefined;
    }
    this.#toldAt = now;
    // Whoever connected since the last telling has the list of that moment, which a change
    // counted from the last telling would not bring up to date: they get the whole list. The
    // one whose joining this tells of has it as it is now.
    const fresh = this.#welcomed;
    this.#welcomed = new Set();

    const players = this.players;
    const change = this.#presenceChange(players);
    if (change && this.#line.running) this.#line.tell(players, Math.max(0, this.spectatorDelayMs));
    let whole: string | undefined;
    let brief: string | undefined;
    for (const { ws } of sockets) {
      if (ws === except) continue;
      let frame: string;
      if (change !== "whole" && !fresh.has(ws) && this.#socketInfo(ws).presence) {
        // Nothing they do not know already.
        if (!change) continue;
        frame = brief ??= JSON.stringify({ t: "presence", ...change } satisfies ServerMessage);
      } else {
        frame = whole ??= JSON.stringify({ t: "presence", players } satisfies ServerMessage);
      }
      try {
        ws.send(frame);
      } catch {
        // Socket is closing.
      }
    }
  }

  /**
   * How `players` differs from what was last told, and remembers it as told.
   * "whole" when that is not known, or when saying it takes as long as the
   * list; undefined when nothing changed.
   */
  #presenceChange(players: Player[]): { set?: Player[]; gone?: string[] } | "whole" | undefined {
    const told = this.#told;
    const now = new Map(players.map((player) => [player.id, player]));
    this.#told = now;
    if (!told) return "whole";
    const set = players.filter((player) => {
      const was = told.get(player.id);
      return !was || was.connected !== player.connected || was.name !== player.name;
    });
    const gone: string[] = [];
    for (const id of told.keys()) if (!now.has(id)) gone.push(id);
    if (set.length === 0 && gone.length === 0) return undefined;
    if (set.length + gone.length >= players.length) return "whole";
    return { ...(set.length > 0 ? { set } : {}), ...(gone.length > 0 ? { gone } : {}) };
  }

  #send(ws: WebSocket, message: ServerMessage): void {
    try {
      ws.send(JSON.stringify(message));
    } catch {
      // Socket is closing.
    }
  }

  #deliverMail(): void {
    const mail = this.#mail.splice(0);
    let everyone: { ws: WebSocket; id: string }[] | undefined;
    for (const { to, frame } of mail) {
      // What is said to everyone is said to those who watch as well, when their time comes.
      if (to === null && this.#line.running) this.#line.say(frame, Math.max(0, this.spectatorDelayMs));
      const sockets =
        to === null
          ? (everyone ??= this.#seatedSockets()).map(({ ws }) => ws)
          : this.#roster.includes(to) || this.#removed.some((seat) => seat.id === to)
            ? this.ctx.getWebSockets(to).filter((ws) => ws.readyState === SOCKET_OPEN)
            : [];
      for (const ws of sockets) {
        try {
          ws.send(frame);
        } catch {
          // Socket is closing.
        }
      }
    }
  }

  /**
   * Open sockets of players who still hold a seat.
   *
   * This runs several times a tick, so it costs what the sockets cost and no
   * more: seats are looked up in a set, not the list, and each socket's tags
   * are read once. With a thousand players, looking each one up in the list
   * and asking for its tags every time was most of what a tick cost.
   */
  #seatedSockets(): SeatedSocket[] {
    const sockets: SeatedSocket[] = [];
    const seated = new Set(this.#roster);
    for (const ws of this.ctx.getWebSockets()) {
      if (ws.readyState !== SOCKET_OPEN) continue;
      const info = this.#socketInfo(ws);
      if (info.id === undefined || !seated.has(info.id)) continue;
      sockets.push(info.marked ? { ws, id: info.id, binary: info.binary, arrays: info.arrays } : { ws, id: info.id });
    }
    return sockets;
  }

  /** Whether any seated player has an open socket: `#seatedSockets().length > 0`, without making the list. */
  #anySeated(): boolean {
    if (this.#roster.length === 0) return false;
    const seated = new Set(this.#roster);
    for (const ws of this.ctx.getWebSockets()) {
      if (ws.readyState !== SOCKET_OPEN) continue;
      const id = this.#socketInfo(ws).id;
      if (id !== undefined && seated.has(id)) return true;
    }
    return false;
  }

  /** What a socket's tags say. They never change, so they are read once a socket, while this instance lasts. */
  #socketInfo(ws: WebSocket): SocketInfo {
    let info = this.#infos.get(ws);
    if (!info) {
      const tags = this.ctx.getTags(ws);
      info = {
        id: tags.find((tag) => !isMark(tag)),
        marked: tags.length > 1,
        binary: tags.includes(BINARY_TAG),
        arrays: tags.includes(V2_TAG),
        presence: tags.includes(V3_TAG),
        clock: tags.includes(V4_TAG),
        resumes: tags.includes(V5_TAG),
        client: this.rememberCommands ? tags.find((tag) => tag.startsWith(CLIENT_TAG))?.slice(CLIENT_TAG.length) : undefined,
        spectator: tags.includes(SPECTATOR_TAG),
      };
      this.#infos.set(ws, info);
    }
    return info;
  }

  #infos = new WeakMap<WebSocket, SocketInfo>();

  /** The players with an open socket, found in one pass over the sockets. */
  #connectedIds(): Set<string> {
    const ids = new Set<string>();
    for (const ws of this.ctx.getWebSockets()) {
      if (ws.readyState !== SOCKET_OPEN) continue;
      const id = this.#socketInfo(ws).id;
      if (id !== undefined) ids.add(id);
    }
    return ids;
  }

  #playerOf(ws: WebSocket): string | undefined {
    return this.#socketInfo(ws).id;
  }

  #isConnected(playerId: string, except?: WebSocket): boolean {
    return this.ctx
      .getWebSockets(playerId)
      .some((ws) => ws !== except && ws.readyState === SOCKET_OPEN);
  }

  #nextTimer(): number | undefined {
    let next = this.#awakeAt;
    for (const firesAt of this.#timers.values()) {
      if (next === undefined || firesAt < next) next = firesAt;
    }
    return next;
  }
}

function messageFrame(message: unknown): string {
  const frame = JSON.stringify({ t: "msg", d: message ?? null });
  // `undefined` and functions vanish in JSON; a cycle or a BigInt throws on its own.
  if (frame === undefined) throw new TypeError("A message must be JSON-serializable");
  return frame;
}

/** Reads what `#handledJson` wrote. Anything it cannot read is taken for nothing handled. */
function readHandled(json: string | undefined): Map<string, Handled> {
  const handled = new Map<string, Handled>();
  if (!json) return handled;
  try {
    const stored = JSON.parse(json) as Record<string, [string, number, [number, string][]?, number?]>;
    for (const [id, [client, last, refused, from]] of Object.entries(stored)) {
      handled.set(id, { client, last, from: from ?? 0, refused: refused ?? [] });
    }
  } catch (err) {
    console.error("[tickflare] could not read which commands were handled; taking it for none:", err);
    handled.clear();
  }
  return handled;
}

function isThenable(value: unknown): value is PromiseLike<unknown> {
  return typeof (value as { then?: unknown } | null | undefined)?.then === "function";
}

/** The name the gateway forwarded, if any. */
function nameFrom(request: Request): string | undefined {
  const header = request.headers.get(NAME_HEADER);
  if (!header) return undefined;
  try {
    return decodeURIComponent(header);
  } catch {
    return undefined;
  }
}
