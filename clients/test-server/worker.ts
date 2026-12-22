/**
 * The Worker the clients in other languages are tested against: two rooms from
 * Tickflare's own tests, one that changes its state in every way a patch can
 * describe and one that ticks, and a relay room with a bucket for its saves.
 * Players say who they are with `?player=`.
 *
 *   npx wrangler dev --config clients/test-server/wrangler.jsonc --port 8787
 */
import { RelayRoom, routeToRoom } from "../../src/server/index.js";

export { ShapesRoom, TickRoom } from "../../test/worker.js";

interface Env {
  SHAPES: DurableObjectNamespace;
  TICKS: DurableObjectNamespace;
  WORLDS: DurableObjectNamespace;
  STRICT_WORLDS: DurableObjectNamespace;
  SAVES: R2Bucket;
}

/** A relay as a mod would have it, but for the key: Wrangler's local bucket takes the one in wrangler.jsonc. */
export class World extends RelayRoom<Env> {
  protected override maxPacketBytes = 100_000;
  protected override hostGraceMs = 500;
  protected override saves = {
    bucket: this.env.SAVES,
    bucketName: "client-test-saves",
    endpoint: "http://127.0.0.1:8787/cdn-cgi/local/r2/s3",
    accessKeyId: "local",
    secretAccessKey: "local-secret",
  };
}

/** One that is easily flooded, also on a machine that is slow. */
export class StrictWorld extends World {
  protected override maxFramesPerSecond = 20;
}

function whoIs(request: Request): string | Response {
  return new URL(request.url).searchParams.get("player") ?? new Response("Who are you?", { status: 401 });
}

export default {
  async fetch(request, env): Promise<Response> {
    return (
      (await routeToRoom(request, { rooms: env.SHAPES, prefix: "/shapes", authenticate: whoIs })) ??
      (await routeToRoom(request, { rooms: env.TICKS, prefix: "/ticks", authenticate: whoIs })) ??
      (await routeToRoom(request, { rooms: env.WORLDS, prefix: "/worlds", authenticate: whoIs })) ??
      (await routeToRoom(request, { rooms: env.STRICT_WORLDS, prefix: "/strict", authenticate: whoIs })) ??
      new Response("Not found", { status: 404 })
    );
  },
} satisfies ExportedHandler<Env>;
