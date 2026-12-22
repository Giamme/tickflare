package dev.gridpaper.tickflare;

import java.net.URI;
import java.net.URLEncoder;
import java.net.http.HttpClient;
import java.net.http.WebSocket;
import java.net.http.WebSocketHandshakeException;
import java.nio.ByteBuffer;
import java.nio.charset.StandardCharsets;
import java.nio.file.Path;
import java.time.Duration;
import java.util.ArrayDeque;
import java.util.ArrayList;
import java.util.Collections;
import java.util.HashMap;
import java.util.LinkedHashMap;
import java.util.List;
import java.util.Map;
import java.util.Objects;
import java.util.Optional;
import java.util.concurrent.CompletableFuture;
import java.util.concurrent.CompletionException;
import java.util.concurrent.CompletionStage;
import java.util.concurrent.Executors;
import java.util.concurrent.ScheduledExecutorService;
import java.util.concurrent.ScheduledFuture;
import java.util.concurrent.ThreadLocalRandom;
import java.util.concurrent.TimeUnit;
import java.util.concurrent.atomic.AtomicLong;
import java.util.function.Function;

/**
 * Plays in a Tickflare relay room: exchanges packets with the other players through it, and says
 * who the host is. It does what {@code RelayClient} of {@code tickflare/client} does.
 *
 * <p>Every method may be called from any thread. The listener is called from one thread of the
 * client's own, in order. Hand what it hears to your game's thread, and do not wait there for a
 * future of this client: it is that thread which completes it.
 */
public final class RelayClient implements AutoCloseable {
    /** What the client reports. */
    public interface Listener {
        /** A packet from another player. The buffer is yours to keep. */
        default void onPacket(String from, ByteBuffer packet) {}

        /** A line to another player is open. Whatever runs over it starts from the beginning. */
        default void onLink(String player) {}

        /** The line to another player is gone, and what was on its way over it is lost. */
        default void onUnlink(String player) {}

        /**
         * The host changed, or whether the game is up did. {@code host} is null while nobody is.
         * If it is this player ({@link RelayClient#hosting()}) and {@code running} is false, bring
         * the game up and call {@link RelayClient#setRunning}.
         */
        default void onHost(String host, boolean running) {}

        /** Someone joined, dropped, came back or left. */
        default void onPlayers(List<Player> players) {}

        /** The latest save is another one. */
        default void onSave(Save save) {}

        /**
         * Where the connection stands. With {@code RECONNECTING} and {@code CLOSED}, {@code code}
         * and {@code reason} say why: a close code of the protocol, or the HTTP status if the
         * server refused the connection. Otherwise 0 and an empty string.
         */
        default void onStatus(Status status, int code, String reason) {}
    }

    /** Where the connection stands. */
    public enum Status {
        /** The first attempt is under way. */
        CONNECTING,
        /** In the room. */
        OPEN,
        /** The connection dropped, and the client is trying to get it back. */
        RECONNECTING,
        /** Over: closed by you, or by the room for good. */
        CLOSED
    }

    /** Someone with a seat in the room. {@code name} is null if the server gave none. */
    public record Player(String id, String name, boolean connected) {}

    /** What the room knows of a save. {@code sha256} is null if the uploader gave none; {@code at} is in epoch milliseconds. */
    public record Save(String id, long size, String sha256, String by, long at) {
        static Save of(Object json) {
            if (!(json instanceof Map<?, ?> map)) return null;
            return new Save((String) map.get("id"), whole(map.get("size")), (String) map.get("sha256"), (String) map.get("by"), whole(map.get("at")));
        }
    }

    private static final System.Logger LOG = System.getLogger("tickflare");
    private static final int RELAY_VERSION = 1;
    private static final long PING_MS = 25_000;
    /** How long a client that is closed goes on sending what waits. */
    private static final long CLOSING_MS = 5_000;
    private static final long MOST_BACKOFF_MS = 5_000;

