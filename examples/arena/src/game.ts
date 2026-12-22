// In your own project: import { Room, cellOf, reject, shardFor, type Player } from "tickflare";
import { Room, cellOf, reject, shardFor, type Player } from "../../../src/server/index.js";

/** The arena is a square this many units wide. */
const SIZE = 480;
/** Units a dot travels per second. */
const SPEED = 160;
/** How far from a dot's edge a pellet is eaten. */
const REACH = 5;
const PELLETS = 12;
/** From its middle to its edge, a dot starts at `NARROWEST` and grows as it eats, up to `WIDEST`. */
const NARROWEST = 9;
const WIDEST = 30;
/** How many dots an arena shows at least. Bots make up the number, and leave as players come. */
const CROWD = 6;
/** How far past a wall the arena next door can be seen. */
const MARGIN = 60;
/** How long a disconnected player's dot stays in the arena. */
const AWAY_MS = 15_000;

interface Dot {
  x: number;
  y: number;
  /** Where the dot is heading. */
  tx: number;
  ty: number;
  score: number;
  hue: number;
  name: string;
  /** Set on the dots the room moves itself. */
  bot?: true;
}

// Dots and pellets are keyed by id, not kept in arrays, so a tick sends only
// the ones that moved.
export interface ArenaState {
  dots: Record<string, Dot>;
  pellets: Record<string, { x: number; y: number }>;
  nextPellet: number;
  nextBot: number;
  /**
   * Dots of the arenas next door that are close to the shared wall, by that
   * arena's room id. Their positions are in this arena's coordinates, so they
   * lie just outside it.
   */
  ghosts: Record<string, { at: number; dots: Record<string, Ghost> }>;
}

interface Ghost {
  x: number;
  y: number;
  hue: number;
  score: number;
}

export type ArenaCommand = { type: "move"; x: number; y: number };

/** What a dot takes along when it walks into the next arena. */
interface Luggage {
  score: number;
  hue: number;
  name: string;
  y: number;
  /** The side of the new arena the dot comes in from. */
  enters: "west" | "east";
}

interface Env {
  ROOMS: DurableObjectNamespace<Arena>;
}

/**
 * One arena of an endless row of them. Rooms are named like `lobby_3_0`:
 * walk a dot into the east or west wall and it is handed to the arena next
 * door, score and colour included.
 */
export class Arena extends Room<ArenaState, ArenaCommand, Env> {
  protected override tickRate = 20;
  // Neighbouring arenas are rooms of this same class: where dots are handed over and signals go.
  protected override rooms = this.env.ROOMS;
  protected override maxPlayers = 16;
  // A dot whose player stays away this long is taken out, through onLeave.
  protected override seatTimeoutMs = AWAY_MS;

  protected initialState(): ArenaState {
    return { dots: {}, pellets: {}, nextPellet: 0, nextBot: 0, ghosts: {} };
  }

  protected parseCommand(raw: unknown): ArenaCommand {
    const input = raw as { type?: unknown; x?: unknown; y?: unknown } | null;
    if (input?.type !== "move" || !Number.isFinite(input.x) || !Number.isFinite(input.y)) {
      return reject("invalid_command");
    }
    const clamp = (n: number) => Math.round(Math.min(SIZE, Math.max(0, n)) * 10) / 10;
    // A click close to the east or west wall means "go through it".
    const x = clamp(input.x as number);
    return { type: "move", x: x > SIZE - 8 ? SIZE : x < 8 ? 0 : x, y: clamp(input.y as number) };
  }

