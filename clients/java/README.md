# Tickflare for Java

A client for [Tickflare](../../README.md)'s relay rooms, for mods and games in Java 17 and later. It has no dependencies.

A [relay room](https://tickflare.gridpaper.dev/guide/relay) passes packets between a player who hosts the game and everyone else. This client connects to one, says who the host is and which players are connected, sends and receives packets, reconnects, and uploads and downloads saves of the world. It does not read the state of other kinds of room.

Copy `src` into your project. [How to use it](https://tickflare.gridpaper.dev/guide/native-clients#java) is in the guide; the methods are documented in `RelayClient.java`.

## Tests

```sh
npx wrangler dev --config clients/test-server/wrangler.jsonc --port 8787   # in the repository, and leave it running

cd clients/java
javac --release 17 -Xlint:all -Werror -d out $(find src tests -name '*.java')
TICKFLARE_TEST_URL=ws://127.0.0.1:8787 java -cp out dev.gridpaper.tickflare.ClientTest ../../test/vectors/relay.json
```

Without `TICKFLARE_TEST_URL` only the test vectors and the JSON parser are checked.
