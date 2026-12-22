---
description: "Tickflare next to Colyseus, PartyServer, Tikron and a plain Durable Object: what sets each apart, and when to pick something else."
---

# Tickflare compared with Colyseus, PartyServer and others

Tickflare is one of several ways to build a multiplayer game in TypeScript. This page says what sets it apart and, as plainly, when to pick something else. What it says about other projects is from their own documentation, read in December 2026; the [sources](#sources) are at the end. If something here is wrong or out of date, [open an issue](https://github.com/Giamme/tickflare/issues).

## The short version

| If you want... | Look at |
| --- | --- |
| Rooms with rules, seats, hidden information and saving, and no servers to run | Tickflare |
| The most established framework, the most engine SDKs, or to run on your own servers | [Colyseus](https://colyseus.io/) |
| WebSockets on Durable Objects for something that is not a game: chat, cursors, collaboration | [PartyServer](https://github.com/cloudflare/partykit) |
| UDP and rollback for a shooter or a fighting game | An engine's own netcode, or a service such as [Photon](https://www.photonengine.com/) |
| Full control, and time to build the rest | A plain [Durable Object](https://developers.cloudflare.com/durable-objects/) |

## Colyseus

Colyseus is a Node.js framework with rooms, state sync, matchmaking and client prediction. It is much older than Tickflare, has a large community, and has SDKs for engines Tickflare has no client for, among them GameMaker, Defold, Construct and Haxe.

The difference is where rooms live:

| | Tickflare | Colyseus |
| --- | --- | --- |
| Runs on | Cloudflare, in your own account | A Node.js or Bun server you run, or Colyseus Cloud |
| More rooms than one process holds | Nothing to do: each room is its own object | More processes, with Redis and a load balancer in front |
| A room nobody is playing in | Sleeps, with its state saved, at no cost | Disposed of when the last player leaves, unless you turn that off |
| When a server restarts | The room picks up its saved state, seats and timers, and players reconnect | Restoring rooms is a development feature (`devMode`), not one for production |
| Where a room is | Near the player who opened it, or where the matchmaker puts it | Where your servers are |
| Bill | By the time rooms are awake | By the server |
| State | Plain objects | Schema classes, sent in a binary format |
| Lockstep | Built in, with snapshots and desync detection | Not a mode of its own; prediction with rollback is built in |
| Transport | WebSocket | WebSocket, WebTransport |
| Clients | TypeScript, Godot, Unity; Java and C++ for [relay rooms](./relay) | TypeScript, Unity, Godot, GameMaker, Defold, Construct, Haxe and more |

**Pick Colyseus** if you want its maturity and its community, need one of its SDKs, or keep many rooms running around the clock, where [a rented server costs less](./costs#when-a-server-is-cheaper). **Pick Tickflare** if you would rather not run servers, if your matches start and stop, or if players take their turns over hours or days.

## PartyServer and PartyKit

PartyServer, from Cloudflare, makes a Durable Object easier to use with WebSockets: hooks for connections and messages, broadcasting, routing, hibernation, and a client that reconnects. It is a good base for anything real-time, and it leaves what a message means to you.

Tickflare starts where that ends. A room knows about players and seats, not only connections. A command is checked, applied, saved and only then sent, or refused and rolled back. Each player gets a patch of what they are allowed to see. There is a tick loop, matchmaking, accounts and match results.

**Pick PartyServer** for chat, presence, shared documents, or a game so small that broadcasting messages is all it needs.

## Tikron

Tikron is another framework for games on Durable Objects, with a room class for each genre, video, voice and data between browsers over WebRTC, and hosted leaderboards. It overlaps with Tickflare more than anything else here. Two differences to weigh: its licence is source-available, where Tickflare is MIT, and its rooms save their state at intervals, five seconds unless you ask for more, where a Tickflare room in event mode saves every change before anyone hears about it. (While ticking, both save every few seconds.)

## A plain Durable Object

Everything Tickflare does, you can write on a Durable Object yourself, and for a small game that is a fine way to learn how they work. What tends to take the time is not the first version. It is the player who reloads in the middle of a move, the command that arrives twice after a dropped connection, the timer that has to survive a deploy, the patch for one player's view, the room that stays awake and is billed for it. Those are what Tickflare's [tests](https://github.com/Giamme/tickflare/tree/main/test) are about.

A Tickflare room is still a Durable Object in your Worker, with your bindings, so nothing is out of reach.

## What Tickflare does not have

- **Years of use.** It was first released in November 2026 and has not reached 1.0: the API will still change, and you would be among the first to build on it.
- **UDP.** Durable Objects speak WebSockets, so there is no unreliable transport and no rollback netcode.
- **A way off Cloudflare.** Rooms are Durable Objects. Your rules are plain TypeScript, but the rest would need another home.
- **Clients for other engines** than Godot and Unity. [Relay rooms](./relay), for mods and games that a player hosts, also have [clients in Java and C++](./native-clients). The [protocol](../reference/protocol) is written down for those who want to write another.

[Limits](./limits) has the rest, with measurements.

## Sources

- Colyseus: [documentation](https://docs.colyseus.io/), [scalability](https://docs.colyseus.io/scalability), [development mode](https://docs.colyseus.io/server/devmode), [client prediction](https://docs.colyseus.io/netcode/client-prediction)
- PartyServer: [repository](https://github.com/cloudflare/partykit), [package](https://www.npmjs.com/package/partyserver)
- Tikron: [notes for coding agents](https://github.com/ONOFFERDEV/tikron-platform/blob/HEAD/AGENTS.md)
