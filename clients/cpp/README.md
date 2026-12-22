# Tickflare for C++

A client for [Tickflare](../../README.md)'s relay rooms, for mods and games in C++17.

A [relay room](https://tickflare.gridpaper.dev/guide/relay) passes packets between a player who hosts the game and everyone else. This client says who the host is and which players are connected, sends and receives packets, and reconnects. It does not read the state of other kinds of room, and has no saves: those are [plain HTTP requests](https://tickflare.gridpaper.dev/reference/protocol#saves).

| | |
| --- | --- |
| `tickflare_relay.hpp` | The protocol. No dependencies, no exceptions, no RTTI. You bring the WebSocket |
| `tickflare_relay_lws.hpp` | The same over [libwebsockets](https://libwebsockets.org) 4, ready to use |

Copy the headers that you need into your project. [How to use them](https://tickflare.gridpaper.dev/guide/native-clients#c) is in the guide.

`wss://` needs a libwebsockets with TLS and a list of certificate authorities. With OpenSSL on Linux both are there; elsewhere you may have to ship the list and name it in `SSL_CERT_FILE`.

## Tests

```sh
npx wrangler dev --config clients/test-server/wrangler.jsonc --port 8787   # in the repository, and leave it running

cd clients/cpp && mkdir -p out   # needs libwebsockets-dev
g++ -std=c++17 -Wall -Wextra -Werror -fsanitize=address,undefined -pthread -o out/client_test tests/client_test.cpp -lwebsockets
TICKFLARE_TEST_URL=ws://127.0.0.1:8787 ./out/client_test ../../test/vectors/relay.json
```

Without `TICKFLARE_TEST_URL` only the test vectors, the JSON parser and the session are checked.