    /** What the room last said, and the connection it said it on. Replaced, never changed. */
    private record Lines(Connection on, String you, String host, boolean running, Map<String, Integer> links, int maxPacket, Save save) {}

    private final Listener listener;
    private final Function<String, String> token;
    private final long batchMs;
    private final HttpClient http = HttpClient.newBuilder().version(HttpClient.Version.HTTP_1_1).connectTimeout(Duration.ofSeconds(10)).build();
    /** Everything below that is not volatile belongs to this thread. */
    private final ScheduledExecutorService loop;
    private final AtomicLong queued = new AtomicLong();

    private volatile URI room;
    private volatile Lines lines;
    private volatile List<Player> players = List.of();
    private volatile Status status = Status.CONNECTING;

    private Connection connection;
    /** The last one, while it is being closed. */
    private Connection closing;
    private boolean stopped;
    private int attempt;
    private long nextId = 1;
    private final Map<Long, CompletableFuture<Void>> pending = new LinkedHashMap<>();
    private Object view;
    private long seq;
    /** The id of the save the listener last heard of. */
    private String toldSave;
    /** With batching: the packets held back, by the number of the line. Either only for everyone, or only for others. */
    private final Map<Integer, List<byte[]>> held = new LinkedHashMap<>();
    private final Map<Integer, Long> heldBytes = new HashMap<>();
    private ScheduledFuture<?> flushing;

    /**
     * Connects, and stays connected until {@link #close()}.
     *
     * @param room the room's address, such as {@code wss://my-mod.example/worlds/w1}
     * @param token called before every connection, and before every request about a save, for a
     *     join token that is good now, on a thread where it may take its time. It is handed the id
     *     of the room, which is another one once the room has moved this player. Null if the
     *     address has all it needs.
     * @param batchMs how long packets may be held back to go out as one frame, which costs less.
     *     10 to 20 suits most games; 0 sends each at once.
     */
    public RelayClient(URI room, Function<String, String> token, long batchMs, Listener listener) {
        this.room = Objects.requireNonNull(room);
        this.token = token;
        this.batchMs = batchMs;
        this.listener = Objects.requireNonNull(listener);
        loop = Executors.newSingleThreadScheduledExecutor(task -> {
            Thread thread = new Thread(task, "tickflare-relay");
            thread.setDaemon(true);
            return thread;
        });
        loop.execute(this::connect);
        loop.scheduleWithFixedDelay(guarded(this::ping), PING_MS, PING_MS, TimeUnit.MILLISECONDS);
    }

    /** Where the connection stands. */
    public Status status() {
        return status;
    }

    /** This player's id, as the server knows it, or null while not connected. */
    public String you() {
        Lines now = lines;
        return now == null ? null : now.you;
    }

    /** The host's id, or null while there is none or it is not known. */
    public String host() {
        Lines now = lines;
        return now == null ? null : now.host;
    }

    /** Whether this player is the host. */
    public boolean hosting() {
        Lines now = lines;
        return now != null && now.you.equals(now.host);
    }

    /** Whether the host has said that the game is up. */
    public boolean running() {
        Lines now = lines;
        return now != null && now.running;
    }

    /** Everyone with a seat in the room, in the order they joined. */
    public List<Player> players() {
        return players;
    }

    /** The latest save, or null while there is none or it is not known. */
    public Save latestSave() {
        Lines now = lines;
        return now == null ? null : now.save;
    }

    /** How many bytes wait to go out. If this grows, the connection is slower than the game: send less. */
    public long queuedBytes() {
        return queued.get();
    }

    /** Sends a packet to the host. See {@link #send(byte[], String)}. */
    public boolean send(byte[] packet) {
        Lines now = lines;
        return now != null && now.host != null && send(packet, now.host);
    }

    /**
     * Sends a packet to a player. False if there is no line to send it on: it is not kept. The
     * array may be used again as soon as this returns.
     *
     * @throws IllegalArgumentException if it is longer than the room passes on
     */
    public boolean send(byte[] packet, String player) {
        Lines now = lines;
        Integer link = now == null ? null : now.links.get(player);
        // By the number of the line, for the host too: if the role or the connection is another by
        // the time this arrives, the packet was not for that one.
        return link != null && !player.equals(now.you) && send(packet, link, now);
    }

