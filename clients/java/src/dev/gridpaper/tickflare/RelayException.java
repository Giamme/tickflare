package dev.gridpaper.tickflare;

/** Something asked of a relay room, or of its saves, did not happen. */
public final class RelayException extends RuntimeException {
    private static final long serialVersionUID = 1;
    private final String reason;

    RelayException(String reason, String message) {
        super(reason + ": " + message);
        this.reason = reason;
    }

    /**
     * Why, for a program to read: what the room said, such as {@code not_host} or {@code host_taken},
     * or {@code not_connected}, {@code disconnected}, {@code unreachable}, {@code upload_failed},
     * {@code download_failed} or {@code damaged}.
     */
    public String reason() {
        return reason;
    }
}
