package dev.gridpaper.tickflare;

import java.nio.ByteBuffer;
import java.nio.ByteOrder;
import java.util.ArrayList;
import java.util.List;

/** The binary frames of a relay room: see "Relay rooms" in the protocol. */
public final class RelayFrames {
    /** Addressed to everyone else who is connected. */
    public static final int EVERYONE = 0;

    private static final int RELAY_FRAME = 0xa1;
    private static final int HEADER = 4;

    private RelayFrames() {}

    /** What a frame holds: the connection it is from, or for on the way to the room, and its packets. */
    public record Frame(int link, List<ByteBuffer> packets) {}

    /** A frame that takes {@code packets} to the connection {@code link}. */
    public static ByteBuffer encode(int link, List<byte[]> packets) {
        boolean single = packets.size() == 1;
        int length = HEADER;
        for (byte[] packet : packets) length = Math.addExact(length, packet.length + (single ? 0 : 4));
        ByteBuffer frame = ByteBuffer.allocate(length).order(ByteOrder.LITTLE_ENDIAN);
        frame.put((byte) RELAY_FRAME).put((byte) (single ? 0 : 1)).putShort((short) link);
        for (byte[] packet : packets) {
            if (!single) frame.putInt(packet.length);
            frame.put(packet);
        }
        // Java's WebSocket scrambles a buffer that it is handed in little-endian order.
        return frame.flip().order(ByteOrder.BIG_ENDIAN);
    }

    /** Reads a frame. The packets are views of it, not copies. Throws if it is not one. */
    public static Frame decode(ByteBuffer data) {
        ByteBuffer frame = data.slice().order(ByteOrder.LITTLE_ENDIAN);
        if (frame.remaining() < HEADER || (frame.get() & 0xff) != RELAY_FRAME) throw new IllegalArgumentException("Not a relay frame");
        int form = frame.get();
        int link = frame.getShort() & 0xffff;
        if (form == 0) return new Frame(link, List.of(frame.slice()));
        if (form != 1) throw new IllegalArgumentException("A relay frame of an unknown form " + form);
        List<ByteBuffer> packets = new ArrayList<>();
        while (frame.hasRemaining()) {
            int length = frame.remaining() < 4 ? -1 : frame.getInt();
            if (length < 0 || length > frame.remaining()) throw new IllegalArgumentException("A relay frame that is cut short");
            packets.add(frame.slice(frame.position(), length));
            frame.position(frame.position() + length);
        }
        return new Frame(link, packets);
    }
}
