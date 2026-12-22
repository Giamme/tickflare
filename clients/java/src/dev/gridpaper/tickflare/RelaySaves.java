package dev.gridpaper.tickflare;

import java.io.IOException;
import java.io.InputStream;
import java.io.RandomAccessFile;
import java.net.URI;
import java.net.http.HttpClient;
import java.net.http.HttpRequest;
import java.net.http.HttpResponse;
import java.nio.file.Files;
import java.nio.file.Path;
import java.nio.file.StandardCopyOption;
import java.nio.file.StandardOpenOption;
import java.security.DigestInputStream;
import java.security.MessageDigest;
import java.security.NoSuchAlgorithmException;
import java.util.ArrayList;
import java.util.Collections;
import java.util.HexFormat;
import java.util.List;
import java.util.Map;
import java.util.Optional;
import java.util.UUID;
import java.util.concurrent.CompletableFuture;
import java.util.concurrent.ExecutionException;
import java.util.concurrent.TimeUnit;
import java.util.concurrent.TimeoutException;
import java.util.function.Function;

/** Moves saves between a file and R2: see "Saves" in the protocol. Blocks. */
final class RelaySaves {
    private static final int TRIES = 3;
    /** How long a request may take: this, and as long as its bytes take over a slow connection. */
    private static final long PATIENCE_MS = 30_000;
    private static final long SLOWEST_BYTES_PER_MS = 32;

    private final HttpClient http;
    /** Where to reach something in the room. Asked before each request, since a token may run out during a long upload. */
    private final Function<String, URI> address;

    RelaySaves(HttpClient http, Function<String, URI> address) {
        this.http = http;
        this.address = address;
    }

    RelayClient.Save upload(Path file) {
        try {
            long size = Files.size(file);
            String announced = sha256(file);
            MessageDigest sent = digest();
            Map<String, Object> upload = ask("saves", "{\"size\":" + size + ",\"sha256\":\"" + announced + "\"}");
            int partBytes = ((Number) upload.get("partBytes")).intValue();
            List<String> etags = new ArrayList<>();
            try (RandomAccessFile from = new RandomAccessFile(file.toFile(), "r")) {
                for (Object url : (List<?>) upload.get("parts")) {
                    byte[] part = new byte[(int) Math.min(partBytes, size - from.getFilePointer())];
                    from.readFully(part);
                    sent.update(part);
                    HttpRequest put = HttpRequest.newBuilder(URI.create((String) url)).PUT(HttpRequest.BodyPublishers.ofByteArray(part)).build();
                    HttpResponse<Void> answer = persist("upload_failed", part.length, () -> put, HttpResponse.BodyHandlers.discarding());
                    if (answer.statusCode() / 100 != 2) throw new RelayException("upload_failed", "R2 answered " + answer.statusCode());
                    etags.add(Json.quote(answer.headers().firstValue("ETag").orElseThrow()));
                }
            }
            if (!HexFormat.of().formatHex(sent.digest()).equals(announced)) {
                // Completed, it would be the latest save, and nobody could load it.
                throw new RelayException("file_changed", "the file was written to while it was uploaded: save a copy of it");
            }
            return RelayClient.Save.of(ask("saves/" + upload.get("id"), "{\"parts\":[" + String.join(",", etags) + "]}").get("save"));
        } catch (IOException failed) {
            throw new RelayException("upload_failed", failed.toString());
        }
    }