  protected override onJoin(player: Player): void {
    this.state.dots[player.id] = newDot(this.#freeName());
  }

  protected onCommand(player: Player, command: ArenaCommand): void {
    const dot = this.state.dots[player.id];
    if (!dot) reject("not_seated");
    dot.tx = command.x;
    dot.ty = command.y;
  }

  protected override onTick(dt: number): void {
    const { dots, pellets } = this.state;
    this.#keepCompany();

    for (const dot of Object.values(dots)) {
      const dx = dot.tx - dot.x;
      const dy = dot.ty - dot.y;
      const distance = Math.hypot(dx, dy);
      const step = SPEED * dt;
      if (distance <= step) {
        dot.x = dot.tx;
        dot.y = dot.ty;
      } else {
        // One decimal is plenty on screen and keeps the patches short.
        dot.x = Math.round((dot.x + (dx / distance) * step) * 10) / 10;
        dot.y = Math.round((dot.y + (dy / distance) * step) * 10) / 10;
      }
    }

    for (const [id, pellet] of Object.entries(pellets)) {
      const eater = Object.values(dots).find(
        (dot) => Math.hypot(dot.x - pellet.x, dot.y - pellet.y) < radius(dot.score) + REACH,
      );
      if (eater) {
        eater.score += 1;
        delete pellets[id];
      }
    }
    while (Object.keys(pellets).length < PELLETS) {
      pellets[`p${this.state.nextPellet++}`] = { x: spot(), y: spot() };
    }

    // A dot that covers the middle of a clearly smaller one eats it: half its score, and the
    // smaller one starts again somewhere else.
    const bySize = Object.values(dots).sort((a, b) => b.score - a.score);
    for (const [at, big] of bySize.entries()) {
      for (const small of bySize.slice(at + 1)) {
        if (big.score < small.score + 5 || Math.hypot(big.x - small.x, big.y - small.y) > radius(big.score)) continue;
        big.score += 1 + Math.floor(small.score / 2);
        const { x, y } = newDot("");
        Object.assign(small, { x, y, tx: x, ty: y, score: 0 });
      }
    }

    // A dot standing against the east or west wall walks on into the next arena.
    for (const [playerId, dot] of Object.entries(dots)) {
      const step = dot.x >= SIZE ? 1 : dot.x <= 0 ? -1 : 0;
      const next = step === 0 ? undefined : this.#neighbour(step);
      if (!next) continue;
      const luggage: Luggage = { score: dot.score, hue: dot.hue, name: dot.name, y: dot.y, enters: step === 1 ? "west" : "east" };
      delete dots[playerId];
      this.movePlayer(playerId, next, luggage);
    }

    this.#showNeighbours();
  }

  /**
   * Nobody likes an empty arena: bots play along while there are few players. They are dots like
   * any other, moved by the same rules. An arena without players does not tick, so they cost nothing.
   */
  #keepCompany(): void {
    const { dots, pellets } = this.state;
    const bots = Object.entries(dots).filter(([, dot]) => dot.bot);
    const all = Object.keys(dots).length;
    if (all < CROWD) {
      const id = `bot${(this.state.nextBot = (this.state.nextBot ?? 0) + 1)}`;
      dots[id] = { ...newDot(this.#freeName()), bot: true };
    } else if (all > CROWD && bots[0]) {
      delete dots[bots[0][0]];
    }
    for (const [, bot] of bots) {
      if (bot.x !== bot.tx || bot.y !== bot.ty) continue;
      // Arrived: on to one of the pellets, usually a near one.
      const near = Object.values(pellets).sort((a, b) => apart(a, bot) - apart(b, bot));
      const next = near[Math.floor(Math.random() ** 2 * near.length)];
      if (next) Object.assign(bot, { tx: next.x, ty: next.y });
    }
  }

  /** A name nobody in this arena has. */
  #freeName(): string {
    const taken = new Set(Object.values(this.state.dots).map((dot) => dot.name));
    const free = NAMES.filter((name) => !taken.has(name));
    return free[Math.floor(Math.random() * free.length)] ?? "Dot";
  }

  /** Which walls had dots near them at the last report. */
  #reported = { west: false, east: false };

  /**
   * Seeing across the border: a few times a second, tell each arena next door
   * which dots are near the wall it shares with this one.
   */
  #showNeighbours(): void {
    // Rooms saved before ghosts existed have no such field yet.
    const ghosts = (this.state.ghosts ??= {});
    // A neighbour that stops reporting (it emptied, or was restarted) must not leave ghosts behind.
    for (const [from, seen] of Object.entries(ghosts)) {
      if (this.tick - seen.at > 12) delete ghosts[from];
    }
    if (this.tick % 2 !== 0) return;

    for (const step of [-1, 1]) {
      const next = this.#neighbour(step);
      if (!next) continue;
      const near: Record<string, Ghost> = {};
      for (const [id, dot] of Object.entries(this.state.dots)) {
        const toWall = step === 1 ? SIZE - dot.x : dot.x;
        // Seen from next door, this arena lies one arena-width beyond the wall.
        if (toWall <= MARGIN) near[id] = { x: dot.x - step * SIZE, y: dot.y, hue: dot.hue, score: dot.score };
      }
      const side = step === 1 ? "east" : "west";
      const any = Object.keys(near).length > 0;
      // One empty report after the last dot walks away clears it next door at once.
      if (any || this.#reported[side]) this.signal(next, { dots: near }, { onlyIfWatched: true });
      this.#reported[side] = any;
    }
  }

  protected override onSignal(fromRoomId: string, data: unknown): void {
    const dots = (data as { dots?: Record<string, Ghost> } | null)?.dots ?? {};
    const ghosts = (this.state.ghosts ??= {});
    if (Object.keys(dots).length === 0) delete ghosts[fromRoomId];
    else ghosts[fromRoomId] = { at: this.tick, dots };
  }

  protected override onArrive(player: Player, carry: unknown): void {
    const { score, hue, name, y, enters } = carry as Luggage;
    const x = enters === "west" ? 1 : SIZE - 1;
    // Head a little way in, so the dot does not walk straight back out.
    this.state.dots[player.id] = { x, y, tx: enters === "west" ? 60 : SIZE - 60, ty: y, score, hue, name };
  }

  /** The id of the arena `step` cells to the east, if this room is part of a row. */
  #neighbour(step: number): string | undefined {
    const world = this.roomId?.replace(/_-?\d+_-?\d+$/, "");
    const cell = this.roomId && world ? cellOf(this.roomId, world) : undefined;
    if (!cell || !world) return undefined;
    return shardFor((cell.cx + step) * SIZE, cell.cy * SIZE, SIZE, world);
  }

  protected override onLeave(player: Player): void {
    delete this.state.dots[player.id];
  }
}

const NAMES = [
  "Ember", "Comet", "Pixel", "Mango", "Turbo", "Nimbus", "Biscuit", "Orbit", "Pepper", "Quasar",
  "Rocket", "Saffron", "Tango", "Velvet", "Waffle", "Zephyr", "Cobalt", "Domino", "Fidget", "Gizmo",
  "Juniper", "Kiwi", "Lumen", "Maple",
];

function newDot(name: string): Dot {
  const x = spot();
  const y = spot();
  return { x, y, tx: x, ty: y, score: 0, hue: Math.floor(Math.random() * 360), name };
}

/** How wide a dot is, from its middle to its edge. The page draws it by the same rule. */
function radius(score: number): number {
  return Math.min(WIDEST, NARROWEST + Math.sqrt(score) * 1.8);
}

function apart(a: { x: number; y: number }, b: { x: number; y: number }): number {
  return Math.hypot(a.x - b.x, a.y - b.y);
}

/** A random coordinate, away from the walls. */
function spot(): number {
  return Math.round(20 + Math.random() * (SIZE - 40));
}
