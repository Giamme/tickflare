import type { Player } from "../protocol.js";
import { PLAYER_HEADER, ROOM_HEADER } from "./gateway.js";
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
  type SaveInfo,
} from "../relay.js";
import { RateLimiter } from "./limiter.js";
import { ObjectSigner, partBytesFor, type SaveStorage, type SaveUpload } from "./saves.js";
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
  /** The saves that are kept, the latest first. */
  saves?: SaveInfo[];
  /** The save the host is sending. */
  upload?: SaveUpload | null;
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

  /**
   * Where saves of the world go. Set it, and the host can upload them and
   * everyone with a seat in the room can download them, straight to and from
   * R2: see `RelayClient.save` and `RelayClient.load`.
   *
   *     protected override saves = {
   *       bucket: this.env.SAVES,
   *       bucketName: "my-saves",
   *       endpoint: this.env.R2_ENDPOINT,
   *       accessKeyId: this.env.R2_ACCESS_KEY_ID,
   *       secretAccessKey: this.env.R2_SECRET_ACCESS_KEY,
   *     };
   */
  protected saves: SaveStorage | undefined;

  /** How many saves are kept. Older ones are deleted when a new one is complete. */
  protected keepSaves = 3;

  /** The largest save the room takes, in bytes. */
  protected maxSaveBytes = 1024 * 1024 * 1024;

  /** How long the URLs for an upload or a download work, in seconds. At most a week. */
  protected saveUrlSeconds = 60 * 60;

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

  /** A save is complete, and the latest from now on. */
  protected onSave(_save: SaveInfo): void {}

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
    const { host, running, hostUntil, links, saves } = this.state;
    return { relay: RELAY_VERSION, host, running, hostUntil, links, maxPacket: this.maxPacketBytes, save: saves?.[0] ?? null };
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
    // What the last host was still sending is not the world the next one goes on from.
    this.#abandonUpload();
    try {
      this.onHostChange(host, before);
    } catch (err) {
      console.error("[tickflare] onHostChange() failed:", err);
    }
  }

  /** Durable Object entry point for connections and HTTP requests from the gateway. Tickflare's: override `onHttp` instead. */
  override async fetch(request: Request): Promise<Response> {
    const player = request.headers.get(PLAYER_HEADER);
    const room = request.headers.get(ROOM_HEADER);
    // `{prefix}/{room}/saves` and one step below it. The rest is for `onHttp`.
    const path = new URL(request.url).pathname.split("/");
    const at = path.at(-1) === "saves" && path.at(-2) === room ? path.length - 1 : path.length - 2;
    const forSaves = path[at] === "saves" && path[at - 1] === room;
    if (!this.saves || !forSaves || player === null || request.headers.has("Upgrade")) return super.fetch(request);
    try {
      return await this.#serveSaves(this.saves, request, player, `${room}`, path[at + 1]);
    } catch (err) {
      if (err instanceof SaveError) return Response.json({ error: err.code, message: err.message }, { status: err.status });
      console.error("[tickflare] a save failed:", err);
      return Response.json({ error: "internal_error", message: "Something went wrong." }, { status: 500 });
    }
  }

  /**
   * `POST saves` starts an upload and `POST saves/{id}` completes it, both
   * for the host. `GET saves` lists what is kept, and `GET saves/{id}` or
   * `GET saves/latest` says where to download it, both for who has a seat:
   * the gateway knows who someone is, and only the room whom it lets in.
   */
  async #serveSaves(storage: SaveStorage, request: Request, player: string, room: string, id: string | undefined): Promise<Response> {
    const folder = `${storage.prefix ?? "saves/"}${room}/`;
    const signer = new ObjectSigner(storage, this.saveUrlSeconds);
    if (request.method === "GET") {
      const { saves, seated } = await this.#read((state) => ({
        saves: state.saves ?? [],
        seated: this.players.some((other) => other.id === player),
      }));
      if (!seated) throw new SaveError(403, "no_seat", "Saves are for the players of this room: connect to it first.");
      if (id === undefined) return Response.json({ saves });
      const save = id === "latest" ? saves[0] : saves.find((kept) => kept.id === id);
      if (!save) throw new SaveError(404, "no_such_save", "There is no such save, or it is no longer kept.");
      return Response.json({ save, url: await signer.download(folder + save.id), expires: signer.expires });
    }
    if (request.method !== "POST") throw new SaveError(405, "method_not_allowed", "GET or POST.");

    const body = (await request.json().catch(() => null)) as { size?: unknown; sha256?: unknown; parts?: unknown } | null;
    if (id !== undefined) return Response.json({ save: await this.#completeUpload(storage, player, folder, id, body?.parts) });

    const { size, sha256 = null } = body ?? {};
    if (typeof size !== "number" || !Number.isSafeInteger(size) || size < 1) {
      throw new SaveError(400, "invalid_size", "Say how many bytes the save has, as `size`.");
    }
    if (size > this.maxSaveBytes) throw new SaveError(413, "too_large", `A save has ${this.maxSaveBytes} bytes at most.`);
    if (sha256 !== null && !(typeof sha256 === "string" && /^[0-9a-f]{64}$/.test(sha256))) {
      throw new SaveError(400, "invalid_sha256", "`sha256` is 64 digits of lower case hex.");
    }
    if ((await this.#read((state) => state.host)) !== player) throw notHost();

    const save = crypto.randomUUID();
    const key = folder + save;
    const partBytes = partBytesFor(size);
    const parts = Math.ceil(size / partBytes);
    const { uploadId } = await storage.bucket.createMultipartUpload(key);
    const started = await this.act(() => {
      if (this.state.host !== player) reject("not_host");
      this.#abandonUpload();
      // Saved now also where the room ticks: what is in the bucket and what the room knows of it
      // must not come apart in a restart.
      this.saveNow();
      this.state.upload = { id: save, key, uploadId, size, parts, sha256 };
    });
    if (!started.ok) {
      await storage.bucket.resumeMultipartUpload(key, uploadId).abort();
      throw notHost();
    }
    const urls: string[] = [];
    for (let part = 1; part <= parts; part++) {
      urls.push(await signer.uploadPart(key, uploadId, part, Math.min(partBytes, size - (part - 1) * partBytes)));
    }
    return Response.json({ id: save, partBytes, parts: urls, expires: signer.expires });
  }

  async #completeUpload(storage: SaveStorage, player: string, folder: string, id: string, etags: unknown): Promise<SaveInfo> {
    const known = await this.#read(({ host, upload, saves }) => ({ host, upload, done: saves?.find((save) => save.id === id) }));
    // Asked again, by a client that did not hear the answer.
    if (known.done) return known.done;
    if (known.host !== player) throw notHost();
    const { upload } = known;
    if (upload?.id !== id) throw new SaveError(404, "no_such_upload", "This upload was given up for a newer one, or never started.");
    if (!Array.isArray(etags) || etags.length !== upload.parts || !etags.every((etag) => typeof etag === "string")) {
      throw new SaveError(400, "invalid_parts", `\`parts\` is the ETag of each of the ${upload.parts} parts, in order.`);
    }
    const { key, size, sha256 } = upload;
    let object: R2Object | null;
    try {
      object = await storage.bucket
        .resumeMultipartUpload(key, upload.uploadId)
        .complete((etags as string[]).map((etag, at) => ({ partNumber: at + 1, etag: etag.replaceAll('"', "") })));
    } catch (err) {
      // It may have been completed by a request whose end the room did not live to see.
      object = await storage.bucket.head(key);
      if (!object) throw new SaveError(409, "incomplete", `R2 could not put the parts together: ${String(err)}`);
    }
    const wrong = object.size !== size;
    const save: SaveInfo = { id, size, sha256, by: player, at: Date.now() };
    const kept = await this.act(() => {
      const state = this.state;
      if (state.upload?.id !== id) reject("no_such_upload");
      this.saveNow();
      state.upload = null;
      if (wrong) return;
      state.saves ??= [];
      state.saves.unshift(save);
      const old = state.saves.splice(Math.max(1, Math.floor(this.keepSaves))).map((gone) => folder + gone.id);
      if (old.length > 0) this.defer(() => storage.bucket.delete(old));
      try {
        this.onSave(save);
      } catch (err) {
        console.error("[tickflare] onSave() failed:", err);
      }
    });
    if (kept.ok && !wrong) return save;
    // Completed twice at once: the other request has it.
    const done = await this.#read(({ saves }) => saves?.find((other) => other.id === id));
    if (done) return done;
    await storage.bucket.delete(key);
    if (wrong) throw new SaveError(400, "wrong_size", `${object.size} bytes arrived, not ${size}.`);
    throw notHost();
  }

  /** What `pick` finds in the state, from outside a hook. */
  async #read<Found>(pick: (state: RelayState) => Found): Promise<Found> {
    let found: Found | undefined;
    await this.act(() => {
      // A copy: inside a hook, what is read from the state is good for that hook only.
      const text = JSON.stringify(pick(this.state)) as string | undefined;
      if (text !== undefined) found = JSON.parse(text) as Found;
    });
    return found as Found;
  }

  /** Lets go of what the host was sending. Call from inside a hook. */
  #abandonUpload(): void {
    const { upload } = this.state;
    if (!upload) return;
    this.state.upload = null;
    const { key, uploadId } = upload;
    const { saves } = this;
    if (!saves) return;
    this.defer(async () => {
      // R2 gives up what is unfinished after a week, so it does not matter if this fails. And it
      // may be finished: completed for a request that the room did not live to see the end of.
      await saves.bucket.resumeMultipartUpload(key, uploadId).abort().catch(() => {});
      await saves.bucket.delete(key);
    });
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

/** Why a request about a save was refused, as its answer says it. */
class SaveError extends Error {
  constructor(
    readonly status: number,
    readonly code: string,
    message: string,
  ) {
    super(message);
  }
}

const notHost = () => new SaveError(403, "not_host", "Only the host saves the world.");

function pass(ws: WebSocket, frame: ArrayBuffer): void {
  try {
    ws.send(frame);
  } catch {
    // Closing: its player's link goes with it.
  }
}
