import { evictDurableObject } from "cloudflare:test";
import { env, exports } from "cloudflare:workers";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { RelayClient, type RelayClientOptions } from "../src/client/index.js";
import { CloseCode } from "../src/protocol.js";
import { readRelayFrame, relayFrame, TO_EVERYONE, TO_HOST, type RelayView } from "../src/relay.js";
import vectors from "./vectors/relay.json";
import { follow, freshRoom, sleep, until } from "./helpers.js";
import { WorkerSocket } from "./worker-socket.js";

const bytes = (...values: number[]) => new Uint8Array(values);
const hex = (data: Uint8Array) => [...data].map((byte) => byte.toString(16).padStart(2, "0")).join("");
const unhex = (text: string) => new Uint8Array((text.match(/../g) ?? []).map((pair) => parseInt(pair, 16)));

/** The real client, in a relay room of the worker under test. */
function relay(room: string, player: string, options: RelayClientOptions = {}, prefix = "/relays") {
  const seen = {
    /** Everything that was told, in order. */
    log: [] as string[],
    packets: [] as [from: string, data: string][],
    closed: undefined as string | undefined,
    client: undefined as unknown as RelayClient,
    socket: undefined as unknown as WorkerSocket,
  };
  seen.client = new RelayClient(`wss://tickflare.test${prefix}/${room}?player=${player}`, {
    onPacket: (data, from) => seen.packets.push([from, hex(data)]),
    onLink: (id) => seen.log.push(`+${id}`),
    onUnlink: (id) => seen.log.push(`-${id}`),
    onHost: (host, running) => seen.log.push(`host ${host}${running ? " up" : ""}`),
    onStatus: (_status, detail) => {
      if (detail) seen.closed = `${detail.code} ${detail.reason}`;
    },
    ...options,
  });
  seen.socket = WorkerSocket.all.at(-1)!;
  clients.push(seen.client);
  return seen;
}
const clients: RelayClient[] = [];

/** `host` hosts, and the others are in. */
async function party(others: string[], prefix = "/relays", options: RelayClientOptions = {}) {
  const room = freshRoom();
  const host = relay(room, "host", options, prefix);
  if (prefix === "/calmrelays") {
    await until(() => host.client.status === "open", "the room");
    await host.client.claimHost();
  }
  await until(() => host.client.hosting, "the host");
  const rest = [];
  for (const id of others) {
    const other = relay(room, id, options, prefix);
    rest.push(other);
    await until(() => host.log.includes(`+${id}`) && other.log.includes("+host"), `${id}'s line`);
  }
  return { room, host, others: rest };
}
const told = async (room: string) =>
  (await (await exports.default.fetch(`https://tickflare.test/relays/${room}/how?player=x`)).json()) as { changes: string[]; host: string | null };

describe("relay frames", () => {
  it("are what the vectors for other languages say", () => {
    for (const { to, packets, frame } of vectors.frames) {
      expect(hex(relayFrame(to, packets.map(unhex)))).toBe(frame);
      const read = readRelayFrame(unhex(frame).buffer);
      expect(read.from).toBe(to);
      expect(read.packets.map(hex)).toEqual(packets);
    }
    for (const frame of vectors.broken) expect(() => readRelayFrame(unhex(frame).buffer), frame).toThrow();
  });
});