    Optional<RelayClient.Save> download(String id, Path file) {
        Map<String, Object> found;
        try {
            found = ask("saves/" + id, null);
        } catch (RelayException refused) {
            if (refused.reason().equals("no_such_save")) return Optional.empty();
            throw refused;
        }
        RelayClient.Save save = RelayClient.Save.of(found.get("save"));
        Path whole = file.toAbsolutePath();
        // Each try has a file of its own: another load may be under way, or an earlier try not quite over.
        List<Path> partials = Collections.synchronizedList(new ArrayList<>());
        try {
            HttpRequest get = HttpRequest.newBuilder(URI.create((String) found.get("url"))).build();
            HttpResponse<Path> answer = persist("download_failed", save.size(), () -> get, head -> {
                if (head.statusCode() != 200) return HttpResponse.BodySubscribers.replacing(null);
                Path partial = whole.resolveSibling(whole.getFileName() + "." + UUID.randomUUID() + ".part");
                partials.add(partial);
                return HttpResponse.BodySubscribers.ofFile(partial, StandardOpenOption.CREATE_NEW, StandardOpenOption.WRITE);
            });
            if (answer.statusCode() != 200) throw new RelayException("download_failed", "R2 answered " + answer.statusCode());
            Path partial = answer.body();
            if (Files.size(partial) != save.size() || (save.sha256() != null && !save.sha256().equals(sha256(partial)))) {
                throw new RelayException("damaged", "the save that arrived is not the one that was uploaded");
            }
            Files.move(partial, whole, StandardCopyOption.REPLACE_EXISTING);
            return Optional.of(save);
        } catch (IOException failed) {
            throw new RelayException("download_failed", failed.toString());
        } finally {
            for (Path partial : partials) {
                try {
                    Files.deleteIfExists(partial);
                } catch (IOException left) {
                    // It takes up room and does no other harm.
                }
            }
        }
    }

    /** Asks the room. All that is asked of it may be asked twice. */
    private Map<String, Object> ask(String path, String body) {
        HttpResponse<String> answer = persist("unreachable", 0, () -> {
            HttpRequest.Builder request = HttpRequest.newBuilder(address.apply(path));
            return body == null ? request.build() : request.POST(HttpRequest.BodyPublishers.ofString(body)).build();
        }, HttpResponse.BodyHandlers.ofString());
        Map<String, Object> json;
        try {
            json = Json.parseObject(answer.body());
        } catch (IllegalArgumentException notFromTheRoom) {
            json = Map.of();
        }
        if (answer.statusCode() / 100 == 2) return json;
        throw new RelayException(String.valueOf(json.getOrDefault("error", "http_" + answer.statusCode())), String.valueOf(json.get("message")));
    }

    private interface Request {
        HttpRequest make();
    }

    /** Tries until the answer is not that the other side is busy or broke down. {@code size} is how much goes over the wire. */
    private <T> HttpResponse<T> persist(String reason, long size, Request request, HttpResponse.BodyHandler<T> reader) {
        for (int tried = 1; ; tried++) {
            try {
                HttpResponse<T> answer = send(request.make(), size, reader);
                int status = answer.statusCode();
                if (tried == TRIES || !(status >= 500 || status == 408 || status == 429)) return answer;
            } catch (IOException failed) {
                if (tried == TRIES) throw new RelayException(reason, failed.toString());
            } catch (InterruptedException stopped) {
                Thread.currentThread().interrupt();
                throw new RelayException(reason, "interrupted");
            }
            try {
                Thread.sleep(500L << tried);
            } catch (InterruptedException stopped) {
                Thread.currentThread().interrupt();
                throw new RelayException(reason, "interrupted");
            }
        }
    }

    /** Sends one request, and gives up on one that takes too long: a network that went away says nothing. */
    private <T> HttpResponse<T> send(HttpRequest request, long size, HttpResponse.BodyHandler<T> reader) throws IOException, InterruptedException {
        CompletableFuture<HttpResponse<T>> answer = http.sendAsync(request, reader);
        try {
            return answer.get(PATIENCE_MS + size / SLOWEST_BYTES_PER_MS, TimeUnit.MILLISECONDS);
        } catch (TimeoutException late) {
            throw new IOException("no answer in time");
        } catch (ExecutionException failed) {
            throw new IOException(failed.getCause());
        } finally {
            // Does nothing to one that is done.
            answer.cancel(true);
        }
    }

    private static MessageDigest digest() {
        try {
            return MessageDigest.getInstance("SHA-256");
        } catch (NoSuchAlgorithmException impossible) {
            throw new IllegalStateException(impossible);
        }
    }

    private static String sha256(Path file) throws IOException {
        try (InputStream in = Files.newInputStream(file)) {
            MessageDigest digest = digest();
            new DigestInputStream(in, digest).transferTo(java.io.OutputStream.nullOutputStream());
            return HexFormat.of().formatHex(digest.digest());
        }
    }
}
