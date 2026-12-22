import type { SaveInfo } from "../relay.js";

/** Why a save could not be sent or fetched. */
export class SaveFailed extends Error {
  /**
   * What the room said, e.g. `not_host` or `too_large`; `unreachable` if the
   * room did not answer; `upload_failed` or `download_failed` if it was R2 or
   * the way there; `damaged` if a file arrived that is not the one that was
   * uploaded.
   */
  readonly reason: string;

  constructor(reason: string, message: string) {
    super(message);
    this.name = "SaveFailed";
    this.reason = reason;
  }
}

/** A save that was downloaded. */
export interface LoadedSave {
  /** What the room knows of it. */
  save: SaveInfo;
  /** The file. */
  data: Uint8Array;
}

/** How often a request is tried before the save is given up. */
const TRIES = 3;
/** How many parts are on their way at once. */
const AT_ONCE = 3;

/** Where to reach something of the room: asked for before each request, since a token may run out during a long upload. */
type Address = (path: string) => Promise<string>;

/** Worth asking again: the other side is busy, or broke down over it. */
const passing = (status: number) => status >= 500 || status === 408 || status === 429;

/**
 * Tries `request` until its answer is not one of those, and reads it with
 * `read`. Rejects with `reason` if there never is one.
 */
async function persist<Result>(reason: string, request: () => Promise<Response>, read: (response: Response) => Promise<Result>): Promise<Result> {
  let why = "";
  for (let tried = 0; tried < TRIES; tried++) {
    if (tried > 0) await new Promise((resolve) => setTimeout(resolve, 500 * 2 ** tried));
    try {
      const response = await request();
      if (!passing(response.status) || tried === TRIES - 1) return await read(response);
      why = `The answer was ${response.status}`;
    } catch (err) {
      if (err instanceof SaveFailed) throw err;
      why = String(err);
    }
  }
  throw new SaveFailed(reason, why);
}

/** Asks the room. All that is asked of it may be asked twice. */
async function ask<Answer>(address: Address, path: string, body?: unknown): Promise<Answer> {
  return persist(
    "unreachable",
    async () => fetch(await address(path), body === undefined ? {} : { method: "POST", body: JSON.stringify(body) }),
    (response) => answerOf<Answer>(response),
  );
}

async function answerOf<Answer>(response: Response): Promise<Answer> {
  const text = await response.text();
  let answer: { error?: string; message?: string } = {};
  try {
    answer = JSON.parse(text) as typeof answer;
  } catch {
    // Not from the room: a gateway that refused, or a page of someone else's.
  }
  if (!response.ok) throw new SaveFailed(answer.error ?? `http_${response.status}`, answer.message ?? text.slice(0, 200));
  return answer as Answer;
}

/** The SHA-256 of `data` in hex, or null where the browser has none: on a page that is not served over HTTPS. */
async function sha256(data: BufferSource): Promise<string | null> {
  const subtle = (globalThis as { crypto?: Crypto }).crypto?.subtle;
  if (!subtle) return null;
  return [...new Uint8Array(await subtle.digest("SHA-256", data))].map((byte) => byte.toString(16).padStart(2, "0")).join("");
}

export async function sendSave(address: Address, data: Uint8Array | Blob): Promise<SaveInfo> {
  const file = data instanceof Blob ? data : new Blob([data as Uint8Array<ArrayBuffer>]);
  const upload = await ask<{ id: string; partBytes: number; parts: string[] }>(address, "saves", {
    size: file.size,
    sha256: await sha256(await file.arrayBuffer()),
  });
  const etags: string[] = [];
  let next = 0;
  let failed = false;
  const work = async () => {
    while (!failed && next < upload.parts.length) {
      const at = next++;
      try {
        etags[at] = await put(upload.parts[at]!, file.slice(at * upload.partBytes, (at + 1) * upload.partBytes));
      } catch (err) {
        failed = true;
        throw err;
      }
    }
  };
  await Promise.all(Array.from({ length: AT_ONCE }, work));
  const { save } = await ask<{ save: SaveInfo }>(address, `saves/${upload.id}`, { parts: etags });
  return save;
}

/** Sends one part, and returns its ETag. */
function put(url: string, part: Blob): Promise<string> {
  return persist(
    "upload_failed",
    () => fetch(url, { method: "PUT", body: part }),
    async (response) => {
      const etag = response.headers.get("ETag");
      if (response.ok && etag) return etag;
      throw new SaveFailed(
        "upload_failed",
        response.ok ? "R2 gave no ETag: the bucket's CORS policy has to expose it" : `R2 answered ${response.status}`,
      );
    },
  );
}

export async function takeSave(address: Address, id: string): Promise<LoadedSave | undefined> {
  let found: { save: SaveInfo; url: string };
  try {
    found = await ask(address, `saves/${encodeURIComponent(id)}`);
  } catch (err) {
    if (err instanceof SaveFailed && err.reason === "no_such_save") return undefined;
    throw err;
  }
  const { save, url } = found;
  const data = await persist(
    "download_failed",
    () => fetch(url),
    async (response) => {
      if (!response.ok) throw new SaveFailed("download_failed", `R2 answered ${response.status}`);
      return new Uint8Array(await response.arrayBuffer());
    },
  );
  const hash = save.sha256 === null ? null : await sha256(data);
  if (data.byteLength !== save.size || (hash !== null && hash !== save.sha256)) {
    throw new SaveFailed("damaged", "The save that arrived is not the one that was uploaded");
  }
  return { save, data };
}