describe("a relay room", () => {
  beforeEach(() => {
    WorkerSocket.all = [];
    vi.stubGlobal("WebSocket", Object.assign(WorkerSocket, { OPEN: 1 }));
  });
  afterEach(() => {
    for (const client of clients.splice(0)) client.close();
    vi.unstubAllGlobals();
  });

  it("passes packets between the host and the others, and says who each is from", async () => {
    const { host, others } = await party(["ana", "ben"]);
    const [ana, ben] = others as [typeof host, typeof host];
    expect(ana.client.host).toBe("host");
    expect(ana.client.send(bytes(1, 2, 3))).toBe(true); // to the host
    expect(ben.client.send(bytes())).toBe(true); // an empty packet is one too
    await until(() => host.packets.length === 2, "both packets");
    expect(host.packets).toContainEqual(["ana", "010203"]);
    expect(host.packets).toContainEqual(["ben", ""]);

    host.client.send(bytes(9), "ana");
    host.client.sendAll(bytes(8));
    await until(() => ana.packets.length === 2 && ben.packets.length === 1, "the answers");
    expect(ana.packets).toEqual([["host", "09"], ["host", "08"]]);
    expect(ben.packets).toEqual([["host", "08"]]);
    expect(host.packets.length).toBe(2); // nothing comes back to who sent it

    expect(host.client.send(bytes(1), "nobody")).toBe(false);
    expect(host.client.send(bytes(1))).toBe(false); // the host, to the host
  });

  it("keeps players from sending to each other, unless the room lets them", async () => {
    const strict = await party(["ana", "ben"]);
    const [ana, ben] = strict.others as [typeof strict.host, typeof strict.host];
    const warned = vi.spyOn(console, "warn").mockImplementation(() => {});
    ana.client.send(bytes(1), "ben");
    ana.client.sendAll(bytes(2));
    ana.client.send(bytes(3));
    await until(() => strict.host.packets.length === 1, "the packet for the host");
    expect(strict.host.packets).toEqual([["ana", "03"]]);
    expect(ben.packets).toEqual([]);
    expect(warned.mock.calls.filter(([text]) => String(text).includes("not_host")).length).toBe(2);
    warned.mockRestore();

    const open = await party(["ana", "ben"], "/calmrelays");
    open.others[0]!.client.send(bytes(1), "ben");
    open.others[0]!.client.sendAll(bytes(2));
    await until(() => open.others[1]!.packets.length === 2 && open.host.packets.length === 1, "the packets");
    expect(open.others[1]!.packets).toEqual([["ana", "01"], ["ana", "02"]]);
  });

  it("passes packets on after it has slept", async () => {
    const { room, host, others } = await party(["ana"]);
    await evictDurableObject(env.RELAYS.get(env.RELAYS.idFromName(room)));
    others[0]!.client.send(bytes(7));
    await until(() => host.packets.length === 1, "the packet");
    host.client.send(bytes(6), "ana");
    await until(() => others[0]!.packets.length === 1, "the answer");
    expect(host.packets).toEqual([["ana", "07"]]);
    expect(host.log).toEqual(["host host", "+ana"]); // no line was opened again
  });

  it("starts a line over when either end connects again, even where no drop was seen", async () => {
    const { room, host, others } = await party(["ana"]);
    host.log.length = 0;
    const second = relay(room, "ana"); // the same player, from another window
    await until(() => host.log.length === 2 && second.log.includes("+host"), "the new line");
    expect(host.log).toEqual(["-ana", "+ana"]);
    expect(others[0]!.closed).toBe(`${CloseCode.Replaced} replaced`);
    expect(others[0]!.client.send(bytes(1))).toBe(false);
    second.client.send(bytes(2));
    await until(() => host.packets.length === 1, "the packet");
    expect(host.packets).toEqual([["ana", "02"]]);
  });

  it("closes a connection rather than leave a packet out", async () => {
    const { room, host } = await party([]);
    const refused = async (player: string, ...frames: Uint8Array[]) => {
      const raw = await follow<RelayView>("/relays", room, player);
      const closed = new Promise<string>((resolve) => raw.ws.addEventListener("close", (event) => resolve(`${event.code} ${event.reason}`)));
      for (const frame of frames) raw.ws.send(frame);
      return closed;
    };
    expect(await refused("big", relayFrame(TO_HOST, [new Uint8Array(1_001)]))).toBe(`${CloseCode.PacketRefused} too_large`);
    expect(await refused("odd", bytes(0xb1, 0, 0, 0))).toBe(`${CloseCode.PacketRefused} invalid_packet`);
    expect(await refused("short", bytes(0xa1, 0))).toBe(`${CloseCode.PacketRefused} invalid_packet`);
    await until(() => host.log.includes("-short"), "the drops");
    host.packets.length = 0;
    const flood = Array.from({ length: 30 }, () => relayFrame(TO_HOST, [new Uint8Array(1_000)]));
    expect(await refused("fast", ...flood)).toBe(`${CloseCode.PacketRefused} too_fast`);
    // What was let through came before what was not: a burst of 20,000 bytes, and what refilled meanwhile.
    expect(host.packets.length).toBeGreaterThanOrEqual(19);
    expect(host.packets.length).toBeLessThan(30);
    // A frame with nothing in it is work too.
    expect(await refused("busy", ...Array.from({ length: 300 }, () => relayFrame(TO_HOST, [bytes()])))).toBe(
      `${CloseCode.PacketRefused} too_fast`,
    );
    await until(() => host.log.includes("-fast") && host.log.includes("-busy"), "the last drops");
    expect(() => host.client.sendAll(new Uint8Array(1_001))).toThrow(RangeError);
  });

  it("holds packets back with batchMs and sends them together, in order", async () => {
    const { host, others } = await party(["ana", "ben"], "/relays", { batchMs: 15 });
    const [ana, ben] = others as [typeof host, typeof host];
    const before = ana.socket.binaryMessages;
    const buffer = bytes(1);
    host.client.send(buffer, "ana");
    buffer[0] = 2; // the caller's to use again
    host.client.send(buffer, "ana");
    host.client.send(bytes(9), "ben");
    host.client.send(bytes(3), "ana");
    expect(ana.packets).toEqual([]);
    host.client.sendAll(bytes(4)); // what is for one of them goes first
    host.client.send(bytes(5), "ana");
    await until(() => ana.packets.length === 5 && ben.packets.length === 2, "the packets");
    expect(ana.packets.map(([, data]) => data)).toEqual(["01", "02", "03", "04", "05"]);
    expect(ben.packets.map(([, data]) => data)).toEqual(["09", "04"]);
    expect(ana.socket.binaryMessages - before).toBe(3);
    // More than a frame may hold goes in several.
    for (let n = 0; n < 5; n++) ana.client.send(new Uint8Array(400));
    await until(() => host.packets.length === 5, "the long ones");
    expect(ana.closed).toBeUndefined();
  });

  it("keeps what is held for a line that is still open when another one goes", async () => {
    const { host, others } = await party(["ana", "ben"], "/relays", { batchMs: 400 });
    const [ana, ben] = others as [typeof host, typeof host];
    host.client.send(bytes(1), "ana");
    host.client.send(bytes(2), "ben");
    ben.client.close();
    await until(() => host.log.includes("-ben"), "the drop");
    host.client.send(bytes(3), "ana");
    expect(ana.packets).toEqual([]);
    await until(() => ana.packets.length === 2, "the packets");
    expect(ana.packets).toEqual([["host", "01"], ["host", "03"]]);
    expect(host.log).not.toContain("-ana");
  });

  it("does not bring a packet for one host to the next", async () => {
    const { host, others } = await party(["ana", "ben"], "/relays", { batchMs: 100 });
    const [ana, ben] = others as [typeof host, typeof host];
    const warned = vi.spyOn(console, "warn").mockImplementation(() => {});
    ben.client.send(bytes(1)); // held, for the host as it is now
    await host.client.giveHost("ana");
    await until(() => ben.client.host === "ana", "the new host");
    ben.client.send(bytes(2));
    await until(() => ana.packets.length === 1, "the packet for the new host");
    await sleep(150);
    expect(ana.packets).toEqual([["ben", "02"]]);
    expect(host.packets).toEqual([]);
    warned.mockRestore();
  });

  it("tells of a line before the first packet over it, also in a room that ticks", async () => {
    const room = `ticking-${freshRoom()}`;
    const host = relay(room, "host");
    await until(() => host.client.hosting, "the host");
    const ana = relay(room, "ana", { onLink: () => ana.client.send(bytes(1)) });
    await until(() => host.packets.length === 1, "the packet");
    expect(host.packets).toEqual([["ana", "01"]]);
  });

  it("is not confused by what players are called", async () => {
    const { host, others } = await party(["everyone", "constructor"]);
    host.client.send(bytes(1), "everyone");
    host.client.send(bytes(2), "constructor");
    await until(() => others.every((other) => other.packets.length === 1), "a packet each");
    expect(others.map((other) => other.packets)).toEqual([[["host", "01"]], [["host", "02"]]]);

    const room = freshRoom();
    const odd = relay(room, "toString");
    await until(() => odd.client.hosting, "the role");
    const ana = relay(room, "ana");
    await until(() => ana.client.host === "toString", "the host");
    odd.client.close();
    await until(() => ana.client.hosting, "the role to pass on");
  });
});

