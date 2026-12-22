package dev.gridpaper.tickflare;

import java.io.IOException;
import java.io.RandomAccessFile;
import java.io.UncheckedIOException;
import java.net.URI;
import java.nio.ByteBuffer;
import java.nio.file.Files;
import java.nio.file.Path;
import java.util.ArrayList;
import java.util.Collections;
import java.util.HexFormat;
import java.util.List;
import java.util.Map;
import java.util.concurrent.CompletionException;
import java.util.concurrent.TimeUnit;
import java.util.concurrent.atomic.AtomicBoolean;
import java.util.function.BooleanSupplier;

/** The client against the test vectors and, on `TICKFLARE_TEST_URL`, a real room. */
public final class ClientTest {
    private static int checks;
    private static int failed;

    /** A client, and what it told. */
    private static final class Seen implements RelayClient.Listener {
        final List<String> log = Collections.synchronizedList(new ArrayList<>());
        final List<String> packets = Collections.synchronizedList(new ArrayList<>());
        final List<String> saves = Collections.synchronizedList(new ArrayList<>());
        volatile int code;
        RelayClient client;

        @Override
        public void onPacket(String from, ByteBuffer packet) {
            packets.add(from + ":" + (packet.remaining() > 32 ? "long " + packet.remaining() : hex(packet)));
        }

        @Override
        public void onLink(String player) {
            log.add("+" + player);
        }

        @Override
        public void onUnlink(String player) {
            log.add("-" + player);
        }

        @Override
        public void onHost(String host, boolean running) {
            log.add("host " + host + (running ? " up" : ""));
        }

        @Override
        public void onSave(RelayClient.Save save) {
            saves.add(save.id());
        }

        @Override
        public void onStatus(RelayClient.Status status, int code, String reason) {
            if (code != 0) this.code = code;
        }
    }

    public static void main(String[] args) throws Exception {
        vectors(Path.of(args[0]));
        json();
        String server = System.getenv("TICKFLARE_TEST_URL");
        if (server != null) {
            String world = server + "/worlds/java-" + System.currentTimeMillis();
            packets(world + "-a");
            batches(world + "-b");
            host(world + "-c");
            reconnects(world + "-d");
            closes(world + "-g");
            saves(world + "-e");
            endings(server, world + "-f");
        }
        System.out.println(checks + " checks, " + failed + " failed");
        System.exit(failed == 0 ? 0 : 1);
    }

    private static void vectors(Path file) throws Exception {
        Map<String, Object> vectors = Json.parseObject(Files.readString(file));
        for (Object one : (List<?>) vectors.get("frames")) {
            Map<?, ?> vector = (Map<?, ?>) one;
            int link = ((Number) vector.get("to")).intValue();
            List<byte[]> packets = new ArrayList<>();
            for (Object packet : (List<?>) vector.get("packets")) packets.add(HexFormat.of().parseHex((String) packet));
            ByteBuffer frame = RelayFrames.encode(link, packets);
            equal("a frame written", hex(frame), vector.get("frame"));
            RelayFrames.Frame read = RelayFrames.decode(ByteBuffer.wrap(HexFormat.of().parseHex((String) vector.get("frame"))));
            equal("a frame's number", read.link(), link);
            equal("a frame's packets", read.packets().stream().map(ClientTest::hex).toList(), vector.get("packets"));
        }
        for (Object broken : (List<?>) vectors.get("broken")) {
            boolean refused = false;
            try {
                RelayFrames.decode(ByteBuffer.wrap(HexFormat.of().parseHex((String) broken)));
            } catch (IllegalArgumentException expected) {
                refused = true;
            }
            check("refuses " + broken, refused);
        }
    }

