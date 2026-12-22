#!/usr/bin/env node
// Starts a new game: `npx tickflare new my-game`.
//
// The games it starts from are the ones the home page of the site shows the code of, in
// docs/snippets/. They are copied as they are, with what a project of its own needs around
// them: package.json, tsconfig.json, .gitignore, a secret for local development, a README.

import { spawnSync } from "node:child_process";
import { randomBytes } from "node:crypto";
import { cpSync, existsSync, mkdirSync, readFileSync, readdirSync, writeFileSync } from "node:fs";
import { basename, dirname, join, resolve } from "node:path";
import { createInterface } from "node:readline/promises";
import { fileURLToPath } from "node:url";

const root = join(dirname(fileURLToPath(import.meta.url)), "..");
const { version } = JSON.parse(readFileSync(join(root, "package.json"), "utf8"));
const SITE = "https://tickflare.gridpaper.dev";

const TEMPLATES = {
  arena: {
    what: "real time: dots that eat pellets, each player sees only what is near them",
    room: "src/arena.ts",
    guide: "/guide/state-sync",
  },
  turns: {
    what: "turn-based: tic-tac-toe, in a room that sleeps between moves",
    room: "src/duel.ts",
    guide: "/guide/rooms",
  },
  lockstep: {
    what: "strategy: every browser runs the same battle, the room only orders the turns",
    room: "src/skirmish.ts",
    guide: "/guide/lockstep",
  },
};
const names = Object.keys(TEMPLATES);

const HELP = `tickflare ${version}

  npx tickflare new <folder>                      start a new game
  npx tickflare new <folder> --template <name>    without being asked which

Templates:
${names.map((name) => `  ${name.padEnd(10)} ${TEMPLATES[name].what}`).join("\n")}

Options:
  --no-install    only write the files

Guides and reference: ${SITE}`;

function fail(message) {
  console.error(message);
  process.exit(1);
}

function parse(args) {
  const options = { install: true, template: undefined, words: [] };
  for (let at = 0; at < args.length; at++) {
    const arg = args[at];
    if (arg === "--no-install") options.install = false;
    else if (arg === "--template" || arg === "-t") options.template = args[++at] ?? "";
    else if (arg.startsWith("--template=")) options.template = arg.slice("--template=".length);
    else if (arg.startsWith("-")) fail(`Unknown option ${arg}.\n\n${HELP}`);
    else options.words.push(arg);
  }
  return options;
}

/** Asks which template, or takes the first where there is nobody to ask. */
async function choose() {
  if (!process.stdin.isTTY || !process.stdout.isTTY) return names[0];
  names.forEach((name, at) => console.log(`  ${at + 1}. ${name.padEnd(9)} ${TEMPLATES[name].what}`));
  const prompt = createInterface({ input: process.stdin, output: process.stdout });
  try {
    for (;;) {
      const answer = (await prompt.question(`\nWhich one? (1) `)).trim() || "1";
      const chosen = names[Number(answer) - 1] ?? (names.includes(answer) ? answer : undefined);
      if (chosen) return chosen;
      console.log(`A number from 1 to ${names.length}, or a name.`);
    }
  } finally {
    prompt.close();
  }
}

/** The package manager this was started with, so that the project is installed with the same one. */
function packageManager() {
  const agent = process.env.npm_config_user_agent ?? "";
  return ["pnpm", "yarn", "bun"].find((name) => agent.startsWith(`${name}/`)) ?? "npm";
}

/** The template's own Wrangler configuration, under the new name and without its development secret. */
function wranglerConfig(text, name) {
  return text
    .replace(/"name": "[^"]+",/, `"name": "${name}",`)
    .replace(/"database_name": "[^"]+"/, `"database_name": "${name}"`)
    .replace(
      /,\n\s*\/\/ For local development only\.[^\n]*\n\s*"vars": \{ "JOIN_SECRET": "[^"]*" \}/,
      ',\n  // Signs who a player is. In .dev.vars on this machine; `wrangler secret put JOIN_SECRET` once deployed.\n  "secrets": { "required": ["JOIN_SECRET"] }',
    );
}

