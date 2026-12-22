# Relay rooms

A relay room runs no game. One of its players does, the **host**, on their own machine, and the room passes packets between the host and everyone else without reading them. The host needs no port forwarding, nobody rents a server, and everybody connects to the Cloudflare location near them.

**Pick it for** a mod that brings an existing game online, such as one for Minecraft: the game already has a multiplayer in which one player hosts, and all it lacks is a way to reach the others. Or for a game of your own whose simulation cannot run in a Worker.

**Do not pick it for** a game you can write as a [`Room`](./rooms). The host's machine decides everything here: the host can cheat, and the game stops when they go.

## The room

```ts
import { RelayRoom } from "tickflare";

export class World extends RelayRoom {
  protected override maxPlayers = 8;
  protected override seatTimeoutMs = 5 * 60_000;
}
```

That is a whole relay room. It is a `Room`, so the gateway, seats, `onJoin`, matchmaking and the rest work as in any other. Its own options:

| Option | Default | |
| --- | --- | --- |
| `maxPacketBytes` | 4 MiB | The longest packet it passes on. Cloudflare's own limit for a frame is 32 MiB |
| `maxBytesPerSecond` | 16 MiB | What one player may send in a second, and in one burst |
| `maxFramesPerSecond` | 1,000 | The same, in frames. See [fewer, larger frames](#fewer-larger-frames) |
| `hostGraceMs` | 30 seconds | How long the role waits for a host whose connection dropped |
| `hostSuccession` | `"next"` | Who hosts when nobody does: see [below](#when-the-host-goes) |
| `playersMayTalk` | `false` | Whether players may send to each other, and not only to the host |

Override `mayHost(player)` to say who may be the host, and `onHostChange(host, before)` to hear when it changes.

## The client

```ts
import { RelayClient } from "tickflare/client";

const relay = new RelayClient(`wss://${server}/worlds/${world}`, {
  token: () => fetchToken(),

  // The host changed, or whether the game is up did.
  async onHost(host, running) {
    if (relay.hosting && !running) {
      await game.startServer(); // from the latest save: see below
      await relay.setRunning(true).catch(() => {}); // Not connected: onHost comes again.
    } else if (!relay.hosting && running) {
      game.connect();
    }
  },

  // The line to another player opened, or is gone.
  onLink: (player) => relay.hosting && game.acceptPlayer(player),
  onUnlink: (player) => game.dropPlayer(player),

  onPacket: (bytes, from) => game.receive(from, bytes),
});

game.onSend = (bytes, player) => relay.send(bytes, player); // the host, to one player
game.onSend = (bytes) => relay.send(bytes); // a player, to the host
```

`send(packet, to)` takes a player's id; without `to`, the packet goes to the host. It returns false when there is no line to send on. `sendAll(packet)` sends to everyone else.

A mod is rarely written in TypeScript. The frames are four bytes and your packet, and [the protocol](../reference/protocol#relay-rooms) has all of it, with [test vectors](https://github.com/Giamme/tickflare/blob/main/test/vectors/relay.json).

### Lines

Between two players who are connected there is a **line**. Packets sent over it arrive complete and in order, as over a TCP connection, for as long as it lasts. When either end's connection drops, or is replaced by a newer one, the line is gone and what was on its way over it is lost: `onUnlink`, and when they are back, `onLink`. So treat a line as a connection of your game's: open one per line, and close it with the line.

The room never leaves a packet out of a line. One that is longer than `maxPacketBytes`, or that is over `maxBytesPerSecond` or `maxFramesPerSecond`, ends the sender's connection instead, with close code 4101. The client connects again by itself, over a new line.

### Fewer, larger frames

Cloudflare bills what players send by the frame, and a game may send hundreds of small packets a second. `batchMs: 15` holds packets back for up to 15 ms and sends those for the same player as one frame. The other end is handed them one by one, as they were sent. It adds up to that much delay.

It also keeps a busy host under `maxFramesPerSecond`: with `batchMs: 15`, a host with seven players sends fewer than 500 frames a second, however many packets are in them.

## The host

The first player to come who may host does. Everyone is told who it is, and that the game is not up yet; the host brings it up and calls `setRunning(true)`; the others connect their game when they hear.

### When the host goes

- **Their connection drops.** The game is no longer running, and the role waits for them for `hostGraceMs`. `relay.view.hostUntil` says until when, for a countdown. If they are back in time they are the host still, over new lines, and say again when the game is up.
- **They do not come back, or they leave.** With `hostSuccession = "next"` the role goes to whoever has been in the room longest, of those who are connected and may host. With `"wait"` it goes to nobody until someone asks with `relay.claimHost()`, which suits a world that only its owner or a few friends should run.
- **They hand it over.** `relay.giveHost(player)`, after saving the game.

**A new host starts the game again, from a save.** The world lives in the host's process, and a relay cannot move it: whatever happened since the last [save](#saves) is lost when a host vanishes. Save often, and always before `giveHost` or `leave`.

A host whose machine dies without closing the connection is noticed after two minutes without a sign of life (`silentAfterMs`), as long as somebody is still sending.

## Saves

A world that anyone may host has to be where the next host can get it. Give the room an R2 bucket, and the host uploads saves to it. The file goes straight to R2 and never through the room, so it may be large.

```ts
export class World extends RelayRoom<Env> {
  protected override saves = {
    bucket: this.env.SAVES,
    bucketName: "my-saves",
    endpoint: this.env.R2_ENDPOINT, // https://<ACCOUNT_ID>.r2.cloudflarestorage.com
    accessKeyId: this.env.R2_ACCESS_KEY_ID,
    secretAccessKey: this.env.R2_SECRET_ACCESS_KEY,
  };
}
```

```ts
// The host, every few minutes and before handing over or leaving:
await relay.save(await game.exportWorld()); // a Uint8Array or a Blob

