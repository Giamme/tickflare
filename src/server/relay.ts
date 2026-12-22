import type { Player } from "../protocol.js";
import {
  LAST_LINK,
  linkOf,
  RELAY_FRAME,
  RELAY_HEADER,
  RELAY_VERSION,
  TO_EVERYONE,
  TO_HOST,
  type RelayCommand,
  type RelayView,
} from "../relay.js";
import { RateLimiter } from "./limiter.js";
import { passPackets, reject, Rejection, Room, setHostTimer } from "./room.js";

/** What a relay room keeps. */
export interface RelayState {
  /** See `RelayView.host`. */
  host: string | null;
  /** See `RelayView.running`. */
  running: boolean;
  /** See `RelayView.hostUntil`. */
  hostUntil: number | null;
  /** See `RelayView.links`. */
  links: Record<string, number>;
  /** The number the latest connection was given. */
  lastLink: number;
}

/** Who packets come from and go to, worked out from the state once for every change to it. */
interface Routes {
  /** The `seq` of the state it was worked out from. */
  seq: number;
  /** The number of each connection that may send. */
  from: Map<WebSocket, number>;
  /** The connection behind each number. */
  to: Map<number, WebSocket>;
  /** The host's number, while they are connected. */
  host: number | undefined;
}

/**
 * A room that runs no game. One of its players does, the host, as in the
 * multiplayer of a game made without a server: the room passes binary
 * packets between the host and the others, without reading them, and keeps
 * track of who the host is. It is for a mod that brings an existing game
 * online, and for any game whose simulation cannot run on the server.
 *
 * It works as it is: `export class World extends RelayRoom {}`.
 *
 * Packets of one connection arrive complete and in the order they were sent,
 * for as long as both ends stay connected. When that cannot be kept, since a
 * connection dropped or a packet was over a limit, the connection gets a new
 * number: see `RelayView.links`. Whatever ran over it starts over.
 *
 * Seats, `maxPlayers`, `seatTimeoutMs`, `onJoin` and the other hooks work as
 * in any room. The room is awake while packets go through it, and sleeps
 * when they stop.
 */
export class RelayRoom<Env = Cloudflare.Env> extends Room<RelayState, RelayCommand, Env> {
  /** The longest packet the room passes on, in bytes. Cloudflare takes frames of up to 32 MiB. */
  protected maxPacketBytes = 4 * 1024 * 1024;

  /**
   * How many bytes a second one player may send, and also how many in a
   * single burst, though a packet of `maxPacketBytes` always fits in one. A
   * player who sends more has their connection closed with
   * `CloseCode.PacketRefused`: a packet left out would break whatever the
   * packets are part of. `Infinity` turns it off.
   */
  protected maxBytesPerSecond = 16 * 1024 * 1024;

  /**
   * How many frames a second one player may send, and also how many in a
   * single burst: each costs the room some work and you a message, however
   * short it is. Over the limit their connection is closed, as with
   * `maxBytesPerSecond`. A host whose game sends more than this in small
   * packets should set `batchMs` on its `RelayClient`, which puts many in a
   * frame. `Infinity` turns it off.
   */
  protected maxFramesPerSecond = 1_000;

  /**
   * How long the role of host waits for a host whose connection dropped, in
   * milliseconds. If they are back sooner they are the host still. A host
   * who leaves, or is removed, gives the role up at once.
   */
  protected hostGraceMs = 30_000;

  /**
   * What happens to the role when nobody has it. `"next"`: the player who
   * has been in the room longest, of those who are connected and may host,
   * gets it, and so does the first to come when nobody is there. `"wait"`:
   * nobody does until someone who may host asks, with
   * `RelayClient.claimHost`.
   */
  protected hostSuccession: "next" | "wait" = "next";

  /**
   * Whether players other than the host may send packets to each other.
   * Off: a packet for anyone but the host is then answered with the error
   * `not_host`, and goes nowhere.
   */
  protected playersMayTalk = false;