describe("the host of a relay room", () => {
  beforeEach(() => {
    WorkerSocket.all = [];
    vi.stubGlobal("WebSocket", Object.assign(WorkerSocket, { OPEN: 1 }));
  });
  afterEach(() => {
    for (const client of clients.splice(0)) client.close();
    vi.unstubAllGlobals();
  });

  it("is the first who may be, and says when the game is up", async () => {
    const room = freshRoom();
    const guest = relay(room, "guest1");
    await until(() => guest.client.status === "open", "the guest");
    expect(guest.client.host).toBe(null);
    await expect(guest.client.claimHost()).rejects.toMatchObject({ reason: "may_not_host" });
    const host = relay(room, "host");
    await until(() => guest.client.host === "host", "a host");
    expect(guest.client.running).toBe(false);
    await expect(guest.client.setRunning(true)).rejects.toMatchObject({ reason: "not_host" });
    await until(() => host.client.hosting, "the role");
    await host.client.setRunning(true);
    await until(() => guest.client.running, "the game");
    expect(guest.log.slice(-1)).toEqual(["host host up"]);
  });

  it("is waited for when their connection drops, and starts the game again when they are back", async () => {
    const { host, others, room } = await party(["ana"]);
    await host.client.setRunning(true);
    await until(() => others[0]!.client.running, "the game");
    host.socket.drop();
    await until(() => !others[0]!.client.running, "the pause");
    expect(others[0]!.client.host).toBe("host");
    expect(others[0]!.client.view!.hostUntil).toBeGreaterThan(Date.now());
    expect(host.client.hosting).toBe(false); // not known while there is no connection
    await until(() => host.client.hosting, "the host back");
    expect(host.client.running).toBe(false);
    expect(others[0]!.client.view!.hostUntil).toBe(null);
    await sleep(300); // past when the role would have gone
    expect(others[0]!.client.host).toBe("host");
    expect((await told(room)).changes).toEqual(["null>host"]);
  });

  it("is followed by who has been here longest, of those who may", async () => {
    const { host, others, room } = await party(["guest1", "ana", "ben"]);
    host.client.close();
    await until(() => others[2]!.client.host === "ana", "the next host");
    expect(others[1]!.client.hosting).toBe(true);
    expect(others[1]!.client.running).toBe(false);
    // One who leaves is not waited for.
    await others[1]!.client.leave();
    await until(() => others[2]!.client.hosting, "the one after");
    others[2]!.client.close();
    await until(() => others[0]!.client.host === null, "nobody left who may");
    expect((await told(room)).changes).toEqual(["null>host", "host>ana", "ana>ben", "ben>null"]);
    const late = relay(room, "late");
    await until(() => late.client.hosting, "the role for who comes next");
  });

  it("can hand the role over", async () => {
    const { host, others } = await party(["ana", "guest1"]);
    await host.client.setRunning(true);
    await expect(host.client.giveHost("guest1")).rejects.toMatchObject({ reason: "may_not_host" });
    await expect(host.client.giveHost("nobody")).rejects.toMatchObject({ reason: "not_connected" });
    await expect(others[0]!.client.giveHost("ana")).rejects.toMatchObject({ reason: "not_host" });
    await host.client.giveHost("ana");
    await until(() => others[0]!.client.hosting, "the role");
    expect(others[0]!.client.running).toBe(false);
    others[1]!.client.send(bytes(1));
    await until(() => others[0]!.packets.length === 1, "a packet for the new host");
  });

  it("is only who asks, in a room that waits", async () => {
    const { host, others } = await party(["ana"], "/calmrelays");
    await expect(others[0]!.client.claimHost()).rejects.toMatchObject({ reason: "host_taken" });
    host.client.close();
    await until(() => others[0]!.client.host === null, "nobody");
    await sleep(50);
    expect(others[0]!.client.host).toBe(null);
    await others[0]!.client.claimHost();
    expect(others[0]!.client.hosting).toBe(true);
  });

  it("is noticed gone when they vanish without a word", async () => {
    const { host, others } = await party(["ana"], "/calmrelays");
    host.socket.deaf = true;
    // Ana goes on sending, which keeps the room awake to notice.
    const sending = setInterval(() => others[0]!.client.send(bytes(1)), 20);
    try {
      await until(() => others[0]!.client.host === null, "the host given up on");
    } finally {
      clearInterval(sending);
    }
  });

  it("changes also where the game's own hook fails", async () => {
    const quiet = vi.spyOn(console, "error").mockImplementation(() => {});
    const { host, others } = await party(["faulty"]);
    await host.client.leave();
    await until(() => others[0]!.client.hosting, "the role");
    const room2 = freshRoom();
    const clumsy = relay(room2, "clumsy");
    const ana = relay(room2, "ana");
    await until(() => ana.client.host === "clumsy", "the first host");
    clumsy.client.close();
    await until(() => ana.client.hosting, "the role, after a failed onDisconnect");
    quiet.mockRestore();
  });

  it("passes on past those whom mayHost() refuses with a reason", async () => {
    const { host, others } = await party(["banned", "ana"]);
    await expect(host.client.giveHost("banned")).rejects.toMatchObject({ reason: "banned" });
    host.client.close();
    await until(() => others[1]!.client.hosting, "the role");
  });

  it("passes on when the host is moved to another room", async () => {
    const { room, host, others } = await party(["ana"]);
    relay(room, "usher");
    await until(() => others[0]!.client.hosting, "the role");
    await until(() => host.client.hosting && host.client.players.length === 1, "the host in the next room");
    expect((await told(`${room}-next`)).host).toBe("host");
  });

  it("does not say late that the game is up", async () => {
    const { host, others } = await party(["ana"]);
    host.socket.drop();
    await until(() => host.client.status !== "open", "the drop");
    await expect(host.client.setRunning(true)).rejects.toMatchObject({ reason: "not_connected" });
    await until(() => host.client.hosting, "the host back");
    await sleep(50);
    expect(others[0]!.client.running).toBe(false);
  });
});
