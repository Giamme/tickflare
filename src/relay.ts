/**
 * The frames of a relay room: packets that players send each other through
 * the room, which passes them on without reading them.
 *
 * A frame is four bytes and what follows. Byte 0 is `RELAY_FRAME`. Byte 1 is
 * the form of what follows: `SINGLE`, one packet, or `BATCH`, several, each
 * after its length in four bytes. Bytes 2 and 3 are a connection's number:
 * who it is for on the way to the room, who it is from on the way out. The
 * room writes the one over the other and leaves the rest as it came. All
 * numbers are little-endian.
 */

/** First byte of a relay frame. A binary patch starts with another. */
export const RELAY_FRAME = 0xa1;
/** How long the header is, in bytes. */
export const RELAY_HEADER = 4;
/** The version of the format, which a relay room's view carries as `relay`. */
export const RELAY_VERSION = 1;

/** What follows the header is one packet. */
export const SINGLE = 0;
/** What follows the header is any number of packets, each after its length in four bytes. */
export const BATCH = 1;

/** To everyone else who is connected. */
export const TO_EVERYONE = 0;
/** To the host, whoever that is when the frame arrives at the room. */
export const TO_HOST = 0xffff;
/** The highest number a connection is given. */
export const LAST_LINK = 0xfffe;

/** What everyone in a relay room is sent of it: the view of `RelayRoom`. */
export interface RelayView {
  /** The version of the format of its packets. */
  relay: number;
  /** The player who runs the game for the others. Null while nobody does. */
  host: string | null;
  /** Whether the host has said that the game is up. False from the moment the host's connection drops. */
  running: boolean;
  /**
   * While the host is away: when the room gives the role up for them, in
   * epoch milliseconds by the room's clock. Null otherwise.
   */
  hostUntil: number | null;
  /**
   * The players who are connected, each with the number of their connection.
   * Every connection gets a new one, so a number that changed means that
   * what was sent on the old one may not all have arrived.
   */
  links: Record<string, number>;
  /** The longest packet the room passes on, in bytes. */
  maxPacket: number;
  /** The latest save of the world, or null while there is none. */
  save: SaveInfo | null;
}

/** What a relay room knows of a save. The file itself is in R2. */
export interface SaveInfo {
  /** What it is called in this room. */
  id: string;
  /** How long the file is, in bytes. */
  size: number;
  /** Its SHA-256 in hex, as the host who sent it worked it out, or null if they did not say. */
  sha256: string | null;
  /** The player who sent it. */
  by: string;
  /** When it was complete, in epoch milliseconds by the room's clock. */
  at: number;
}

/** The number of a player's connection, if they have one. An id can be the name of something every object has. */
export function linkOf(links: Record<string, number>, player: string): number | undefined {
  return Object.hasOwn(links, player) ? links[player] : undefined;
}

/** What a client asks of a relay room, next to the packets it sends. */
export type RelayCommand =
  | {
      /** The host says whether the game is up. */
      k: "running";
      /** Whether it is. */
      on: boolean;
    }
  | {
      /** To become the host, while there is none. */
      k: "host";
    }
  | {
      /** The host hands the role to another player. */
      k: "give";
      /** Who to. */
      to: string;
    };

/** A frame that carries `packets` to the connection `to`. */
export function relayFrame(to: number, packets: readonly Uint8Array[]): Uint8Array {
  const single = packets.length === 1;
  let length = RELAY_HEADER;
  for (const packet of packets) length += packet.byteLength + (single ? 0 : 4);
  const frame = new Uint8Array(length);
  const view = new DataView(frame.buffer);
  frame[0] = RELAY_FRAME;
  frame[1] = single ? SINGLE : BATCH;
  view.setUint16(2, to, true);
  let at = RELAY_HEADER;
  for (const packet of packets) {
    if (!single) {
      view.setUint32(at, packet.byteLength, true);
      at += 4;
    }
    frame.set(packet, at);
    at += packet.byteLength;
  }
  return frame;
}

/** Reads a frame the room passed on: the connection it is from, and its packets. Throws if it is not one. */
export function readRelayFrame(data: ArrayBuffer): { from: number; packets: Uint8Array[] } {
  const view = new DataView(data);
  if (data.byteLength < RELAY_HEADER || view.getUint8(0) !== RELAY_FRAME) throw new Error("Not a relay frame");
  const from = view.getUint16(2, true);
  const form = view.getUint8(1);
  if (form === SINGLE) return { from, packets: [new Uint8Array(data, RELAY_HEADER)] };
  if (form !== BATCH) throw new Error(`Relay frame of an unknown form ${form}`);
  const packets: Uint8Array[] = [];
  for (let at = RELAY_HEADER; at < data.byteLength; ) {
    if (at + 4 > data.byteLength) throw new Error("Relay frame cut short");
    const length = view.getUint32(at, true);
    at += 4;
    if (at + length > data.byteLength) throw new Error("Relay frame cut short");
    packets.push(new Uint8Array(data, at, length));
    at += length;
  }
  return { from, packets };
}
