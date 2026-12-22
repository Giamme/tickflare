import { env, exports } from "cloudflare:workers";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { RelayClient, type SaveInfo } from "../src/client/index.js";
import { ObjectSigner, partBytesFor } from "../src/server/saves.js";
import { freshRoom, until } from "./helpers.js";
import { WorkerSocket } from "./worker-socket.js";

const MIB = 1024 * 1024;
const clients: RelayClient[] = [];
/** What reached the bucket, as `GET` or `PUT part`. */
let requests: string[] = [];
/** How many requests to the bucket fail before one is let through. */
let failures = 0;
/** Set to lose the room's next answer to a completed upload. */
let loseAnswer = false;
/** Runs before an upload is completed. */
let beforeCompleting: (() => Promise<unknown>) | undefined;

/** Stands in for R2 where it speaks S3: the URLs say which object and which part, and the binding does the rest. */
async function bucketOverHttp(url: URL, init?: RequestInit): Promise<Response> {
  const method = init?.method ?? "GET";
  const part = Number(url.searchParams.get("partNumber"));
  requests.push(method === "PUT" ? `PUT ${part}` : method);
  if (failures > 0) {
    failures -= 1;
    return new Response("Slow down", { status: 503 });
  }
  expect(url.searchParams.get("X-Amz-Signature")).toMatch(/^[0-9a-f]{64}$/);
  const key = url.pathname.replace("/local/worlds/", "");
  if (method === "GET") {
    const object = await env.REPLAYS.get(key);
    return object ? new Response(object.body) : new Response("Gone", { status: 404 });
  }
  const upload = env.REPLAYS.resumeMultipartUpload(key, url.searchParams.get("uploadId")!);
  const { etag } = await upload.uploadPart(part, await new Response(init!.body as BodyInit).arrayBuffer());
  return new Response(null, { headers: { ETag: `"${etag}"` } });
}

async function anyFetch(input: string | URL | Request, init?: RequestInit): Promise<Response> {
  const url = new URL(input instanceof Request ? input.url : input);
  if (url.host === "s3.test") return bucketOverHttp(url, init);
  const completing = init?.method === "POST" && /saves\/./.test(url.pathname);
  if (completing) await beforeCompleting?.();
  const answer = await exports.default.fetch(new Request(url, init));
  if (completing && loseAnswer) {
    loseAnswer = false;
    throw new TypeError("fetch failed");
  }
  return answer;
}

function join(room: string, player: string): RelayClient {
  const client = new RelayClient(`wss://tickflare.test/relays/${room}?player=${player}`);
  clients.push(client);
  return client;
}

async function world() {
  const room = freshRoom();
  const host = join(room, "host");
  await until(() => host.hosting, "the host");
  const ana = join(room, "ana");
  await until(() => ana.host === "host" && ana.status === "open", "ana");
  return { room, host, ana };
}

const post = (room: string, path: string, body: unknown, player = "host") =>
  exports.default.fetch(`https://tickflare.test/relays/${room}/${path}?player=${player}`, { method: "POST", body: JSON.stringify(body) });
const refusal = async (response: Response | Promise<Response>) => {
  const { status, ...rest } = { status: (await response).status, ...((await (await response).json()) as { error: string }) };
  return `${status} ${rest.error}`;
};

beforeEach(() => {
  requests = [];
  failures = 0;
  loseAnswer = false;
  beforeCompleting = undefined;
  WorkerSocket.all = [];
  vi.stubGlobal("WebSocket", Object.assign(WorkerSocket, { OPEN: 1 }));
  vi.stubGlobal("fetch", anyFetch);
});
afterEach(() => {
  for (const client of clients.splice(0)) client.close();
  vi.unstubAllGlobals();
});

