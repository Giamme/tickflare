# Clients in other languages

A mod is written in the language of its game: Java for Minecraft, C++ for many others. For [relay rooms](./relay) there is a client in each of the two. Every other language needs a WebSocket and a JSON parser, and this page says what to do with them.

| | Java | C++ |
| --- | --- | --- |
| Needs | Java 17, and nothing else | C++17. A WebSocket of yours, or libwebsockets 4 |
| Install | Copy [`clients/java/src`](https://github.com/Giamme/tickflare/tree/main/clients/java) into your project | Copy the headers from [`clients/cpp`](https://github.com/Giamme/tickflare/tree/main/clients/cpp) into your project |
| The room | `RelayClient` | `RelaySession`, and `RelayClient` over libwebsockets |
| Threads | Its own. It calls you from one thread | None. You call `poll()` once per frame |
| Saves | `save(Path)` and `load(Path)` | Not in it: [four HTTP requests](../reference/protocol#saves) |
| Tested | On Java 21, compiled for 17, against a real room in CI | With libwebsockets 4.3, against a real room in CI |

Both do what the browser's `RelayClient` does: they connect, tell you who the host is and which lines are open, pass packets, put several in a frame if you give them a `batchMs`, and reconnect with a new token. Neither has been used in a game yet.

They are for relay rooms only. A game that uses the state of an ordinary [`Room`](./rooms) in another language has the [Godot and Unity clients](./engines) to start from.

## Java

```java
RelayClient relay = new RelayClient(
    URI.create("wss://my-mod.example/worlds/" + world),
    room -> fetchToken(room), // called again for every attempt to connect
    15,                       // batchMs
    new RelayClient.Listener() {
        @Override public void onHost(String host, boolean running) {
            game.execute(() -> hostChanged(host, running));
        }
        @Override public void onLink(String player) {
            game.execute(() -> accept(player));
        }
        @Override public void onUnlink(String player) {
            game.execute(() -> drop(player));
        }
        @Override public void onPacket(String from, ByteBuffer packet) {
            game.execute(() -> receive(from, packet));
        }
    });

relay.send(bytes);          // a player, to the host
relay.send(bytes, player);  // the host, to one of them
relay.setRunning(true);     // the host: the game is up
relay.save(worldFile);      // the host: a CompletableFuture<Save>
relay.close();
```

The listener is called on the client's thread, in order. Hand what it hears to the game's thread, as above, and do not wait for one of the client's futures there: that thread is the one that completes them.

Save a file that the game is not writing to, such as a copy or an export. If it changes during the upload, `save` fails with `file_changed`, and the save before it stays the latest.

`queuedBytes()` says how much waits to go out. If it keeps growing, the player's connection is slower than the game: send less.

## C++

With libwebsockets:

```cpp
#include "tickflare_relay_lws.hpp"

tickflare::RelayEvents events;
events.on_host = [&](const std::string& host, bool running) { host_changed(host, running); };
events.on_link = [&](const std::string& player) { accept(player); };
events.on_unlink = [&](const std::string& player) { drop(player); };
events.on_packet = [&](const std::string& from, const std::uint8_t* data, std::size_t size) {
    receive(from, data, size);
};

tickflare::RelayClient relay("wss://my-mod.example/worlds/" + world, fetch_token, events, 15);

// Every frame. All events come from inside it.
relay.poll();

relay.session().send(data, size);          // a player, to the host
relay.session().send(data, size, player);  // the host, to one of them
relay.session().set_running(true);         // the host: the game is up
```

`fetch_token(room)` is called before every attempt to connect, inside `poll()`, so have the token ready rather than wait for it there. `room` is the id of the room, which is another one after the room has [moved](./worlds) the player.

It is tested on Linux only, with GCC. The header for libwebsockets has code for Windows that nobody has compiled yet.

### With another WebSocket

`tickflare_relay.hpp` has the whole protocol and no connection. It throws nothing and needs no RTTI. Make a `RelaySession` with three functions that send text, send bytes and close the connection, and call:

| When | Call |
| --- | --- |
| Before connecting | `relay_address(room, token)` for the address |
| It is open | `opened()` |
| A whole text message arrived | `received_text(message)` |
| A whole binary message arrived | `received_binary(data, size)` |
| It closed, or could not connect | `closed(code, reason)`, which says whether to connect again, when, and to which room |
| Every frame, after the above | `update(milliseconds)` |

All of it on one thread. In Unreal, `IWebSocket` has a member for each: `Send` for text and bytes, `Close`, `OnConnected`, `OnMessage`, `OnBinaryMessage`, `OnClosed` and `OnConnectionError`. We have not compiled it in Unreal yet; [tell us](https://github.com/Giamme/tickflare/issues) how it goes.

## Writing your own

For a relay room, in the order in which you need it. The [protocol](../reference/protocol) has the details.

1. **Connect** to `wss://<server>/worlds/<roomId>?v=5&token=<token>`. Get a fresh [token](./identity) for every attempt. The path is whatever your Worker routes to the room.
2. **Read `welcome`.** It is the first message, and has `you`, `players`, `seq` and `state`. In a relay room `state` is [the view](../reference/protocol#relay-rooms): who hosts, whether the game is up, and the number of every connection. If `state.relay` is not `1`, stop.
3. **Keep the view.** A `patch` [changes it](../reference/protocol#patches), and a `state` replaces it. If a patch's `from` is not the `seq` you have, connect again.
4. **Compare `links` with what it was.** A player whose number is new or has changed has a new line, and one whose number is gone has none. If your own number changed, or you connected again, all lines are new.
5. **Pass packets.** Four bytes in front of each: `a1`, `00`, and the number of the connection it is for, low byte first. What arrives has the number of the one it is from.
6. **Send commands** for the role of host, with an `id` that goes up, and wait for `ack` or `reject`.
7. **Send the text `ping`** every 25 seconds. If nothing at all has arrived by the next one, not even `pong`, the connection is dead: close it and connect again.
8. **Reconnect** when it closes, after a wait that doubles from a quarter of a second to five seconds, with some chance in it so that players do not all come back at once. The [close code](../reference/protocol#close-codes) says when not to: codes from 4000 to 4099 are final, except 4004, whose reason is the id of the room to connect to instead. An HTTP status from 400 to 499 instead of a connection is final too, except 408 and 429.

Things that went wrong while we wrote these two:

- **Address the host by the number of their connection**, not with `65535`. If the role passes on while a packet is on its way, `65535` takes it to the new host, in the middle of a stream that host never saw the start of.
- **Drop what you hold back for a line when the line goes**, if you batch, and send what you hold before a command. Otherwise packets for the old host arrive after the role has gone.
- **Send all that is waiting, not one message per frame of the game.** Many libraries send one message each time you ask them to do their work.
- **Read before you decide that a connection is dead.** A game that loads for half a minute has the answer to its last ping waiting.
- **Look the server up on another thread** if your library does not. Without a network, that alone can stop a game for seconds, at every attempt.
- **Give Java's `WebSocket` big-endian buffers.** With a `ByteBuffer` whose order is little-endian, `java.net.http` garbled messages of eight bytes and more on their way out, with Java 21. Write the frame in little-endian and set the order back before you send it.

### Testing it

[The test vectors](https://github.com/Giamme/tickflare/blob/main/test/vectors/relay.json) have frames as hex, with the number and the packets in each, and frames to refuse.

For a real room, use the Worker that our own clients are tested against:

```sh
git clone https://github.com/Giamme/tickflare && cd tickflare && npm install
npx wrangler dev --config clients/test-server/wrangler.jsonc --port 8787
```

Then connect to `ws://127.0.0.1:8787/worlds/any-name?v=5&player=ana`. It takes anyone's word for who they are. Its host has half a second to come back, a packet may have 100,000 bytes, and `/strict/any-name` ends a connection that sends more than 20 frames a second.
