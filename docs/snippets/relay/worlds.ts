import { RelayRoom, routeToRoom, tokenAuth, type Player } from "tickflare";

interface Env {
  WORLDS: DurableObjectNamespace<World>;
  DB: D1Database;
  JOIN_SECRET: string;
}

/*
  CREATE TABLE members (world TEXT, player TEXT, may_host INTEGER NOT NULL DEFAULT 0, PRIMARY KEY (world, player));
  CREATE TABLE invites (code TEXT PRIMARY KEY, world TEXT NOT NULL);
*/

export class World extends RelayRoom<Env> {
  protected override hostSuccession = "wait" as const;

  protected override mayHost(player: Player): boolean {
    return (this.ctx.storage.kv.get<string[]>("hosts") ?? []).includes(player.id);
  }

  /** Called by the Worker, below, whenever who may host has changed. */
  setHosts(players: string[]): void {
    this.ctx.storage.kv.put("hosts", players);
  }
}

const signedIn = (env: Env) => tokenAuth({ secret: env.JOIN_SECRET });

async function tellHosts(env: Env, world: string): Promise<void> {
  const { results } = await env.DB.prepare("SELECT player FROM members WHERE world = ? AND may_host = 1").bind(world).all<{ player: string }>();
  await env.WORLDS.get(env.WORLDS.idFromName(world)).setHosts(results.map((row) => row.player));
}

export default {
  async fetch(request, env): Promise<Response> {
    const response = await routeToRoom(request, {
      rooms: env.WORLDS,
      prefix: "/worlds",
      async authenticate(request, world) {
        const who = await signedIn(env)(request, world);
        if (who instanceof Response) return who;
        const id = typeof who === "string" ? who : who.id;
        const member = await env.DB.prepare("SELECT 1 FROM members WHERE world = ? AND player = ?").bind(world, id).first();
        return member ? who : new Response("Not a member of this world", { status: 403 });
      },
    });
    if (response) return response;

    const url = new URL(request.url);
    const [, action, code] = url.pathname.split("/");
    if (request.method !== "POST" || (action !== "create" && action !== "join")) return new Response("Not found", { status: 404 });
    // Not about any one world yet: a token that is good for all of them.
    const who = await signedIn(env)(request, "");
    if (who instanceof Response) return who;
    const id = typeof who === "string" ? who : who.id;

    if (action === "create") {
      const world = crypto.randomUUID();
      const invite = crypto.randomUUID();
      await env.DB.batch([
        env.DB.prepare("INSERT INTO members (world, player, may_host) VALUES (?, ?, 1)").bind(world, id),
        env.DB.prepare("INSERT INTO invites (code, world) VALUES (?, ?)").bind(invite, world),
      ]);
      await tellHosts(env, world);
      return Response.json({ world, invite });
    }
    const invite = await env.DB.prepare("SELECT world FROM invites WHERE code = ?").bind(code ?? "").first<{ world: string }>();
    if (!invite) return new Response("No such invite", { status: 404 });
    await env.DB.prepare("INSERT OR IGNORE INTO members (world, player) VALUES (?, ?)").bind(invite.world, id).run();
    return Response.json({ world: invite.world });
  },
} satisfies ExportedHandler<Env>;