describe("saves of a relay room", () => {
  it("go from the host to the bucket, and from there to anyone in the room", async () => {
    const { room, host, ana } = await world();
    expect(ana.view!.save).toBe(null);
    expect(await ana.load()).toBeUndefined();

    const file = new TextEncoder().encode("a world");
    const save = await host.save(file);
    expect(save).toMatchObject({ size: 7, by: "host" });
    expect(save.sha256).toMatch(/^[0-9a-f]{64}$/);
    await until(() => ana.view!.save?.id === save.id, "the news");
    const loaded = await ana.load();
    expect(loaded!.save).toEqual(save);
    expect(new TextDecoder().decode(loaded!.data)).toBe("a world");
    expect(requests).toEqual(["PUT 1", "GET"]);
    expect((await env.REPLAYS.list({ prefix: `saves/${room}/` })).objects.map(({ key }) => key)).toEqual([`saves/${room}/${save.id}`]);
  });

  it("are sent in parts, and a part that fails is sent again", async () => {
    const { host, ana } = await world();
    const file = new Uint8Array(33 * MIB);
    for (let at = 0; at < file.length; at += 65_521) file[at] = at;
    failures = 1;
    await host.save(new Blob([file]));
    expect([...requests].sort()).toEqual(["PUT 1", "PUT 1", "PUT 2", "PUT 3"]);
    // Its hash is compared by the client, so this says that every byte is where it was.
    expect((await ana.load())!.data.byteLength).toBe(file.length);
  });

  it("are kept to the latest few", async () => {
    const { room, host, ana } = await world();
    const saves: SaveInfo[] = [];
    for (const byte of [1, 2, 3]) saves.push(await host.save(new Uint8Array([byte])));
    expect([...(await ana.load(saves[1]!.id))!.data]).toEqual([2]);
    expect(await ana.load(saves[0]!.id)).toBeUndefined();
    await vi.waitFor(async () => expect((await env.REPLAYS.list({ prefix: `saves/${room}/` })).objects.length).toBe(2));
    const listed = await exports.default.fetch(`https://tickflare.test/relays/${room}/saves?player=ana`);
    expect(await listed.json()).toEqual({ saves: [saves[2], saves[1]] });
  });

  it("are the host's to send, until the end", async () => {
    const { room, host, ana } = await world();
    await expect(ana.save(new Uint8Array(1))).rejects.toMatchObject({ reason: "not_host" });
    beforeCompleting = () => host.giveHost("ana");
    await expect(host.save(new Uint8Array(1))).rejects.toMatchObject({ reason: "not_host" });
    expect(ana.view!.save).toBe(null);
    // Also where the role has come back since: another has had the world meanwhile.
    beforeCompleting = undefined;
    const started = (await (await post(room, "saves", { size: 1 }, "ana")).json()) as { id: string };
    await ana.giveHost("host");
    await until(() => host.hosting, "the role");
    await host.giveHost("ana");
    expect(await refusal(post(room, `saves/${started.id}`, { parts: ["x"] }, "ana"))).toBe("404 no_such_upload");
  });

  it("are not taken if they are not what was said", async () => {
    const { room, host } = await world();
    expect(await refusal(post(room, "saves", {}))).toBe("400 invalid_size");
    expect(await refusal(post(room, "saves", { size: 41 * MIB }))).toBe("413 too_large");
    expect(await refusal(post(room, "saves", { size: 1, sha256: "ABC" }))).toBe("400 invalid_sha256");
    expect(await refusal(exports.default.fetch(`https://tickflare.test/relays/${room}/saves?player=host`, { method: "PUT" }))).toBe(
      "405 method_not_allowed",
    );

    const start = async () => (await (await post(room, "saves", { size: 5 })).json()) as { id: string; parts: string[] };
    const none = await start();
    expect(await refusal(post(room, `saves/${none.id}`, { parts: [] }))).toBe("400 invalid_parts");
    expect(await refusal(post(room, `saves/${none.id}`, { parts: ["nothing-sent"] }))).toBe("409 incomplete");
    const short = await start();
    const sent = await anyFetch(short.parts[0]!, { method: "PUT", body: "four" });
    expect(await refusal(post(room, `saves/${short.id}`, { parts: [sent.headers.get("ETag")] }))).toBe("400 wrong_size");
    expect((await env.REPLAYS.list({ prefix: `saves/${room}/` })).objects).toEqual([]);
    expect(host.view!.save).toBe(null);
  });

  it("are complete once, however often that is asked", async () => {
    const { room } = await world();
    const start = (await (await post(room, "saves", { size: 4 })).json()) as { id: string; parts: string[] };
    const sent = await anyFetch(start.parts[0]!, { method: "PUT", body: "four" });
    const complete = () => post(room, `saves/${start.id}`, { parts: [sent.headers.get("ETag")] });
    const answers = await Promise.all([complete(), complete()]);
    answers.push(await complete());
    const ids = await Promise.all(answers.map(async (answer) => ((await answer.json()) as { save: SaveInfo }).save?.id));
    expect(ids).toEqual([start.id, start.id, start.id]);
    expect(await env.REPLAYS.head(`saves/${room}/${start.id}`)).not.toBe(null);
  });

  it("are complete also if the room's answer is lost", async () => {
    const { host, ana } = await world();
    loseAnswer = true;
    const save = await host.save(new Uint8Array(3));
    expect(loseAnswer).toBe(false);
    expect((await ana.load())!.save).toEqual(save);
  });

  it("leave nothing behind when one is given up, whether R2 had all of it or not", async () => {
    const { room, host } = await world();
    const start = (await (await post(room, "saves", { size: 4 })).json()) as { id: string; parts: string[] };
    const sent = await anyFetch(start.parts[0]!, { method: "PUT", body: "four" });
    // Completed behind the room's back, as if it had died before it could note so.
    const url = new URL(start.parts[0]!);
    const key = `saves/${room}/${start.id}`;
    const etag = sent.headers.get("ETag")!.replaceAll('"', "");
    await env.REPLAYS.resumeMultipartUpload(key, url.searchParams.get("uploadId")!).complete([{ partNumber: 1, etag }]);
    const save = await host.save(new Uint8Array(1));
    await vi.waitFor(async () =>
      expect((await env.REPLAYS.list({ prefix: `saves/${room}/` })).objects.map((object) => object.key)).toEqual([`saves/${room}/${save.id}`]),
    );
  });

  it("are for those the room has let in", async () => {
    const { room, host } = await world();
    await host.save(new Uint8Array(1));
    const get = (path: string) => exports.default.fetch(`https://tickflare.test/relays/${room}/${path}?player=eve`);
    expect(await refusal(get("saves/latest"))).toBe("403 no_seat");
    expect(await refusal(get("saves"))).toBe("403 no_seat");
  });

  it("are told apart from a file that was damaged", async () => {
    const { room, host, ana } = await world();
    const save = await host.save(new Uint8Array([1, 2, 3]));
    await env.REPLAYS.put(`saves/${room}/${save.id}`, new Uint8Array([1, 2, 4]));
    await expect(ana.load()).rejects.toMatchObject({ reason: "damaged" });
  });

  it("leave the room's own requests alone, and need a bucket", async () => {
    const { room } = await world();
    for (const path of [`${room}/how`, `${room}/mine/saves`, "saves/how"]) {
      const answer = await exports.default.fetch(`https://tickflare.test/relays/${path}?player=ana`);
      expect(await answer.json(), path).toHaveProperty("changes");
    }
    const host = join("saves", "host");
    await until(() => host.hosting, "the host of a room with an awkward name");
    const save = await host.save(new Uint8Array(1));
    expect((await host.load())!.save).toEqual(save);
    expect((await exports.default.fetch(`https://tickflare.test/calmrelays/${room}/saves?player=ana`)).status).toBe(404);
  });
});

