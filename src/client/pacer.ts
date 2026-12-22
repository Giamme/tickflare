/**
 * Plays items out at a steady pace, however unevenly they arrive.
 *
 * Lockstep turns leave the room at a fixed rate, but a real network delivers
 * them in fits: two together, then a gap. Applying them as they arrive makes
 * the game stutter. The pacer holds a small reserve and releases one item per
 * interval, so the simulation advances evenly. When a hiccup leaves more
 * waiting than the reserve is meant to hold, it plays at double speed until
 * the surplus is gone, instead of keeping it as extra delay for good.
 */
export class TurnPacer<T> {
  readonly #intervalMs: number;
  readonly #reserve: number;
  readonly #play: (item: T) => void;
  #queue: T[] = [];
  #timer: ReturnType<typeof setTimeout> | undefined;
  /** When the next item is due, in epoch milliseconds. */
  #dueAt = 0;
  /** When the latest item was played. 0 until one has been, and once cleared. */
  #playedAt = 0;

  /**
   * @param intervalMs time between items at the source
   * @param reserve    how many intervals to hold an item back when starting from empty
   * @param play       called for each item, in order
   */
  constructor(intervalMs: number, reserve: number, play: (item: T) => void) {
    this.#intervalMs = intervalMs;
    this.#reserve = Math.max(0, reserve);
    this.#play = play;
  }

  push(item: T): void {
    if (this.#reserve === 0) {
      // No reserve asked for: pass straight through. The next one should be an interval away.
      this.#playedAt = Date.now();
      this.#dueAt = this.#playedAt + this.#intervalMs;
      this.#play(item);
      return;
    }
    this.#queue.push(item);
    if (this.#timer === undefined) {
      // Starting, or ran dry: build the reserve up again before playing. What was played last
      // has long run its interval.
      this.#playedAt = 0;
      this.#dueAt = Date.now() + this.#intervalMs * this.#reserve;
      this.#arm();
    }
  }

  /**
   * How far it is from the latest item to the next: 0 when the latest has
   * just been played, 1 when the next is due, and 1 for as long as it does
   * not come. Runs twice as fast while a surplus is being played off. 1 when
   * nothing has been played.
   */
  progress(now = Date.now()): number {
    if (this.#playedAt === 0) return 1;
    const span = this.#dueAt - this.#playedAt;
    return span <= 0 ? 1 : Math.min(1, Math.max(0, (now - this.#playedAt) / span));
  }

  /** Drop everything waiting and stop. */
  clear(): void {
    this.#queue = [];
    this.#playedAt = 0;
    if (this.#timer !== undefined) clearTimeout(this.#timer);
    this.#timer = undefined;
  }

  #arm(): void {
    this.#timer = setTimeout(() => this.#release(), Math.max(0, this.#dueAt - Date.now()));
  }

  #release(): void {
    this.#timer = undefined;
    const item = this.#queue.shift();
    // Nothing arrived in time: wait for the next push, which rebuilds the reserve.
    if (item === undefined) return;
    // Keep to the clock, not to "now", so timer lateness does not add up.
    const surplus = this.#queue.length > this.#reserve;
    this.#dueAt += surplus ? this.#intervalMs / 2 : this.#intervalMs;
    // Before playing it, so that `progress` is right for whoever draws from there.
    this.#playedAt = Date.now();
    this.#play(item);
    this.#arm();
  }
}