  /** The latest connection of each player. */
  #sockets = new Map<string, WebSocket>();
  #routes: Routes | undefined;
  readonly #bytes = new RateLimiter();
  readonly #frames = new RateLimiter();

  constructor(ctx: DurableObjectState, env: Env) {
    super(ctx, env);
    passPackets(this, {
      connecting: (player) => this.#connecting(player),
      dropped: (playerId) => this.#dropped(playerId),
      removed: (playerId) => this.#removed(playerId),
      hostTimeout: () => {
        // The host may have come back just as it fired, or another taken over.
        if (this.state.host !== null && linkOf(this.state.links, this.state.host) === undefined) this.#succeed();
      },
      linked: (ws, playerId) => {
        this.#sockets.set(playerId, ws);
        this.#routes = undefined;
      },
      missing: (connected) => Object.keys(this.state.links).filter((id) => !connected.has(id)),
      packet: (ws, playerId, frame) => this.#packet(ws, playerId, frame),
    });
  }

  /**
   * Whether `player` may be the host. Everyone may, by default. One that
   * throws is a no, and with `reject()` the reason is what `claimHost` and
   * `giveHost` fail with.
   */
  protected mayHost(_player: Player): boolean {
    return true;
  }

  /**
   * The role has passed from `before` to `host`, or to nobody. A hook that
   * throws changes nothing about it. `running` is false by now: the new host
   * says when the game is up.
   */
  protected onHostChange(_host: string | null, _before: string | null): void {}

  /** The player who is the host, or null. */
  protected get host(): string | null {
    return this.state.host;
  }

  protected initialState(): RelayState {
    return { host: null, running: false, hostUntil: null, links: {}, lastLink: 0 };
  }

  protected parseCommand(raw: unknown): RelayCommand {
    const command = raw as { k?: unknown; on?: unknown; to?: unknown } | null;
    if (command?.k === "running" && typeof command.on === "boolean") return { k: "running", on: command.on };
    if (command?.k === "host") return { k: "host" };
    if (command?.k === "give" && typeof command.to === "string") return { k: "give", to: command.to };
    return reject("invalid_command");
  }

  protected onCommand(player: Player, command: RelayCommand): void {
    const state = this.state;
    if (command.k === "host") {
      if (state.host === player.id) return;
      if (state.host !== null) reject("host_taken");
      if (!this.mayHost(player)) reject("may_not_host");
      this.#appoint(player.id);
      return;
    }
    if (state.host !== player.id) reject("not_host");
    if (command.k === "running") {
      state.running = command.on;
      return;
    }
    const next = this.players.find((seated) => seated.id === command.to);
    if (!next?.connected) reject("not_connected");
    if (!this.mayHost(next!)) reject("may_not_host");
    this.#appoint(command.to);
  }

  protected override view(): RelayView {
    const { host, running, hostUntil, links } = this.state;
    return { relay: RELAY_VERSION, host, running, hostUntil, links, maxPacket: this.maxPacketBytes };
  }

