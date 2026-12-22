import type { Player } from "../protocol.js";
import { linkOf, readRelayFrame, relayFrame, RELAY_VERSION, TO_EVERYONE, type RelayCommand, type RelayView, type SaveInfo } from "../relay.js";
import { RoomClient, type CloseDetail, type ConnectionStatus } from "./index.js";
import { packetLines, type PacketLine } from "./packets.js";
import { sendSave, takeSave, type LoadedSave } from "./saves.js";
import { roomIn, withFreshToken, type TokenSource } from "./token.js";

/** What a `RelayClient` reports and how it connects. */
export interface RelayClientOptions {
  /** A packet from another player. `data` is valid for as long as you keep it. */
  onPacket?(data: Uint8Array, from: string): void;
  /**
   * A line to another player is open: they have connected, or connected
   * again, or this client has. Whatever runs over it starts from the
   * beginning. The host opens the game's own connection for the player here;
   * a player does when it is the host's.
   */
  onLink?(player: string): void;
  /** The line to another player is gone. Packets on their way over it are lost. */
  onUnlink?(player: string): void;
  /**
   * The host changed, or whether the game is up did. `host` is null while
   * nobody is the host. When it is this client's own player (`hosting`) and
   * `running` is false, it is for this client to bring the game up and call
   * `setRunning(true)`.
   */
  onHost?(host: string | null, running: boolean): void;
  /** Someone joined, dropped or came back. */
  onPresence?(players: Player[]): void;
  /** The connection's status changed: see `RoomClientOptions.onStatus`. */
  onStatus?(status: ConnectionStatus, detail?: CloseDetail): void;
  /** Supplies the join token: see `RoomClientOptions.token`. */
  token?: TokenSource;
  /**
   * Hold packets back for up to this many milliseconds and send those for
   * the same player in one frame. 0, the default, sends each at once.
   *
   * Cloudflare bills what arrives at the room by the frame, and a game that
   * sends many small packets pays for each. 10 to 20 ms cuts that by a good
   * deal, and is added to the delay.
   */
  batchMs?: number;
  /** Reconnect after an unexpected close. Defaults to true. */
  reconnect?: boolean;
}

/**
 * Plays in a relay room: exchanges packets with the other players through
 * it, and says who the host is.
 *
 *     const relay = new RelayClient(url, {
 *       onPacket: (data, from) => game.receive(from, data),
 *       onLink: (player) => relay.hosting && game.open(player),
 *       onUnlink: (player) => game.drop(player),
 *       onHost: async (host, running) => {
 *         if (relay.hosting && !running) { await game.start(); await relay.setRunning(true).catch(() => {}); }
 *       },
 *     });
 *     relay.send(bytes);          // a player, to the host
 *     relay.send(bytes, "ana");   // the host, to a player
 */
export class RelayClient {
  readonly #options: RelayClientOptions;
  readonly #room: RoomClient<RelayView, RelayCommand>;
  readonly #line: PacketLine;
  /** The lines that are open: the number of each player's connection. */
  #links = new Map<string, number>();
  #names = new Map<number, string>();
  /** The number of this client's own connection. */
  #link: number | undefined;
  #host: string | null = null;
  #running = false;
  /** With `batchMs`: the packets held back, by where they go. Either only for everyone, or only for others. */
  #held = new Map<number, { packets: Uint8Array[]; bytes: number }>();
  #timer: ReturnType<typeof setTimeout> | undefined;