    /** Sends a packet to everyone else who is connected when it arrives at the room. */
    public boolean sendAll(byte[] packet) {
        Lines now = lines;
        return now != null && send(packet, RelayFrames.EVERYONE, now);
    }

    private boolean send(byte[] packet, int link, Lines now) {
        if (packet.length > now.maxPacket) {
            throw new IllegalArgumentException("A packet of " + packet.length + " bytes: this room passes on " + now.maxPacket + " at most");
        }
        byte[] copy = packet.clone();
        queued.addAndGet(copy.length);
        return run(() -> {
            queued.addAndGet(-copy.length);
            // Meant for a connection that is no more: on the next one, every line starts over.
            if (connection != now.on || lines == null) return;
            if (batchMs <= 0) {
                connection.write(RelayFrames.encode(link, List.of(copy)));
                return;
            }
            // What goes to everyone and what goes to one of them stay in order: only one kind waits.
            if (!held.isEmpty() && held.containsKey(RelayFrames.EVERYONE) != (link == RelayFrames.EVERYONE)) flushHeld();
            if (heldBytes.getOrDefault(link, 0L) + copy.length + 4 > now.maxPacket) flushHeld();
            held.computeIfAbsent(link, key -> new ArrayList<>()).add(copy);
            heldBytes.merge(link, copy.length + 4L, Long::sum);
            if (flushing == null) flushing = loop.schedule(guarded(this::flushHeld), batchMs, TimeUnit.MILLISECONDS);
        });
    }

    /** With batching: sends what is held back, now. */
    public void flush() {
        run(this::flushHeld);
    }

    /** The host says whether the game is up. Fails with {@code not_host} for anyone else. */
    public CompletableFuture<Void> setRunning(boolean running) {
        return ask("{\"k\":\"running\",\"on\":" + running + "}");
    }

    /** Asks to be the host, while nobody is. Fails with {@code host_taken} or {@code may_not_host}. */
    public CompletableFuture<Void> claimHost() {
        return ask("{\"k\":\"host\"}");
    }

    /** The host hands the role to another player who is connected. Save the game first. */
    public CompletableFuture<Void> giveHost(String player) {
        return ask("{\"k\":\"give\",\"to\":" + Json.quote(player) + "}");
    }

    /** Gives up the seat, and with it the role of host. The connection is closed once the room has said yes. */
    public CompletableFuture<Void> leave() {
        return request(id -> "{\"t\":\"leave\",\"id\":" + id + "}");
    }

    /** The host uploads a save, straight to R2. A part that fails is sent again, twice. */
    public CompletableFuture<Save> save(Path file) {
        return CompletableFuture.supplyAsync(() -> new RelaySaves(http, this::http).upload(file), RelayClient::aside);
    }

    /**
     * Downloads the latest save into {@code file}, which is replaced once all of it has arrived and
     * is what was uploaded. Empty if there is none.
     */
    public CompletableFuture<Optional<Save>> load(Path file) {
        return load("latest", file);
    }

    /** The same for an earlier save that the room still keeps, by id. */
    public CompletableFuture<Optional<Save>> load(String id, Path file) {
        return CompletableFuture.supplyAsync(() -> new RelaySaves(http, this::http).download(id, file), RelayClient::aside);
    }

    /** Closes the connection for good, keeping the seat for as long as the room allows. */
    @Override
    public void close() {
        run(() -> {
            if (stopped) return;
            flushHeld();
            stop(1000, "client_closed", true);
        });
    }

    /** For tests: a frame as it is. */
    void sendRaw(ByteBuffer frame) {
        run(() -> connection.write(frame));
    }

    // On the loop from here on.