  #connecting(player: Player): void {
    const state = this.state;
    const taken = new Set(Object.values(state.links));
    let link = state.lastLink;
    do link = link >= LAST_LINK ? 1 : link + 1;
    while (taken.has(link));
    state.lastLink = link;
    state.links[player.id] = link;
    if (state.host === player.id) {
      // Back, or on another connection. Whoever played with them starts over, so the game is not
      // up until they say so.
      state.running = false;
      state.hostUntil = null;
      setHostTimer(this, undefined);
    } else if (state.host === null && this.hostSuccession === "next" && this.#eligible(player)) {
      this.#appoint(player.id);
    }
  }

  #dropped(playerId: string): void {
    const state = this.state;
    delete state.links[playerId];
    if (state.host !== playerId) return;
    state.running = false;
    if (this.hostGraceMs > 0) state.hostUntil = setHostTimer(this, this.hostGraceMs) ?? null;
    else this.#succeed();
  }

  #removed(playerId: string): void {
    delete this.state.links[playerId];
    if (this.state.host === playerId) this.#succeed();
  }

  /** `mayHost` where nobody asked for the role: whatever goes wrong in it must not keep the role from passing on. */
  #eligible(player: Player): boolean {
    try {
      return this.mayHost(player);
    } catch (err) {
      if (!(err instanceof Rejection)) console.error("[tickflare] mayHost() failed:", err);
      return false;
    }
  }

  /** The host is gone: passes the role on, as `hostSuccession` says. */
  #succeed(): void {
    const next =
      this.hostSuccession === "next"
        ? this.players.find((player) => player.connected && linkOf(this.state.links, player.id) !== undefined && this.#eligible(player))
        : undefined;
    this.#appoint(next?.id ?? null);
  }

  #appoint(host: string | null): void {
    const state = this.state;
    const before = state.host;
    state.running = false;
    state.hostUntil = null;
    setHostTimer(this, undefined);
    if (before === host) return;
    state.host = host;
    try {
      this.onHostChange(host, before);
    } catch (err) {
      console.error("[tickflare] onHostChange() failed:", err);
    }
  }

  /** The routes as the state has them now. */
  #table(): Routes {
    if (this.#routes?.seq === this.seq) return this.#routes;
    const { links, host } = this.state;
    const routes: Routes = { seq: this.seq, from: new Map(), to: new Map(), host: host === null ? undefined : linkOf(links, host) };
    for (const [id, ws] of this.#sockets) {
      const link = linkOf(links, id);
      if (link === undefined || ws.readyState !== WebSocket.OPEN) {
        this.#sockets.delete(id);
        continue;
      }
      routes.from.set(ws, link);
      routes.to.set(link, ws);
    }
    return (this.#routes = routes);
  }

  /** Passes a frame on. Returns why not, if the connection cannot go on without it. */
  #packet(ws: WebSocket, playerId: string, frame: ArrayBuffer): string | undefined {
    const routes = this.#table();
    const from = routes.from.get(ws);
    // A connection that a newer one has replaced, or whose player has just lost their seat.
    if (from === undefined) return undefined;
    const size = frame.byteLength;
    if (size < RELAY_HEADER) return "invalid_packet";
    if (size > this.maxPacketBytes + RELAY_HEADER) return "too_large";
    if (!this.#frames.spend(playerId, this.maxFramesPerSecond)) return "too_fast";
    if (!this.#bytes.spend(playerId, this.maxBytesPerSecond, size, this.maxPacketBytes + RELAY_HEADER)) return "too_fast";
    const head = new DataView(frame);
    if (head.getUint8(0) !== RELAY_FRAME) return "invalid_packet";

    const asked = head.getUint16(2, true);
    const to = asked === TO_HOST ? routes.host : asked;
    // Nobody is the host, or they are away: whoever sent this has been told, or is about to be.
    if (to === undefined) return undefined;
    if (from !== routes.host && to !== routes.host && !this.playersMayTalk) {
      // A number that is nobody's any more was the host's a moment ago, as far as this player knew:
      // the packet goes the way of the line it was sent on.
      if (to === TO_EVERYONE || routes.to.has(to)) ws.send(JSON.stringify({ t: "error", reason: "not_host" }));
      return undefined;
    }
    // The same bytes go out as came in, with the one number changed: nothing is copied here.
    head.setUint16(2, from, true);
    if (to === TO_EVERYONE) {
      for (const [link, other] of routes.to) if (link !== from) pass(other, frame);
    } else if (to !== from) {
      const other = routes.to.get(to);
      if (other) pass(other, frame);
    }
    return undefined;
  }
}

function pass(ws: WebSocket, frame: ArrayBuffer): void {
  try {
    ws.send(frame);
  } catch {
    // Closing: its player's link goes with it.
  }
}