  constructor(url: string | URL, options: RelayClientOptions = {}) {
    this.#options = options;
    this.#room = new RoomClient<RelayView, RelayCommand>(url, {
      onState: (view) => this.#update(view),
      onPresence: (players) => options.onPresence?.(players),
      onStatus: (status, detail) => {
        if (status !== "open") this.#disconnected();
        options.onStatus?.(status, detail);
      },
      // What is asked of the room is about the connection it is asked on: a host who is back has a
      // game to start again, so a late "it is up" would be wrong.
      keepCommandsMs: 0,
      ...(options.token ? { token: options.token } : {}),
      ...(options.reconnect === false ? { reconnect: false } : {}),
    });
    this.#line = { url: String(url), receive: (frame) => this.#receive(frame) };
    // The connection is under way, and nothing arrives on it before this returns.
    packetLines.set(this.#room, this.#line);
  }

  /** The player who is the host, or null while nobody is. */
  get host(): string | null {
    return this.#host;
  }

  /** Whether this client's player is the host. */
  get hosting(): boolean {
    return this.#host !== null && this.#host === this.#room.you;
  }

  /** Whether the host has said that the game is up. */
  get running(): boolean {
    return this.#running;
  }

  /** What the room says of itself. Undefined until connected. */
  get view(): RelayView | undefined {
    return this.#room.state;
  }

  /** This player's id, as the server knows it. Set once connected. */
  get you(): string | undefined {
    return this.#room.you;
  }

  /** Everyone with a seat in the room, in join order. */
  get players(): Player[] {
    return this.#room.players;
  }

  /** Where the connection stands. */
  get status(): ConnectionStatus {
    return this.#room.status;
  }

  /** The round trip to the room in milliseconds, once measured. A packet to another player takes half of each one's. */
  get rtt(): number | undefined {
    return this.#room.rtt;
  }

  /**
   * Sends a packet to a player, by id. Without `to` it goes to the host.
   * False if there is no line to send it on, in which case it is not kept:
   * what was open over the line starts over when there is one again. Throws
   * if the packet is longer than the room passes on.
   */
  send(packet: Uint8Array, to: string | null = this.#host): boolean {
    // By the number of the line, for the host too: if the role or the connection is another by the
    // time this arrives, the packet was not for that one.
    const link = to === null ? undefined : this.#links.get(to);
    return link !== undefined && this.#send(link, packet);
  }

  /**
   * Sends a packet to everyone else who is connected when it arrives at the
   * room, which may be someone whose line this client has not heard of yet.
   * Otherwise as `send`. For the host, and for everyone in a room whose
   * players may talk to each other.
   */
  sendAll(packet: Uint8Array): boolean {
    return this.#send(TO_EVERYONE, packet);
  }

  #send(number: number, packet: Uint8Array): boolean {
    // A socket opens before the room has said who is there.
    if (this.#link === undefined) return false;
    const most = this.#room.state?.maxPacket ?? 0;
    if (packet.byteLength > most) throw new RangeError(`A packet of ${packet.byteLength} bytes: this room passes on ${most} at most`);
    const batchMs = this.#options.batchMs ?? 0;
    if (!(batchMs > 0)) return this.#post(number, [packet]);

    // What goes to everyone and what goes to one of them stay in order: only one kind waits at a time.
    if (this.#held.size > 0 && this.#held.has(TO_EVERYONE) !== (number === TO_EVERYONE)) this.flush();
    let held = this.#held.get(number);
    if (held && held.bytes + packet.byteLength + 4 > most) {
      this.flush();
      held = undefined;
    }
    if (!held) this.#held.set(number, (held = { packets: [], bytes: 0 }));
    // A copy: it is sent after this returns, and the caller may fill the same buffer again.
    held.packets.push(packet.slice());
    held.bytes += packet.byteLength + 4;
    this.#timer ??= setTimeout(() => this.flush(), batchMs);
    return true;
  }

  /** With `batchMs`: sends what is held back, now. */
  flush(): void {
    if (this.#timer !== undefined) clearTimeout(this.#timer);
    this.#timer = undefined;
    const held = this.#held;
    this.#held = new Map();
    for (const [to, { packets }] of held) this.#post(to, packets);
  }

  /**
   * The host says whether the game is up. Others wait for it before they
   * connect their game. Rejects with `not_connected` or `disconnected` if
   * the connection is gone: when it is back, `onHost` comes again.
   */
  setRunning(on: boolean): Promise<void> {
    return this.#room.send({ k: "running", on });
  }

  /** Asks to be the host, while nobody is. Rejects with `host_taken` or `may_not_host`. */
  claimHost(): Promise<void> {
    return this.#room.send({ k: "host" });
  }

  /** The host hands the role to another player who is connected. Save the game first: the other loads it from there. */
  giveHost(to: string): Promise<void> {
    this.flush();
    return this.#room.send({ k: "give", to });
  }

  /**
   * The host uploads a save of the world, straight to R2 and in parts, and
   * becomes the one everyone's `view.save` names once it is complete. A
   * part that fails is sent again, twice. Rejects with a `SaveFailed`: with
   * `not_host`, if this player is not the host or is no longer by the end.
   * Needs a room with `saves`.
   */
  async save(data: Uint8Array | Blob): Promise<SaveInfo> {
    return sendSave((path) => this.#http(path), data);
  }

  /**
   * Downloads a save: the latest, or one that the room still keeps, by id.
   * Undefined if there is none. For who has a seat in the room, so connect
   * first. Rejects with a `SaveFailed` if it cannot be had, or if what
   * arrives is not what was uploaded.
   */
  async load(id = "latest"): Promise<LoadedSave | undefined> {
    return takeSave((path) => this.#http(path), id);
  }

  /** The address of something in the room for a plain HTTP request, with a token that is good now. */
  async #http(path: string): Promise<string> {
    const { token } = this.#options;
    const room = this.#line.url!;
    const url = new URL(token ? await withFreshToken(room, roomIn(room), token) : room);
    url.protocol = url.protocol === "ws:" || url.protocol === "http:" ? "http:" : "https:";
    url.pathname = `${url.pathname.replace(/\/+$/, "")}/${path}`;
    return url.toString();
  }

  /**
   * Give up the seat. A host who leaves gives up the role with it. Rejects
   * without a connection: the room then takes both back in its own time. See
   * `RoomClient.leave`.
   */
  leave(): Promise<void> {
    this.flush();
    return this.#room.leave();
  }

  /** Close the connection for good, keeping the seat. No reconnect follows. */
  close(): void {
    this.flush();
    this.#room.close();
  }

  #post(to: number, packets: Uint8Array[]): boolean {
    const socket = this.#line.socket;
    if (socket?.readyState !== 1) return false;
    socket.send(relayFrame(to, packets));
    return true;
  }

  #receive(data: ArrayBuffer): void {
    let frame: { from: number; packets: Uint8Array[] };
    try {
      frame = readRelayFrame(data);
    } catch (err) {
      console.warn("[tickflare] could not read a packet:", err);
      return;
    }
    const from = this.#names.get(frame.from);
    // The room says who is connected before it passes on anything of theirs.
    if (from === undefined) return;
    for (const packet of frame.packets) {
      // A line may be closed by what the game does with a packet.
      if (this.#links.get(from) === frame.from) this.#options.onPacket?.(packet, from);
    }
  }

  #update(view: RelayView): void {
    if (view.relay !== RELAY_VERSION) {
      console.warn("[tickflare] this is not a relay room, or one newer than this client");
      return;
    }
    const you = this.#room.you;
    const own = you === undefined ? undefined : linkOf(view.links, you);
    const gone: string[] = [];
    for (const [player, link] of this.#links) if (own !== this.#link || view.links[player] !== link) gone.push(player);
    // Held for a line as it was: on a new one they would be the middle of something. What is held
    // for lines that are still open stays.
    if (own !== this.#link) this.#drop();
    for (const player of gone) {
      const link = this.#links.get(player)!;
      this.#held.delete(link);
      this.#names.delete(link);
      this.#links.delete(player);
    }
    const come: string[] = [];
    for (const [player, link] of Object.entries(view.links)) {
      if (player === you || this.#links.has(player)) continue;
      this.#links.set(player, link);
      this.#names.set(link, player);
      come.push(player);
    }
    this.#link = own;
    const changed = this.#host !== view.host || this.#running !== view.running;
    this.#host = view.host;
    this.#running = view.running;
    // Told once everything is as the room says, so that the getters agree with what is told.
    for (const player of gone) this.#options.onUnlink?.(player);
    for (const player of come) this.#options.onLink?.(player);
    if (changed) this.#options.onHost?.(view.host, view.running);
  }

  /** No connection, and so no lines. Who the host was is no longer known either. */
  #disconnected(): void {
    this.#drop();
    const gone = [...this.#links.keys()];
    const hosted = this.#host !== null || this.#running;
    this.#links.clear();
    this.#names.clear();
    this.#link = undefined;
    this.#host = null;
    this.#running = false;
    for (const player of gone) this.#options.onUnlink?.(player);
    if (hosted) this.#options.onHost?.(null, false);
  }

  /** Forgets what is held back. */
  #drop(): void {
    if (this.#timer !== undefined) clearTimeout(this.#timer);
    this.#timer = undefined;
    this.#held.clear();
  }
}