    private static void json() {
        Object state = Json.parse("{\"a\":{\"x\":1,\"y\":[1,2,3,4]},\"b\":\"q\\\"\\u00e9\\n\",\"c\":true,\"d\":-1.5e2,\"e\":null}");
        Map<String, Object> next = Json.patched(state, Json.parseObject("{\"a\":{\"x\":[2],\"y\":[{\"1\":[9]},3],\"z\":[{\"n\":[]}]},\"c\":0,\"f\":{\"g\":[1]}}"));
        equal("a patch", next, Json.parse("{\"a\":{\"x\":2,\"y\":[1,9,3],\"z\":{\"n\":[]}},\"b\":\"q\\\"é\\n\",\"d\":-150,\"e\":null,\"f\":{\"g\":1}}"));
        equal("a quoted string", Json.parse(Json.quote("a\"b\\c\n\u0001é")), "a\"b\\c\n\u0001é");
        for (String wrong : List.of("", "{", "[1,]", "{\"a\"}", "tru", "1 2", "\"a")) {
            boolean refused = false;
            try {
                Json.parse(wrong);
            } catch (IllegalArgumentException expected) {
                refused = true;
            }
            check("refuses " + wrong, refused);
        }
    }

    private static void packets(String world) throws Exception {
        Seen host = join(world, "host", 0);
        until("the first is the host", () -> host.client.hosting());
        Seen ana = join(world, "ana", 0);
        until("a line at both ends", () -> host.log.contains("+ana") && ana.log.contains("+host"));
        check("sends to the host", ana.client.send(new byte[] {1, 2, 3}));
        until("the host hears it", () -> host.packets.equals(List.of("ana:010203")));
        check("sends to a player", host.client.send(new byte[0], "ana"));
        check("sends to everyone", host.client.sendAll(new byte[] {4}));
        host.client.send(new byte[90_000], "ana");
        until("in order, the long one too", () -> ana.packets.equals(List.of("host:", "host:04", "host:long 90000")));
        check("not to a stranger", !host.client.send(new byte[1], "nobody"));
        check("not to oneself", !host.client.send(new byte[1]));
        boolean refused = false;
        try {
            ana.client.send(new byte[100_001]);
        } catch (IllegalArgumentException expected) {
            refused = true;
        }
        check("not what is too long", refused);
        for (int i = 0; i < 500; i++) ana.client.send(new byte[] {(byte) i, (byte) (i >> 8)});
        until("many at once", () -> host.packets.size() == 501);
        equal("the last of many", host.packets.get(500), "ana:f301");
        until("nothing left waiting", () -> ana.client.queuedBytes() == 0 && host.client.queuedBytes() == 0);
        equal("players", ana.client.players().stream().map(RelayClient.Player::id).toList(), List.of("host", "ana"));
        ana.client.close();
        until("the host hears of a drop", () -> host.log.contains("-ana"));
        host.client.close();
    }

    private static void batches(String world) throws Exception {
        Seen host = join(world, "host", 15);
        until("a host", () -> host.client.hosting());
        Seen ana = join(world, "ana", 15);
        Seen ben = join(world, "ben", 15);
        until("two lines", () -> host.log.contains("+ana") && host.log.contains("+ben") && ben.log.contains("+host") && ana.log.contains("+host"));
        byte[] buffer = {1};
        host.client.send(buffer, "ana");
        buffer[0] = 2;
        host.client.send(buffer, "ana");
        host.client.send(new byte[] {9}, "ben");
        host.client.sendAll(new byte[] {3});
        host.client.send(new byte[] {4}, "ana");
        until("batched packets in order", () -> ana.packets.equals(List.of("host:01", "host:02", "host:03", "host:04")));
        equal("and to the other", ben.packets, List.of("host:09", "host:03"));
        host.client.send(new byte[] {5}, "ana");
        host.client.close();
        until("what was held back goes out before the end", () -> ana.packets.size() == 5);
        ana.client.close();
        ben.client.close();
    }