    /** One WebSocket, and what waits to go out on it. */
    private final class Connection implements WebSocket.Listener {
        private WebSocket socket;
        private final ArrayDeque<Object> outbox = new ArrayDeque<>();
        private boolean writing;
        private boolean unanswered;
        private final StringBuilder text = new StringBuilder();
        private final java.io.ByteArrayOutputStream binary = new java.io.ByteArrayOutputStream();

        void write(Object message) {
            if (message instanceof ByteBuffer frame) queued.addAndGet(frame.remaining());
            outbox.add(message);
            next();
        }

        /** The WebSocket takes one message at a time. */
        private void next() {
            if (writing || socket == null || outbox.isEmpty()) return;
            writing = true;
            Object message = outbox.remove();
            long size = message instanceof ByteBuffer frame ? frame.remaining() : 0;
            CompletableFuture<WebSocket> sent =
                    message instanceof ByteBuffer frame ? socket.sendBinary(frame, true) : socket.sendText((String) message, true);
            sent.whenComplete((done, failed) -> {
                queued.addAndGet(-size);
                run(() -> {
                    writing = false;
                    if (failed == null) next();
                    else lost(this, 1006, "send_failed");
                });
            });
        }

        /** Nothing more goes out: what waits is no longer counted. */
        void end() {
            for (Object message : outbox) if (message instanceof ByteBuffer frame) queued.addAndGet(-frame.remaining());
            outbox.clear();
        }

        // These are called from threads of the HTTP client, one at a time. The next message is asked
        // for when the last has been dealt with, so that a slow listener slows the sender down.

        @Override
        public CompletionStage<?> onText(WebSocket from, CharSequence data, boolean last) {
            text.append(data);
            if (!last) {
                from.request(1);
                return null;
            }
            String message = text.toString();
            text.setLength(0);
            handle(from, () -> onMessage(this, message));
            return null;
        }

        @Override
        public CompletionStage<?> onBinary(WebSocket from, ByteBuffer data, boolean last) {
            byte[] bytes = new byte[data.remaining()];
            data.get(bytes);
            if (last && binary.size() == 0) {
                handle(from, () -> onFrame(this, ByteBuffer.wrap(bytes)));
                return null;
            }
            binary.writeBytes(bytes);
            if (!last) {
                from.request(1);
                return null;
            }
            ByteBuffer whole = ByteBuffer.wrap(binary.toByteArray());
            binary.reset();
            handle(from, () -> onFrame(this, whole));
            return null;
        }

        private void handle(WebSocket from, Runnable task) {
            run(() -> {
                try {
                    unanswered = false;
                    if (connection == this) task.run();
                } finally {
                    from.request(1);
                }
            });
        }

        @Override
        public CompletionStage<?> onClose(WebSocket from, int code, String reason) {
            run(() -> lost(this, code, reason));
            return null;
        }

        @Override
        public void onError(WebSocket from, Throwable error) {
            run(() -> lost(this, 1006, String.valueOf(error.getMessage())));
        }
    }

    private void connect() {
        if (stopped) return;
        Connection next = new Connection();
        connection = next;
        URI at = room;
        CompletableFuture.supplyAsync(() -> address(at, idOf(at), "v=5"), RelayClient::aside)
                .thenCompose(uri -> http.newWebSocketBuilder().connectTimeout(Duration.ofSeconds(10)).buildAsync(uri, next))
                .whenComplete((socket, failed) -> {
                    boolean taken = run(() -> {
                        if (connection != next) {
                            if (socket != null) socket.abort();
                        } else if (failed == null) {
                            next.socket = socket;
                            next.next();
                        } else {
                            Throwable cause = failed instanceof CompletionException && failed.getCause() != null ? failed.getCause() : failed;
                            int answer = cause instanceof WebSocketHandshakeException refused ? refused.getResponse().statusCode() : 1006;
                            lost(next, answer, answer == 1006 ? String.valueOf(cause) : "refused");
                        }
                    });
                    if (!taken && socket != null) socket.abort();
                });
    }