function readme(name, template, run) {
  const { what, room, guide } = TEMPLATES[template];
  return `# ${name}

A multiplayer game on Cloudflare, made with [Tickflare](${SITE}). It started from the \`${template}\` template (${what}).

\`\`\`sh
${run} dev      # http://localhost:8787: each tab is another player
${run} check    # types
\`\`\`

- \`${room}\` is the room: the state, the commands players send, and the rules.
- \`src/index.ts\` is the Worker in front of it, which decides who a player is.
- \`public/index.html\` is the page.

## Deploy

\`\`\`sh
npx wrangler login
npx wrangler secret put JOIN_SECRET   # a long random value
${run} deploy
\`\`\`

## Next

- [The guide for this kind of game](${SITE}${guide})
- [What each player may see](${SITE}/guide/state-and-views), [matchmaking](${SITE}/guide/matchmaking), [accounts](${SITE}/guide/accounts)
- [Testing your rooms](${SITE}/guide/testing), and [what it costs](${SITE}/guide/costs)
- For a coding assistant: [llms.txt](${SITE}/llms.txt) lists the documentation as plain Markdown.
`;
}

async function create({ words, template, install }) {
  if (words.length !== 1) fail(`Say which folder to make: npx tickflare new my-game`);
  const folder = resolve(words[0]);
  // What Cloudflare takes for a Worker's name, and npm for a package's.
  const name = basename(folder).toLowerCase().replace(/[^a-z0-9]+/g, "-").replace(/^-+|-+$/g, "").slice(0, 54);
  if (!name) fail(`"${words[0]}" has no letter or digit to name the game after.`);
  if (existsSync(folder) && readdirSync(folder).length > 0) fail(`${folder} is not empty. Nothing was written.`);
  if (template !== undefined && !names.includes(template)) {
    fail(`No template is called "${template}". There are: ${names.join(", ")}.`);
  }
  const chosen = template ?? (await choose());

  const manager = packageManager();
  const run = manager === "npm" ? "npm run" : manager === "bun" ? "bun run" : manager;
  mkdirSync(folder, { recursive: true });
  // The page's copy of the client is built by the project itself.
  cpSync(join(root, "docs/snippets", chosen), folder, {
    recursive: true,
    filter: (from) => basename(from) !== "tickflare-client.js",
  });

  const write = (file, text) => writeFileSync(join(folder, file), text);
  write("wrangler.jsonc", wranglerConfig(readFileSync(join(folder, "wrangler.jsonc"), "utf8"), name));
  const client = "esbuild tickflare/client --bundle --format=esm --outfile=public/tickflare-client.js";
  const manifest = {
    name,
    private: true,
    type: "module",
    scripts: {
      dev: `${client} && wrangler dev`,
      deploy: `${client} && wrangler deploy`,
      check: "tsc",
    },
    dependencies: { tickflare: `^${version}` },
    devDependencies: {
      "@cloudflare/workers-types": "^5.20261110.1",
      esbuild: "^0.28.2",
      typescript: "^7.0.2",
      wrangler: "^4.160.0",
    },
  };
  write("package.json", `${JSON.stringify(manifest, null, 2)}\n`);
  const tsconfig = {
    compilerOptions: {
      target: "ES2022",
      lib: ["ES2022"],
      module: "ESNext",
      moduleResolution: "bundler",
      types: ["@cloudflare/workers-types"],
      strict: true,
      skipLibCheck: true,
      noEmit: true,
    },
    include: ["src"],
  };
  write("tsconfig.json", `${JSON.stringify(tsconfig, null, 2)}\n`);
  write(".gitignore", "node_modules/\n.wrangler/\n.dev.vars*\npublic/tickflare-client.js\n");
  write(".dev.vars", `JOIN_SECRET=${randomBytes(24).toString("hex")}\n`);
  write("README.md", readme(name, chosen, run));
  console.log(`\nMade ${name} from the ${chosen} template.`);

  let installed = false;
  if (install) {
    console.log(`Installing with ${manager}…\n`);
    installed = spawnSync(`${manager} install`, { cwd: folder, stdio: "inherit", shell: true }).status === 0;
    if (!installed) console.log(`\n${manager} install did not finish. The files are all there: run it again in the folder.`);
  }
  console.log(`
  cd ${words[0]}${installed ? "" : `\n  ${manager} install`}
  ${run} dev

Then open http://localhost:8787 in two tabs: each is another player.
The rules are in ${TEMPLATES[chosen].room}. The guide: ${SITE}${TEMPLATES[chosen].guide}`);
}

const [command, ...rest] = process.argv.slice(2);
if (command === undefined || command === "help" || command === "--help" || command === "-h") console.log(HELP);
else if (command === "--version" || command === "-v") console.log(version);
else if (command === "new") await create(parse(rest));
else fail(`Unknown command "${command}".\n\n${HELP}`);
