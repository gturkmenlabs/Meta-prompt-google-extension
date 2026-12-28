#!/usr/bin/env node
// Registers the subscription bridge with the installed Chromium browsers.
//   node native/install.mjs <extension-id>      install or update
//   node native/install.mjs --uninstall         remove
// The extension's Settings page shows the exact command, id included.

import { execFileSync } from "node:child_process";
import { copyFileSync, existsSync, mkdirSync, rmSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const NAME = "com.metaprompt.bridge";
const here = dirname(fileURLToPath(import.meta.url));
const home = homedir();
const platform = process.platform;
const args = process.argv.slice(2);
const uninstall = args.includes("--uninstall");
const ids = args.filter((a) => a !== "--uninstall");

if (Number(process.versions.node.split(".")[0]) < 18) fail("Node.js 18 or newer is required.");
if (!uninstall && (!ids.length || !ids.every((id) => /^[a-p]{32}$/.test(id)))) {
  fail("Usage: node native/install.mjs <extension-id>\nThe id is on chrome://extensions and in the extension's Settings page.");
}

function fail(message) {
  console.error(message);
  process.exit(1);
}

// The host is copied out of the project folder: Chrome may not be allowed to
// read Desktop or Documents on macOS, and the project folder may move.
const LAYOUT = {
  darwin: {
    dir: join(home, "Library", "Application Support", "MetaPromptBridge"),
    base: join(home, "Library", "Application Support"),
    browsers: ["Google/Chrome", "Google/Chrome Beta", "Google/Chrome Canary", "Chromium", "BraveSoftware/Brave-Browser", "Microsoft Edge"]
  },
  linux: {
    dir: join(home, ".local", "share", "metaprompt-bridge"),
    base: join(home, ".config"),
    browsers: ["google-chrome", "google-chrome-beta", "chromium", "BraveSoftware/Brave-Browser", "microsoft-edge"]
  },
  win32: {
    dir: join(process.env.LOCALAPPDATA || join(home, "AppData", "Local"), "MetaPromptBridge"),
    registry: ["HKCU\\Software\\Google\\Chrome", "HKCU\\Software\\Chromium", "HKCU\\Software\\Microsoft\\Edge"]
  }
}[platform];
if (!LAYOUT) fail(`Unsupported system: ${platform}`);

const manifestTargets = (LAYOUT.browsers || [])
  // Chrome is always registered; other browsers only when they are present.
  .filter((name, i) => i === 0 || existsSync(join(LAYOUT.base, name)))
  .map((name) => join(LAYOUT.base, name, "NativeMessagingHosts", `${NAME}.json`));
const registryKeys = (LAYOUT.registry || []).map((key) => `${key}\\NativeMessagingHosts\\${NAME}`);

if (uninstall) {
  manifestTargets.forEach((file) => rmSync(file, { force: true }));
  registryKeys.forEach((key) => { try { execFileSync("reg", ["delete", key, "/f"], { stdio: "ignore" }); } catch (_) {} });
  rmSync(LAYOUT.dir, { recursive: true, force: true });
  console.log("Subscription bridge removed.");
  process.exit(0);
}

mkdirSync(LAYOUT.dir, { recursive: true, mode: 0o700 });
const host = join(LAYOUT.dir, "host.mjs");
copyFileSync(join(here, "host.mjs"), host);
writeFileSync(join(LAYOUT.dir, "config.json"), JSON.stringify({ path: process.env.PATH || "" }), { mode: 0o600 });

let launcher;
if (platform === "win32") {
  launcher = join(LAYOUT.dir, "host.bat");
  writeFileSync(launcher, `@echo off\r\n"${process.execPath}" "%~dp0host.mjs"\r\n`);
} else {
  launcher = join(LAYOUT.dir, "host.sh");
  const quote = (text) => `'${text.replaceAll("'", "'\\''")}'`;
  // The recorded Node path can disappear on upgrade (Homebrew, nvm), so the
  // usual locations are tried too.
  writeFileSync(launcher, `#!/bin/sh
for node in ${quote(process.execPath)} /opt/homebrew/bin/node /usr/local/bin/node /usr/bin/node; do
  [ -x "$node" ] && exec "$node" ${quote(host)}
done
echo "Node.js not found; run native/install.mjs again." >&2
exit 1
`, { mode: 0o755 });
}

const manifest = JSON.stringify({
  name: NAME,
  description: "Runs Meta-Prompt revisions through signed-in Claude, ChatGPT and Gemini CLIs.",
  path: launcher,
  type: "stdio",
  allowed_origins: ids.map((id) => `chrome-extension://${id}/`)
}, null, 2);

if (platform === "win32") {
  const file = join(LAYOUT.dir, `${NAME}.json`);
  writeFileSync(file, manifest);
  registryKeys.forEach((key) => execFileSync("reg", ["add", key, "/ve", "/t", "REG_SZ", "/d", file, "/f"], { stdio: "ignore" }));
} else {
  manifestTargets.forEach((file) => {
    mkdirSync(dirname(file), { recursive: true });
    writeFileSync(file, manifest);
  });
}

console.log(`Subscription bridge installed in ${LAYOUT.dir}`);
console.log("Next: open the extension's Settings, pick Claude, ChatGPT or Gemini, and press \"Check connection\".");
