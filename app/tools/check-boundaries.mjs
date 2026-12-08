#!/usr/bin/env node
// Import-graph rules for the seams that keep v0 "switchable to web" (decision 0003). Errors only, no warnings
// (PROCESS §5). Every rule has a fixture under tools/fixtures/ that must make this script fail.
//
//   contracts      imports nothing but relative files: it is the wire, shared by every client and host
//   session-core   no node:*, no Node builtins, no cloudflare:* (law 8 and its reverse half)
//   web            no node:*, no cloudflare:*, no workspace packages but by URL (it is served as is)
//   host-node      no cloudflare:* (the device host never needs the platform it does not run on)
//
// usage: node tools/check-boundaries.mjs [--root <dir>]
import { readdirSync, readFileSync, statSync } from "node:fs";
import { builtinModules } from "node:module";
import { join, relative } from "node:path";
import { parseArgs } from "node:util";

const { values } = parseArgs({ options: { root: { type: "string" } } });
const root = values.root ?? new URL("..", import.meta.url).pathname;

const builtins = new Set(builtinModules.flatMap((m) => [m, m.split("/")[0]]));
const isNode = (spec) => spec.startsWith("node:") || builtins.has(spec) || builtins.has(spec.split("/")[0]);
const isCloudflare = (spec) => spec.startsWith("cloudflare:") || spec.startsWith("@cloudflare/");

const RULES = [
  { pkg: "contracts", forbid: (spec) => !spec.startsWith("."), why: "contracts imports only its own files" },
  { pkg: "session-core", forbid: (spec) => isNode(spec) || isCloudflare(spec), why: "session-core is platform-free (law 8)" },
  { pkg: "web", forbid: (spec) => isNode(spec) || isCloudflare(spec) || spec.startsWith("@"), why: "web runs in the browser as served" },
  { pkg: "host-node", forbid: (spec) => isCloudflare(spec), why: "host-node never imports Cloudflare" },
];

const IMPORT = /(?:^|[\s;])(?:import|export)\s[^'"`]*?from\s*["']([^"']+)["']|(?:^|[\s;(])import\s*\(?\s*["']([^"']+)["']|require\(\s*["']([^"']+)["']\s*\)/gm;

function* files(dir) {
  let names;
  try {
    names = readdirSync(dir);
  } catch {
    return;
  }
  for (const name of names) {
    const path = join(dir, name);
    if (statSync(path).isDirectory()) yield* files(path);
    else if (/\.(m?[jt]s)$/.test(name)) yield path;
  }
}

let failures = 0;
for (const rule of RULES) {
  for (const file of files(join(root, "packages", rule.pkg, "src"))) {
    const text = readFileSync(file, "utf8");
    for (const match of text.matchAll(IMPORT)) {
      const spec = match[1] ?? match[2] ?? match[3];
      if (spec && rule.forbid(spec)) {
        const line = text.slice(0, match.index).split("\n").length + (match[0].startsWith("\n") ? 1 : 0);
        console.error(`${relative(root, file)}:${line}: imports "${spec}": ${rule.why}`);
        failures++;
      }
    }
  }
}
if (failures) {
  console.error(`check-boundaries: ${failures} violation(s)`);
  process.exit(1);
}
console.log("check-boundaries: ok");