    /** Runs what may take long on a thread of its own, and not on those that the game shares. */
    private static void aside(Runnable task) {
        Thread thread = new Thread(task, "tickflare-relay-aside");
        thread.setDaemon(true);
        thread.start();
    }

    /** The id of the room at {@code uri}: the end of its path. */
    private static String idOf(URI uri) {
        String path = uri.getPath().replaceFirst("/+$", "");
        return path.substring(path.lastIndexOf('/') + 1);
    }

    /** {@code uri} with a fresh token for {@code room}, if there is a source of them, and with {@code extra} in its query. */
    private URI address(URI uri, String room, String extra) {
        StringBuilder query = new StringBuilder();
        String own = uri.getRawQuery();
        if (own != null) {
            for (String part : own.split("&")) {
                if (part.isEmpty() || (token != null && part.startsWith("token="))) continue;
                query.append(query.length() == 0 ? "" : "&").append(part);
            }
        }
        if (token != null) {
            query.append(query.length() == 0 ? "" : "&").append("token=").append(URLEncoder.encode(token.apply(room), StandardCharsets.UTF_8));
        }
        if (extra != null) query.append(query.length() == 0 ? "" : "&").append(extra);
        String base = uri.toString().replaceFirst("[?#].*$", "").replaceFirst("/+$", "");
        return URI.create(query.length() == 0 ? base : base + "?" + query);
    }

    /** The address of something in the room for a plain HTTP request. */
    private URI http(String path) {
        URI now = room;
        String base = now.toString().replaceFirst("[?#].*$", "").replaceFirst("/+$", "").replaceFirst("^ws", "http") + "/" + path;
        return address(URI.create(now.getRawQuery() == null ? base : base + "?" + now.getRawQuery()), idOf(now), null);
    }

    /** The connection is over. Follows, tries again or stops. */
    private void lost(Connection which, int code, String reason) {
        if (closing == which) {
            loop.execute(this::finish);
            return;
        }
        if (connection != which || stopped) return;
        boolean moved = code == 4004 && !reason.isEmpty();
        if (moved) room = URI.create(room.toString().replaceFirst("/[^/?#]+/*(?=[?#]|$)", "/" + reason));
        // The room's own codes up to 4099 are final, and so is a server that refuses who this is.
        boolean over = (code >= 4000 && code < 4100 && !moved) || (code >= 400 && code < 500 && code != 408 && code != 429);
        if (over) {
            stop(code, reason, false);
            return;
        }
        which.end();
        if (which.socket != null) which.socket.abort();
        connection = null;
        forget();
        long backoff = Math.min(MOST_BACKOFF_MS, 250L << Math.min(attempt++, 10));
        loop.schedule(guarded(this::connect), moved ? 0 : backoff / 2 + ThreadLocalRandom.current().nextLong(backoff / 2), TimeUnit.MILLISECONDS);
        report(Status.RECONNECTING, code, reason);
    }

    private void stop(int code, String reason, boolean polite) {
        stopped = true;
        Connection last = connection;
        connection = null;
        closing = last;
        forget();
        report(Status.CLOSED, code, reason);
        if (polite && last != null && last.socket != null) {
            // After what was already on its way, but not forever: until the socket is gone, the room
            // counts this player as connected.
            loop.schedule(this::finish, CLOSING_MS, TimeUnit.MILLISECONDS);
            closeAfter(last);
        } else {
            loop.execute(this::finish);
        }
    }

    /** Says goodbye once all is sent. The room's answer to it, or that the connection broke, ends in {@link #finish}. */
    private void closeAfter(Connection last) {
        if (last.writing || !last.outbox.isEmpty()) {
            loop.schedule(guarded(() -> closeAfter(last)), 5, TimeUnit.MILLISECONDS);
            return;
        }
        last.socket.sendClose(WebSocket.NORMAL_CLOSURE, "");
    }

    /** The end of the client: no socket and no thread is left. */
    private void finish() {
        Connection last = closing;
        closing = null;
        if (last != null) {
            last.end();
            if (last.socket != null) last.socket.abort();
        }
        loop.shutdownNow();
    }