// Whoever hosts next, before it starts the game:
const latest = await relay.load(); // { save, data }, or undefined if there is none yet
```

Both try a request that fails up to three times, and then reject with a `SaveFailed`, whose `reason` says why. A host that cannot load the save should say so rather than start an empty world.

- **Only the host can save.** An upload that is not complete when the role passes on is dropped, so an old host cannot replace the world of the new one.
- **Everyone with a seat in the room can download.** Someone whom `onJoin` or a full room turned away cannot.
- **`relay.view.save`** says who sent the latest one and when, and how long it is, to everyone and as soon as it is complete.
- **The file is checked.** The client compares the SHA-256 of what it downloads with what the host said it uploaded, and rejects with `damaged` if they differ.

| Option | Default | |
| --- | --- | --- |
| `keepSaves` | 3 | How many are kept. `relay.load(id)` gets an earlier one; `GET …/saves` lists them |
| `maxSaveBytes` | 1 GiB | The largest file |
| `saveUrlSeconds` | 1 hour | How long the URLs of an upload or a download work |

Override `onSave(save)` to hear of each.

### Setting up the bucket

1. Create it: `npx wrangler r2 bucket create my-saves`, and bind it as `SAVES`.
2. In the Cloudflare dashboard, under R2, create an API token with **Object Read & Write** for this bucket only. Store its two halves with `npx wrangler secret put R2_ACCESS_KEY_ID` and `R2_SECRET_ACCESS_KEY`.
3. If your client runs in a browser, give the bucket a [CORS policy](https://developers.cloudflare.com/r2/buckets/cors/) that allows `GET` and `PUT` from your site and exposes the `ETag` header. If that site is on another origin than your Worker, the Worker has to allow it too: connecting to a room needs no such permission, and asking it for a save does. Add `Access-Control-Allow-Origin` to what `routeToRoom` returns for a request that is not a WebSocket.

`wrangler dev` has a bucket of its own that speaks the same language. Give it a key of your choosing in the configuration, and the same key and `http://localhost:8787/cdn-cgi/local/r2/s3` as the endpoint in `.dev.vars`:

```jsonc
"r2_buckets": [
  {
    "binding": "SAVES",
    "bucket_name": "my-saves",
    "local_dev": {
      "experimental_s3_credentials": { "accessKeyId": "local", "secretAccessKey": "local-secret" }
    }
  }
]
```

The saves of a room that is deleted stay in the bucket, under `saves/<room id>/`. Delete them there when you delete a world.

## Who may play, and who may host

`authenticate` runs before the room is reached and may ask a database, so it is the place for a list of members. This keeps one in D1: whoever creates a world owns it, and an invite is a code that makes a member of whoever opens it.

<<< @/snippets/relay/worlds.ts

- **By link**: send friends `https://my-mod.example/join/<code>`. The code works until it is deleted.
- **By name**: with [accounts](./accounts) in the same database, the id behind a name is `SELECT id FROM tickflare_accounts WHERE name_key = ?`, with the name in lower case. Insert it as a member.
- **Who may host** is asked inside a hook, which cannot wait for a database. So the Worker tells the room when it changes, and the room keeps the list in its own storage.

## What it costs

The room is awake while packets go through it, about half a cent an hour, and asleep when they stop. Packets to players are free; packets from players are messages, billed at twenty to a request. Eight players who between them send 700 frames a second cost about two cents an hour for those, so an evening of four hours comes to about ten cents. [The estimator](./costs#your-own-numbers) has a relay in it.

Saves are stored in R2: 10 GB are free, and more is $0.015 per GB a month. Three saves of 100 MB each for a hundred worlds are 30 GB, or 30 cents. Downloads are free.

## Limits

- **TCP, not UDP.** One lost packet on a player's connection holds up the ones behind it. A game that was made for TCP, as Minecraft was, does not mind. One made for UDP, as Satisfactory was, brings its own way of making up for lost packets, which only gets in the way here: it can work, with stutter where the connection is poor.
- **Twice the way.** A packet goes from one player to the room and from there to the other. The room is created near the player who opens it first, usually the host.
- **The world is up only while someone hosts it.** A world that runs with nobody online needs a server.
- **A host cannot be changed without a restart** of the game from its latest save.
- **A slow player is not slowed down for.** The room holds what a connection cannot take yet in its memory, of which it has 128 MB. If your game sends in bulk, such as a world to a player who has just joined, wait for that player's game to answer now and then rather than sending all of it at once.
- **How many frames a second a room passes on has not been measured on Cloudflare.** With Wrangler's local runtime, a host and seven players who exchanged 700 a second of 200 bytes each lost none, and half of the packets were at the host and back within 17 ms. At about 2,000 a second the local runtime itself was the limit, for a bare Durable Object that only forwards frames as much as for a relay room. Past what a room can take, packets are not lost but late, and later the longer it lasts: `batchMs` is what to reach for.
- **Saves have been tried with Wrangler's local bucket**, where one of 100 MB went up and came back whole, **and not yet with R2 itself.** `RelayClient` holds the whole file in memory while it sends or fetches it.
- **It has run in the tests, and not yet under a real game.**
