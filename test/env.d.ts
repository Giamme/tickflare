declare namespace Cloudflare {
  interface GlobalProps {
    mainModule: typeof import("./worker");
    durableNamespaces: "TestRoom" | "TickRoom" | "TurnRoom" | "TestMatchmaker" | "AwayRoom" | "PatientMatchmaker"
      | "EdgeRoom" | "LazyTickRoom" | "HalfRate" | "SlowLobby" | "FlakyLobby" | "NameRoom" | "AskedTurnRoom";
  }
  interface Env {
    ROOMS: DurableObjectNamespace<import("./worker").TestRoom>;
    TICKS: DurableObjectNamespace<import("./worker").TickRoom>;
    TURNS: DurableObjectNamespace<import("./worker").TurnRoom>;
    ASKED: DurableObjectNamespace<import("./worker").AskedTurnRoom>;
    AWAY: DurableObjectNamespace<import("./worker").AwayRoom>;
    SHAPES: DurableObjectNamespace<import("./worker").ShapesRoom>;
    PLAIN: DurableObjectNamespace<import("./worker").PlainShapesRoom>;
    SNAPS: DurableObjectNamespace<import("./worker").SnapRoom>;
    ASKEDSNAPS: DurableObjectNamespace<import("./worker").AskedSnapRoom>;
    PATIENT: DurableObjectNamespace<import("./worker").PatientMatchmaker>;
    MATCHMAKER: DurableObjectNamespace<import("./worker").TestMatchmaker>;
    EDGE: DurableObjectNamespace<import("./worker").EdgeRoom>;
    LAZY: DurableObjectNamespace<import("./worker").LazyTickRoom>;
    HALF: DurableObjectNamespace<import("./worker").HalfRate>;
    SLOW: DurableObjectNamespace<import("./worker").SlowLobby>;
    QUIET: DurableObjectNamespace<import("./worker").QuietRoom>;
    PARTIES: DurableObjectNamespace<import("./worker").PartyMatchmaker>;
    TEAMS: DurableObjectNamespace<import("./worker").TeamMatchmaker>;
    RANKED: DurableObjectNamespace<import("./worker").RankedMatchmaker>;
    WIDENING: DurableObjectNamespace<import("./worker").WideningMatchmaker>;
    TRIOS: DurableObjectNamespace<import("./worker").RankedTrios>;
    REGIONAL: DurableObjectNamespace<import("./worker").RegionalMatchmaker>;
    FLAKY: DurableObjectNamespace<import("./worker").FlakyLobby>;
    NAMES: DurableObjectNamespace<import("./worker").NameRoom>;
    PACED: DurableObjectNamespace<import("./worker").PacedRoom>;
    UNEVEN: DurableObjectNamespace<import("./worker").UnevenRoom>;
    EAGER: DurableObjectNamespace<import("./worker").EagerRoom>;
    HISTORY: DurableObjectNamespace<import("./worker").HistoryRoom>;
    WATCHED: DurableObjectNamespace<import("./worker").WatchedRoom>;
    LATE: DurableObjectNamespace<import("./worker").LateRoom>;
    CLOSED: DurableObjectNamespace<import("./worker").ClosedRoom>;
    HIDDEN: DurableObjectNamespace<import("./worker").HiddenRoom>;
    LATETICKS: DurableObjectNamespace<import("./worker").LateTicks>;
    LEDGER: DurableObjectNamespace<import("./worker").LedgerRoom>;
    TICKLEDGER: DurableObjectNamespace<import("./worker").TickLedgerRoom>;
    /** Set from the environment in vitest.config.ts, for test/random.test.ts. */
    RANDOM_RUNS: string;
    RANDOM_SEEDS: string;
    RANDOM_TRACE: string;
    ZONES: DurableObjectNamespace<import("./worker").ZoneRoom>;
    EVENTZONES: DurableObjectNamespace<import("./worker").EventZoneRoom>;
    RELAYS: DurableObjectNamespace<import("./worker").Relayed>;
    CALMRELAYS: DurableObjectNamespace<import("./worker").CalmRelayed>;
    MATCHES: Queue<import("../src/protocol.js").MatchResult>;
    DB: D1Database;
    REPLAYS: R2Bucket;
  }
}
