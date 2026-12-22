/**
 * Where a relay room keeps the saves of its world: an R2 bucket that players
 * send files to and get them from directly, over URLs the room signs. The
 * signing is AWS Signature Version 4, which R2 shares with S3.
 */

/** The R2 bucket for the saves of a `RelayRoom`, and the key that signs its URLs. */
export interface SaveStorage {
  /** The bucket's binding, e.g. `env.SAVES`. */
  bucket: R2Bucket;
  /** The same bucket's name: `bucket_name` in the Wrangler configuration. */
  bucketName: string;
  /**
   * Where R2 speaks S3 for your account:
   * `https://<ACCOUNT_ID>.r2.cloudflarestorage.com`. Under `wrangler dev`,
   * `http://localhost:8787/cdn-cgi/local/r2/s3`.
   */
  endpoint: string;
  /** From an R2 API token that may read and write objects in this bucket. */
  accessKeyId: string;
  /** From the same token. A secret: it never leaves the room. */
  secretAccessKey: string;
  /** What the key of every save begins with, before the room's id. Defaults to `saves/`. */
  prefix?: string;
}

/** An upload the host has started and not finished. */
export interface SaveUpload {
  /** What the save will be called. */
  id: string;
  /** The key of the object in the bucket. */
  key: string;
  /** R2's name for the upload. */
  uploadId: string;
  /** How long the host said the file is, in bytes. */
  size: number;
  /** In how many parts it is sent. */
  parts: number;
  /** Its SHA-256 as the host said, in hex, or null. */
  sha256: string | null;
}

/** R2 takes no smaller part, but for the last, and no more than 10,000 of them. */
const PART_BYTES = 16 * 1024 * 1024;
const MOST_PARTS = 1_000;
const MIB = 1024 * 1024;

/** How to cut up a file: all parts are this long but the last. */
export function partBytesFor(size: number): number {
  return Math.max(PART_BYTES, Math.ceil(size / MOST_PARTS / MIB) * MIB);
}

/** Signs URLs for one object, all with the same time. */
export class ObjectSigner {
  readonly #storage: SaveStorage;
  readonly #seconds: number;
  readonly #now: Date;
  #key: Promise<CryptoKey> | undefined;

  constructor(storage: SaveStorage, seconds: number, now = new Date()) {
    this.#storage = storage;
    this.#seconds = seconds;
    this.#now = now;
  }

  /** When the URLs stop working, in epoch milliseconds. */
  get expires(): number {
    return this.#now.getTime() + this.#seconds * 1000;
  }

  /** A URL to get the object `key` from. */
  download(key: string): Promise<string> {
    return this.#url("GET", key, {}, {});
  }

  /** A URL to put one part of an upload to, which has to be exactly `length` bytes: more than was agreed is refused. */
  uploadPart(key: string, uploadId: string, part: number, length: number): Promise<string> {
    return this.#url("PUT", key, { partNumber: String(part), uploadId }, { "content-length": String(length) });
  }

  async #url(method: string, key: string, query: Record<string, string>, headers: Record<string, string>): Promise<string> {
    const { endpoint, bucketName, accessKeyId } = this.#storage;
    const url = new URL(`${endpoint.replace(/\/+$/, "")}/${[bucketName, ...key.split("/")].map(encode).join("/")}`);
    const stamp = this.#now.toISOString().replace(/[-:]|\.\d+/g, "");
    const scope = `${stamp.slice(0, 8)}/auto/s3/aws4_request`;
    const signed = Object.entries({ ...headers, host: url.host }).sort();
    const names = signed.map(([name]) => name).join(";");
    const params = Object.entries({
      ...query,
      "X-Amz-Algorithm": "AWS4-HMAC-SHA256",
      "X-Amz-Credential": `${accessKeyId}/${scope}`,
      "X-Amz-Date": stamp,
      "X-Amz-Expires": String(this.#seconds),
      "X-Amz-SignedHeaders": names,
    })
      .map(([name, value]) => `${encode(name)}=${encode(value)}`)
      .sort()
      .join("&");
    const canonical = [method, url.pathname, params, ...signed.map((header) => header.join(":")), "", names, "UNSIGNED-PAYLOAD"].join("\n");
    const digest = await crypto.subtle.digest("SHA-256", utf8.encode(canonical));
    this.#key ??= this.#signingKey(scope);
    const signature = await hmac(await this.#key, ["AWS4-HMAC-SHA256", stamp, scope, hex(digest)].join("\n"));
    return `${url.origin}${url.pathname}?${params}&X-Amz-Signature=${hex(signature)}`;
  }

  async #signingKey(scope: string): Promise<CryptoKey> {
    let key = await hmacKey(utf8.encode(`AWS4${this.#storage.secretAccessKey}`));
    for (const part of scope.split("/")) key = await hmacKey(await hmac(key, part));
    return key;
  }
}

const utf8 = new TextEncoder();

function hmacKey(raw: BufferSource): Promise<CryptoKey> {
  return crypto.subtle.importKey("raw", raw, { name: "HMAC", hash: "SHA-256" }, false, ["sign"]);
}

function hmac(key: CryptoKey, text: string): Promise<ArrayBuffer> {
  return crypto.subtle.sign("HMAC", key, utf8.encode(text));
}

function hex(data: ArrayBuffer): string {
  return [...new Uint8Array(data)].map((byte) => byte.toString(16).padStart(2, "0")).join("");
}

/** As the signature wants it: everything but letters, digits and `-_.~`. */
function encode(text: string): string {
  return encodeURIComponent(text).replace(/[!'()*]/g, (char) => `%${char.charCodeAt(0).toString(16).toUpperCase()}`);
}