    private static void host(String world) throws Exception {
        Seen host = join(world, "host", 0);
        until("a host", () -> host.client.hosting());
        Seen ana = join(world, "ana", 0);
        until("a guest", () -> ana.log.contains("+host"));
        host.client.setRunning(true).get(5, TimeUnit.SECONDS);
        until("the game is up", () -> ana.client.running());
        equal("only the host says so", reason(ana.client.setRunning(false)), "not_host");
        equal("the role is taken", reason(ana.client.claimHost()), "host_taken");
        host.client.giveHost("ana").get(5, TimeUnit.SECONDS);
        until("handed over", () -> ana.client.hosting() && !ana.client.running());
        ana.client.leave().get(5, TimeUnit.SECONDS);
        until("passed on when they leave", () -> host.client.hosting());
        until("who left is out", () -> ana.client.status() == RelayClient.Status.CLOSED && ana.code == 4003);
        host.client.close();
        until("closed", () -> host.client.status() == RelayClient.Status.CLOSED);
        equal("nothing to ask then", reason(host.client.claimHost()), "not_connected");
    }

    private static void reconnects(String world) throws Exception {
        Seen host = join(world, "host", 0);
        until("a host", () -> host.client.hosting());
        Seen ana = join(world, "ana", 0);
        until("a guest", () -> ana.log.contains("+host") && host.log.contains("+ana"));
        host.log.clear();
        ana.log.clear();
        // A frame that is no relay frame: the room ends the connection, as it does one that floods it.
        ana.client.sendRaw(ByteBuffer.wrap(new byte[] {1, 2, 3, 4}));
        until("back again", () -> ana.log.equals(List.of("-host", "host null", "+host", "host host")));
        equal("why", ana.code, 4101);
        until("over a new line", () -> host.log.equals(List.of("-ana", "+ana")));
        ana.client.send(new byte[] {7});
        until("that works", () -> host.packets.equals(List.of("ana:07")));
        host.client.close();
        ana.client.close();
    }

    private static void saves(String world) throws Exception {
        Seen host = join(world, "host", 0);
        until("a host", () -> host.client.hosting());
        Seen ana = join(world, "ana", 0);
        until("a guest", () -> ana.log.contains("+host"));
        Path dir = Files.createTempDirectory("tickflare");
        Path from = dir.resolve("world.zip");
        Path to = dir.resolve("copy.zip");
        check("nothing saved yet", ana.client.load(to).get(10, TimeUnit.SECONDS).isEmpty());
        byte[] file = new byte[20 * 1024 * 1024];
        for (int i = 0; i < file.length; i += 1021) file[i] = (byte) i;
        Files.write(from, file);
        equal("only the host saves", reason(ana.client.save(from)), "not_host");
        RelayClient.Save save = host.client.save(from).get(30, TimeUnit.SECONDS);
        equal("its size", save.size(), (long) file.length);
        until("everyone hears of it", () -> save.equals(ana.client.latestSave()));
        equal("and can load it", ana.client.load(to).get(30, TimeUnit.SECONDS).orElseThrow(), save);
        equal("whole", Files.mismatch(from, to), -1L);
        try (var left = Files.list(dir)) {
            equal("nothing left over", left.count(), 2L);
        }
        // What an earlier download left behind, and another one at the same time.
        Files.write(dir.resolve("copy.zip.part"), new byte[file.length + 10]);
        var one = ana.client.load(to);
        var other = ana.client.load(save.id(), to);
        equal("again", one.get(30, TimeUnit.SECONDS).orElseThrow(), save);
        equal("and twice at once", other.get(30, TimeUnit.SECONDS).orElseThrow(), save);
        until("told of it once", () -> ana.saves.equals(List.of(save.id())));
        ana.client.sendRaw(ByteBuffer.wrap(new byte[] {1, 2, 3, 4}));
        until("back again", () -> ana.code == 4101 && save.equals(ana.client.latestSave()));
        equal("still told once", ana.saves, List.of(save.id()));

        // A game that goes on writing.
        AtomicBoolean writing = new AtomicBoolean(true);
        Thread game = new Thread(() -> {
            try (var out = new RandomAccessFile(from.toFile(), "rw")) {
                for (int i = 0; writing.get(); i++) {
                    out.seek(file.length - 4);
                    out.writeInt(i);
                }
            } catch (IOException failed) {
                throw new UncheckedIOException(failed);
            }
        });
        game.start();
        equal("a file that changes", reason(host.client.save(from)), "file_changed");
        writing.set(false);
        game.join();
        equal("does not become the latest", ana.client.latestSave(), save);
        host.client.close();
        ana.client.close();
    }

