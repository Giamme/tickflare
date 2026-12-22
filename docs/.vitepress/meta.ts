import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import type { DefaultTheme, HeadConfig, PageData } from "vitepress";

/*
 * What the site says about its pages to those who do not read them here: search engines, the
 * preview of a link in a chat or a post, and coding assistants (llms.txt).
 */

export const SITE = "https://tickflare.gridpaper.dev";

/** The description in a page's front matter, if it has one. */
function describedIn(srcDir: string, file: string): string | undefined {
  return readFileSync(join(srcDir, file), "utf8").match(/^---\n(?:.*\n)*?description: "(.*)"\n/)?.[1];
}

/** A page's Markdown without what only VitePress understands: front matter and scripts. */
function markdownOf(srcDir: string, file: string): string {
  return readFileSync(join(srcDir, file), "utf8")
    .replace(/^---\n[\s\S]*?\n---\n/, "")
    .replace(/<script setup[\s\S]*?<\/script>\n*/g, "");
}

/** The page's first paragraph as plain text, cut after the last sentence that fits a search result. */
function opening(markdown: string): string {
  const paragraph = markdown
    .split(/\n{2,}/)
    .map((block) => block.trim())
    .find((block) => block !== "" && !/^(#|<|```|[-*|:>])/.test(block) && !block.includes("{{"));
  if (!paragraph) return "";
  const text = paragraph
    .replace(/\[([^\]]+)\]\([^)]*\)/g, "$1")
    .replace(/[`*]/g, "")
    .replace(/\s+/g, " ");
  if (text.length <= 200) return text;
  const sentences = text.slice(0, 200).match(/^.*[.!?](?=\s)/)?.[0];
  return sentences ?? `${text.slice(0, 197).replace(/\s+\S*$/, "")}…`;
}

/** Gives a page a description of its own, unless its front matter has one. */
export function describe(page: PageData, srcDir: string): void {
  if (page.frontmatter.description || page.relativePath === "index.md") return;
  if (page.relativePath === "api/index.md") {
    page.description = "Every class, function and type of Tickflare, the multiplayer game framework for Cloudflare Durable Objects.";
    return;
  }
  if (page.relativePath.startsWith("api/")) {
    page.description = `${page.title}: API reference of Tickflare, the multiplayer game framework for Cloudflare Durable Objects.`;
    return;
  }
  if (!existsSync(join(srcDir, page.filePath))) return;
  page.description = opening(markdownOf(srcDir, page.filePath)) || page.description;
}

/** The tags a link's preview is made from, and the one address a page is to be known by. */
export function previewTags(page: PageData, title: string, description: string): HeadConfig[] {
  if (page.isNotFound) return [];
  const url = `${SITE}/${page.relativePath.replace(/(^|\/)index\.md$/, "$1").replace(/\.md$/, "")}`;
  return [
    ["link", { rel: "canonical", href: url }],
    ["meta", { property: "og:type", content: "website" }],
    ["meta", { property: "og:site_name", content: "Tickflare" }],
    ["meta", { property: "og:url", content: url }],
    ["meta", { property: "og:title", content: title }],
    ["meta", { property: "og:description", content: description }],
    ["meta", { property: "og:image", content: `${SITE}/og.png` }],
    ["meta", { property: "og:image:width", content: "1200" }],
    ["meta", { property: "og:image:height", content: "630" }],
    ["meta", { property: "og:image:alt", content: "Tickflare: multiplayer rooms that run on Cloudflare" }],
    ["meta", { name: "twitter:card", content: "summary_large_image" }],
  ];
}

/**
 * Writes llms.txt (https://llmstxt.org), the documentation as an index for a coding assistant,
 * next to the pages it names as plain Markdown, and llms-full.txt with all of them in one file.
 */
export function writeForAssistants(srcDir: string, outDir: string, groups: DefaultTheme.SidebarItem[]): void {
  const full: string[] = [];
  const index = [
    "# Tickflare",
    "",
    "> A multiplayer game framework for Cloudflare Workers and Durable Objects, in TypeScript. Each room is one Durable Object: write a class with the state and the rules, and Tickflare handles connections, seats, saving, reconnects, patches and what each player may see.",
    "",
    "Start a project with `npx tickflare new my-game --template arena` (real time), `turns` (turn-based) or `lockstep` (strategy). In an existing Worker: `npm install tickflare`; the server side is `tickflare`, the client `tickflare/client`.",
    "",
    `All of the pages below in one file: [llms-full.txt](${SITE}/llms-full.txt)`,
  ];
  for (const group of groups) {
    index.push("", `## ${group.text}`, "");
    for (const { text, link } of group.items ?? []) {
      const file = `${link!.slice(1)}.md`;
      const markdown = markdownOf(srcDir, file);
      // A page that works its figures out as it is built, or includes another file, makes sense only as built.
      if (/\{\{|<!--@include/.test(markdown.replace(/^```[\s\S]*?^```/gm, ""))) {
        index.push(`- [${text}](${SITE}${link})`);
        continue;
      }
      index.push(`- [${text}](${SITE}/${file}): ${describedIn(srcDir, file) ?? opening(markdown)}`);
      const to = join(outDir, file);
      mkdirSync(dirname(to), { recursive: true });
      writeFileSync(to, markdown);
      full.push(`<!-- ${SITE}${link} -->\n\n${markdown.trim()}\n`);
    }
  }
  writeFileSync(join(outDir, "llms.txt"), `${index.join("\n")}\n`);
  writeFileSync(join(outDir, "llms-full.txt"), full.join("\n\n"));
}