    /** No connection: no lines, and no answers to what was asked on it. */
    private void forget() {
        dropHeld();
        view = null;
        Lines before = lines;
        lines = null;
        List<CompletableFuture<Void>> waiting = new ArrayList<>(pending.values());
        pending.clear();
        for (CompletableFuture<Void> one : waiting) one.completeExceptionally(new RelayException("disconnected", "the connection dropped before the room answered"));
        if (before == null) return;
        for (String player : before.links.keySet()) if (!player.equals(before.you)) tell(() -> listener.onUnlink(player));
        if (before.host != null || before.running) tell(() -> listener.onHost(null, false));
    }

    private void ping() {
        Connection now = connection;
        if (now == null || now.socket == null) return;
        if (now.unanswered) {
            lost(now, 1006, "timeout");
            return;
        }
        now.unanswered = true;
        now.write("ping");
    }

    private CompletableFuture<Void> ask(String command) {
        return request(id -> "{\"t\":\"cmd\",\"id\":" + id + ",\"data\":" + command + "}");
    }

    private CompletableFuture<Void> request(java.util.function.LongFunction<String> message) {
        CompletableFuture<Void> answer = new CompletableFuture<>();
        boolean taken = run(() -> {
            if (lines == null) {
                answer.completeExceptionally(new RelayException("not_connected", "there is no connection to the room"));
                return;
            }
            // In the order they were asked for: a packet held back goes before a role that is handed over.
            flushHeld();
            long id = nextId++;
            pending.put(id, answer);
            connection.write(message.apply(id));
        });
        if (!taken) answer.completeExceptionally(new RelayException("not_connected", "this client is closed"));
        return answer;
    }

    private void onMessage(Connection from, String text) {
        if (text.equals("pong")) return;
        Map<String, Object> message = Json.parseObject(text);
        switch (String.valueOf(message.get("t"))) {
            case "welcome" -> {
                attempt = 0;
                seq = whole(message.get("seq"));
                setPlayers(message);
                setView(from, (String) message.get("you"), message.get("state"));
            }
            case "state" -> {
                seq = whole(message.get("seq"));
                setView(from, you(), message.get("state"));
            }
            case "patch" -> {
                if (message.get("from") instanceof Number of && of.longValue() != seq) {
                    // A patch of a view this client does not hold: start again from the whole of it.
                    lost(from, 1006, "resync");
                    return;
                }
                seq = whole(message.get("seq"));
                setView(from, you(), Json.patched(view, (Map<?, ?>) message.get("p")));
            }
            case "presence" -> setPlayers(message);
            case "ack" -> {
                CompletableFuture<Void> answer = pending.remove(whole(message.get("id")));
                if (answer != null) answer.complete(null);
            }
            case "reject" -> {
                CompletableFuture<Void> answer = pending.remove(whole(message.get("id")));
                if (answer != null) answer.completeExceptionally(new RelayException(String.valueOf(message.get("reason")), "the room refused"));
            }
            case "error" -> LOG.log(System.Logger.Level.WARNING, "the room refused a frame: {0}", message.get("reason"));
            default -> {
                // A message of the game's own room, or a frame of a later version.
            }
        }
    }

    private void onFrame(Connection from, ByteBuffer data) {
        RelayFrames.Frame frame = RelayFrames.decode(data);
        Lines now = lines;
        if (now == null) return;
        for (Map.Entry<String, Integer> line : now.links.entrySet()) {
            if (line.getValue() != frame.link()) continue;
            for (ByteBuffer packet : frame.packets()) tell(() -> listener.onPacket(line.getKey(), packet));
            return;
        }
    }

    private void setPlayers(Map<String, Object> message) {
        Map<String, Player> next = new LinkedHashMap<>();
        if (message.get("players") instanceof List<?> all) {
            for (Object one : all) add(next, one);
        } else {
            for (Player player : players) next.put(player.id(), player);
            if (message.get("gone") instanceof List<?> gone) for (Object id : gone) next.remove(id);
            if (message.get("set") instanceof List<?> set) for (Object one : set) add(next, one);
        }
        players = List.copyOf(next.values());
        List<Player> told = players;
        tell(() -> listener.onPlayers(told));
    }

