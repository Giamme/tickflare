/**
 * The server side: rooms, the gateway, join tokens, accounts, matchmaking,
 * match results and the helpers for worlds split across rooms. Runs in a
 * Cloudflare Worker.
 *
 * @packageDocumentation
 * @module tickflare
 */
export { Room, Rejection, reject, type ActOutcome } from "./room.js";
export { parseWith, type StandardSchemaIssue, type StandardSchemaResult, type StandardSchemaV1 } from "./schema.js";
export { plain } from "./tracked.js";
export { LockstepRoom, type LockstepCommand, type LockstepState } from "./lockstep.js";
export { RelayRoom, type RelayState } from "./relay.js";
export type { SaveStorage, SaveUpload } from "./saves.js";
export type { RelayCommand, RelayView, SaveInfo } from "../relay.js";
export {
  differences,
  fingerprint,
  runReplay,
  seededRandom,
  stepThrough,
  type CatchUp,
  type Desync,
  type DesyncDifference,
  type LockstepView,
  type TurnsMessage,
  type Replay,
  type SeededRandom,
  type Simulation,
  type Snapshot,
  type TurnEntry,
} from "../lockstep.js";
export { Matchmaker } from "./matchmaker.js";
export {
  createJoinToken,
  tokenAuth,
  verifyJoinToken,
  type JoinTokenClaims,
  type Party,
  type TokenAuthOptions,
  type VerifiedJoinToken,
} from "./tokens.js";
export { cellOf, shardFor, type Cell } from "../world.js";
export { MATCHES_SCHEMA, recentMatches, recordMatches, type MatchRecord } from "./matches.js";
export {
  ACCOUNTS_SCHEMA,
  AccountError,
  Accounts,
  hashPassword,
  verifyPassword,
  type AccountsOptions,
  type DataPolicy,
  type Identity,
  type ImportedAccount,
  type LeaderboardEntry,
  type LeaderboardPage,
  type OwnAccount,
  type PasswordReset,
  type PublicProfile,
} from "./accounts.js";
export {
  locationHintFor,
  routeToMatchmaker,
  routeToRoom,
  NAME_HEADER,
  PLAYER_HEADER,
  SPECTATOR_HEADER,
  type Authenticated,
  type MatchmakerRouteOptions,
  type RoomNamespace,
  type RouteOptions,
} from "./gateway.js";
export { applyPatch, diff, type ArrayPatch, type Patch } from "../patch.js";
export { decodePatchFrame } from "../binary.js";
export {
  CloseCode,
  PROTOCOL_VERSION,
  type AckFrame,
  type ClockFrame,
  type ClientMessage,
  type CommandFrame,
  type ErrorFrame,
  type LeaveFrame,
  type MatchFound,
  type MatchResult,
  type MessageFrame,
  type PatchFrame,
  type Player,
  type PresenceFrame,
  type RejectFrame,
  type ServerMessage,
  type SpectatingFrame,
  type StateFrame,
  type WelcomeFrame,
} from "../protocol.js";
