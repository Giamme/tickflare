// Makes a game from every template of `tickflare new`, from the package as npm would publish it,
// and does with it what its new owner will: install, check the types, build the page's client and
// bundle the Worker. `npm run check:starter`; CI runs it on every pull request.

import { execFileSync } from "node:child_process";
import { mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";

const root = fileURLToPath(new URL("..", import.meta.url));
const work = mkdtempSync(join(tmpdir(), "tickflare-starter-"));
const run = (cwd, command, ...args) =>
  execFileSync(command, args, { cwd, stdio: ["ignore", "pipe", "inherit"], encoding: "utf8", env: { ...process.env, WRANGLER_SEND_METRICS: "false" } });
const expect = (ok, what) => {
  if (!ok) throw new Error(what);
};

try {
  const packed = join(work, JSON.parse(run(root, "npm", "pack", "--json", "--pack-destination", work))[0].filename);
  run(work, "npm", "install", "--prefix", join(work, "from"), "--no-audit", "--no-fund", packed);
  const cli = join(work, "from/node_modules/tickflare/tools/tickflare.mjs");
  const templates = readdirSync(join(work, "from/node_modules/tickflare/docs/snippets"));
  expect(templates.length === 3, `Expected three templates in the package, found: ${templates.join(", ")}`);

  for (const template of templates) {
    const name = `my-${template}`;
    run(work, process.execPath, cli, "new", name, "--template", template, "--no-install");
    const game = join(work, name);

    const config = readFileSync(join(game, "wrangler.jsonc"), "utf8");
    expect(config.includes(`"name": "${name}"`) && config.includes(`"database_name": "${name}"`), `${template}: wrangler.jsonc does not have the game's name`);
    expect(!config.includes("local-development-only"), `${template}: wrangler.jsonc would deploy the development secret`);
    expect(/^JOIN_SECRET=\w{48}\n$/.test(readFileSync(join(game, ".dev.vars"), "utf8")), `${template}: .dev.vars has no secret`);

    // The version it asks npm for may not be out yet: use the package just made.
    const manifest = JSON.parse(readFileSync(join(game, "package.json"), "utf8"));
    manifest.dependencies.tickflare = `file:${packed}`;
    writeFileSync(join(game, "package.json"), JSON.stringify(manifest));
    run(game, "npm", "install", "--no-audit", "--no-fund", "--prefer-offline");
    run(game, "npm", "run", "check");
    run(game, "npm", "run", "deploy", "--", "--dry-run");
    expect(readdirSync(join(game, "public")).includes("tickflare-client.js"), `${template}: the page has no client`);
    console.log(`${template}: installs, typechecks and bundles`);
  }

  let refused = false;
  try {
    execFileSync(process.execPath, [cli, "new", "my-arena", "--no-install"], { cwd: work, stdio: "ignore" });
  } catch {
    refused = true;
  }
  expect(refused, "`tickflare new` wrote into a folder that was not empty");
} finally {
  if (process.env.KEEP) console.log(work);
  else rmSync(work, { recursive: true, force: true });
}