    private static void add(Map<String, Player> to, Object json) {
        Map<?, ?> player = (Map<?, ?>) json;
        String id = (String) player.get("id");
        to.put(id, new Player(id, (String) player.get("name"), Boolean.TRUE.equals(player.get("connected"))));
    }

    private void setView(Connection from, String you, Object state) {
        view = state;
        if (!(state instanceof Map<?, ?> map) || !(map.get("relay") instanceof Number relay) || relay.intValue() != RELAY_VERSION) {
            stop(1002, "not_a_relay_room", false);
            return;
        }
        Map<String, Integer> links = new LinkedHashMap<>();
        ((Map<?, ?>) map.get("links")).forEach((player, link) -> links.put((String) player, ((Number) link).intValue()));
        Lines before = lines;
        Lines now = new Lines(from, you, (String) map.get("host"), Boolean.TRUE.equals(map.get("running")), Collections.unmodifiableMap(links),
                (int) Math.min(Integer.MAX_VALUE, whole(map.get("maxPacket"))), Save.of(map.get("save")));

        List<String> gone = new ArrayList<>();
        List<String> come = new ArrayList<>();
        boolean fresh = before == null || !Objects.equals(before.links.get(you), links.get(you));
        // Held for a line as it was: on a new one they would be the middle of something.
        if (fresh) dropHeld();
        if (before != null) {
            before.links.forEach((player, link) -> {
                if (player.equals(you) || (!fresh && link.equals(links.get(player)))) return;
                gone.add(player);
                held.remove(link);
                heldBytes.remove(link);
            });
        }
        links.forEach((player, link) -> {
            if (!player.equals(you) && (fresh || !link.equals(before.links.get(player)))) come.add(player);
        });
        // Told once everything is as the room says, so that the getters agree with what is told.
        lines = now;
        if (status != Status.OPEN) report(Status.OPEN, 0, "");
        for (String player : gone) tell(() -> listener.onUnlink(player));
        for (String player : come) tell(() -> listener.onLink(player));
        boolean hosted = before == null ? now.host != null || now.running : !Objects.equals(before.host, now.host) || before.running != now.running;
        if (hosted) tell(() -> listener.onHost(now.host, now.running));
        // The same one again after a reconnect is no news.
        if (now.save != null && !now.save.id().equals(toldSave)) {
            toldSave = now.save.id();
            tell(() -> listener.onSave(now.save));
        }
    }

    private void flushHeld() {
        if (flushing != null) flushing.cancel(false);
        flushing = null;
        if (connection != null) held.forEach((link, packets) -> connection.write(RelayFrames.encode(link, packets)));
        held.clear();
        heldBytes.clear();
    }

    private void dropHeld() {
        if (flushing != null) flushing.cancel(false);
        flushing = null;
        held.clear();
        heldBytes.clear();
    }

    private void report(Status next, int code, String reason) {
        status = next;
        tell(() -> listener.onStatus(next, code, reason));
    }

    /** Runs {@code task} on the loop. False if the client is closed for good. */
    private boolean run(Runnable task) {
        try {
            loop.execute(guarded(task));
            return true;
        } catch (java.util.concurrent.RejectedExecutionException closed) {
            return false;
        }
    }

    private static Runnable guarded(Runnable task) {
        return () -> {
            try {
                task.run();
            } catch (RuntimeException failed) {
                LOG.log(System.Logger.Level.ERROR, "the relay client failed", failed);
            }
        };
    }

    /** A listener that throws stops nothing. */
    private void tell(Runnable call) {
        try {
            call.run();
        } catch (RuntimeException failed) {
            LOG.log(System.Logger.Level.ERROR, "a relay listener failed", failed);
        }
    }

    private static long whole(Object number) {
        return number instanceof Number value ? value.longValue() : 0;
    }
}