    /** Nothing of a client is left once it is closed, also while others go on sending to it. */
    private static void closes(String world) throws Exception {
        Seen host = join(world, "host", 0);
        until("a host", () -> host.client.hosting());
        for (int i = 0; i < 3; i++) {
            Seen ana = join(world, "ana", 0);
            until("a guest", () -> ana.log.contains("+host") && host.log.contains("+ana"));
            for (int j = 0; j < 50; j++) host.client.send(new byte[1_000], "ana");
            for (int j = 0; j < 50; j++) ana.client.send(new byte[1_000]);
            ana.client.close();
            until("the room hears of it", () -> host.log.contains("-ana"));
            equal("all that was sent arrives", host.packets.size(), 50);
            host.packets.clear();
            host.log.clear();
        }
        host.client.close();
        until("their threads end", () -> Thread.getAllStackTraces().keySet().stream().noneMatch(thread -> thread.getName().equals("tickflare-relay")));
    }

    private static void endings(String server, String world) throws Exception {
        Seen first = join(world, "ana", 0);
        until("in", () -> first.client.status() == RelayClient.Status.OPEN);
        Seen second = join(world, "ana", 0);
        until("replaced by a newer one", () -> first.client.status() == RelayClient.Status.CLOSED && first.code == 4000);
        second.client.close();

        Seen nobody = new Seen();
        nobody.client = new RelayClient(URI.create(world), null, 0, nobody);
        until("turned away", () -> nobody.client.status() == RelayClient.Status.CLOSED && nobody.code == 401);

        Seen elsewhere = new Seen();
        elsewhere.client = new RelayClient(URI.create(server + "/ticks/java?player=ana"), null, 0, elsewhere);
        until("not a relay room", () -> elsewhere.client.status() == RelayClient.Status.CLOSED && elsewhere.code == 1002);

        Seen lost = new Seen();
        lost.client = new RelayClient(URI.create("ws://127.0.0.1:9/worlds/x"), null, 0, lost);
        until("keeps trying where nobody answers", () -> lost.client.status() == RelayClient.Status.RECONNECTING);
        lost.client.close();
        until("until it is closed", () -> lost.client.status() == RelayClient.Status.CLOSED);
    }

    private static Seen join(String world, String player, long batchMs) {
        Seen seen = new Seen();
        // The token goes into the address; the test server looks at the player's name only.
        seen.client = new RelayClient(URI.create(world + "?player=" + player), room -> "a token/" + player + room, batchMs, seen);
        return seen;
    }

    private static String reason(java.util.concurrent.CompletableFuture<?> asked) {
        try {
            asked.orTimeout(10, TimeUnit.SECONDS).join();
            return "done";
        } catch (CompletionException refused) {
            return refused.getCause() instanceof RelayException why ? why.reason() : String.valueOf(refused.getCause());
        }
    }

    private static String hex(ByteBuffer data) {
        byte[] bytes = new byte[data.remaining()];
        data.duplicate().get(bytes);
        return HexFormat.of().formatHex(bytes);
    }

    private static void until(String what, BooleanSupplier done) throws InterruptedException {
        long give = System.nanoTime() + TimeUnit.SECONDS.toNanos(10);
        while (!done.getAsBoolean() && System.nanoTime() < give) Thread.sleep(5);
        check(what, done.getAsBoolean());
    }

    private static void equal(String what, Object got, Object expected) {
        if (!got.equals(expected)) System.out.println("  got " + got + ", expected " + expected);
        check(what, got.equals(expected));
    }

    private static void check(String what, boolean ok) {
        checks++;
        if (ok) return;
        failed++;
        System.out.println("FAILED: " + what);
    }
}