describe("signed URLs", () => {
  it("are what another implementation signs", async () => {
    const signer = new ObjectSigner(
      {
        bucket: env.REPLAYS,
        bucketName: "my-saves",
        endpoint: "https://0123456789abcdef.r2.cloudflarestorage.com",
        accessKeyId: "AKIDEXAMPLE",
        secretAccessKey: "wJalrXUtnFEMI/K7MDENG+bPxRfiCYEXAMPLEKEY",
      },
      3600,
      new Date("2026-12-22T01:02:03.456Z"),
    );
    const signature = (url: string) => new URL(url).searchParams.get("X-Amz-Signature");
    expect(signature(await signer.download("saves/room-1/a (b)*.zip"))).toBe("51f626a9e5ec243bbd6b0106c9f29886f401e7947b818e5933ef6950347ad734");
    expect(signature(await signer.uploadPart("saves/room-1/x", "AB+c/d=~", 2, 1234))).toBe("604662aaa1affb718f25091dfe52bfc85557fc37c9c41b4c330f1a1d35a80d25");
    expect(signer.expires).toBe(Date.parse("2026-12-22T02:02:03.456Z"));
  });

  it("are few enough for a file of any size", () => {
    expect(partBytesFor(1)).toBe(16 * MIB);
    const large = 200 * 1024 * MIB;
    expect(Math.ceil(large / partBytesFor(large))).toBeLessThanOrEqual(1_000);
  });
});
