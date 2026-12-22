/**
 * What `RelayClient` needs of the `RoomClient` it is built on, and nobody
 * else: the frames that are not of the room's own protocol, both ways.
 *
 * @internal
 */
export interface PacketLine {
  /** A binary frame arrived. */
  receive(frame: ArrayBuffer): void;
  /** The URL of the room as it was given, or of the one the player was moved to since. */
  url?: string;
  /** The connection to send on, while there is one. */
  socket?: WebSocket | undefined;
}

/** The line of each client that has one. */
export const packetLines = new WeakMap<object, PacketLine>();
