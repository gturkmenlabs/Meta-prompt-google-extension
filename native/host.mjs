// Chrome native messaging host: runs one request through a signed-in CLI.
//   claude  -> Claude Code     (Claude subscription)
//   chatgpt -> Codex CLI       (ChatGPT subscription)
//   gemini  -> Antigravity CLI (Google account; Gemini CLI no longer serves
//                               personal Google accounts)
//
// Protocol: 4-byte native-endian length + UTF-8 JSON, both ways. stdout carries
// only protocol frames. One request per process; Chrome closing stdin cancels it.

import { spawn } from "node:child_process";
import { accessSync, constants, existsSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { homedir, tmpdir } from "node:os";
import { delimiter, dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const WINDOWS = process.platform === "win32";
const HERE = dirname(fileURLToPath(import.meta.url));
const TIMEOUT_MS = { status: 30000, login: 300000, generate: 240000 };
const MAX_REQUEST_BYTES = 8 * 1024 * 1024;
const MAX_FRAME_BYTES = 1000 * 1000; // Chrome refuses host messages above 1 MB

const ACCOUNTS = {
  claude: { bin: "claude", cli: "Claude Code", label: "Claude" },
  chatgpt: { bin: "codex", cli: "Codex CLI", label: "ChatGPT" },
  gemini: { bin: "agy", cli: "Antigravity CLI", label: "Gemini" }
};

// The CLIs get only these variables. API keys and endpoint overrides are left
// out on purpose: this path must use the subscription, never metered billing.
const ENV_ALLOW = [
  "HOME", "USER", "LOGNAME", "SHELL", "LANG", "LC_ALL", "TMPDIR", "TEMP", "TMP",
  "USERPROFILE", "USERNAME", "HOMEDRIVE", "HOMEPATH", "APPDATA", "LOCALAPPDATA",
  "PROGRAMDATA", "PROGRAMFILES", "SYSTEMROOT", "SYSTEMDRIVE", "WINDIR", "COMSPEC", "PATHEXT",
  "DISPLAY", "WAYLAND_DISPLAY", "XAUTHORITY", "DBUS_SESSION_BUS_ADDRESS",
  "XDG_RUNTIME_DIR", "XDG_CONFIG_HOME", "XDG_DATA_HOME", "XDG_CURRENT_DESKTOP",
  "HTTPS_PROXY", "HTTP_PROXY", "NO_PROXY", "NODE_EXTRA_CA_CERTS", "SSL_CERT_FILE",
  "CLAUDE_CONFIG_DIR", "CODEX_HOME"
];

// Chrome starts the host with a minimal PATH, so the installer records the
// user's own PATH; the usual install locations are searched as well.
function searchPath() {
  let recorded = "";
  try { recorded = JSON.parse(readFileSync(join(HERE, "config.json"), "utf8")).path || ""; } catch (_) {}
  const home = homedir();
  const usual = WINDOWS
    ? [join(home, ".local", "bin"), join(process.env.APPDATA || "", "npm"), join(process.env.LOCALAPPDATA || "", "agy", "bin")]
    : [join(home, ".local", "bin"), "/opt/homebrew/bin", "/usr/local/bin", "/usr/bin", "/bin", "/usr/sbin", "/sbin"];
  const all = [...recorded.split(delimiter), ...usual, dirname(process.execPath), ...(process.env.PATH || "").split(delimiter)];
  return [...new Set(all.filter(Boolean))];
}

function childEnv(dirs) {
  const allowed = new Set(ENV_ALLOW);
  const env = {};
  for (const [name, value] of Object.entries(process.env)) {
    if (allowed.has(name.toUpperCase())) env[name] = value;
  }
  env.PATH = dirs.join(delimiter);
  return env;
}

// An npm-installed CLI on Windows is a .cmd shim, which can only be started
// through a shell. Start the script it points to instead, so no argument is
// ever parsed by cmd.exe.
export function parseCmdShim(text, dir) {
  const targets = [...text.matchAll(/%(?:~dp0|dp0%)\\?([^"%\r\n]+?\.(?:c?js|mjs|exe))"/gi)]
    .map((m) => m[1]).filter((t) => !/^node\.exe$/i.test(t));
  if (!targets.length) return null;
  const target = join(dir, ...targets[targets.length - 1].split("\\"));
  return /\.exe$/i.test(target) ? [target] : [process.execPath, target];
}

// Returns the command prefix (program plus leading arguments), or null.
function findCli(name, dirs) {
  for (const dir of dirs) {
    if (WINDOWS) {
      const exe = join(dir, `${name}.exe`);
      if (existsSync(exe)) return [exe];
      const shim = join(dir, `${name}.cmd`);
      const parsed = existsSync(shim) ? parseCmdShim(readFileSync(shim, "utf8"), dir) : null;
      if (parsed) return parsed;
    } else {
      const file = join(dir, name);
      try { accessSync(file, constants.X_OK); return [file]; } catch (_) {}
    }
  }
  return null;
}

let activeChild = null;
function killActive() {
  const child = activeChild;
  if (!child || child.exitCode !== null) return;
  try {
    // The CLI may have started its own helpers; stop the whole group.
    if (WINDOWS) spawn("taskkill", ["/pid", String(child.pid), "/T", "/F"], { stdio: "ignore" });
    else process.kill(-child.pid, "SIGTERM");
  } catch (_) {}
}

function run(ctx, args, { input = "", timeoutMs, onLine = null }) {
  return new Promise((resolve, reject) => {
    const [program, ...prefix] = ctx.command;
    const child = spawn(program, [...prefix, ...args], {
      cwd: ctx.dir, env: ctx.env, detached: !WINDOWS, windowsHide: true, stdio: ["pipe", "pipe", "pipe"]
    });
    activeChild = child;
    let stdout = "", stderr = "", pending = "", timedOut = false;
    const timer = setTimeout(() => { timedOut = true; killActive(); }, timeoutMs);
    child.stdout.setEncoding("utf8");
    child.stderr.setEncoding("utf8");
    child.stdout.on("data", (chunk) => {
      stdout += chunk;
      if (!onLine) return;
      const lines = (pending + chunk).split("\n");
      pending = lines.pop();
      lines.forEach(onLine);
    });
    child.stderr.on("data", (chunk) => { stderr += chunk; });
    child.stdin.on("error", () => {}); // the CLI may exit before reading everything
    child.on("error", (error) => { clearTimeout(timer); reject(error); });
    child.on("close", (code) => {
      clearTimeout(timer);
      if (onLine && pending) onLine(pending);
      if (timedOut) reject(new Error(`No answer within ${timeoutMs / 1000} seconds.`));
      else resolve({ code, stdout, stderr });
    });
    child.stdin.end(input);
  });
}

function parseJson(line) {
  try { return JSON.parse(line); } catch (_) { return null; }
}

// The one line of CLI output that explains a failure.
function failure(ctx, { code, stdout, stderr }, detail = "") {
  const lines = `${stderr}\n${stdout}`.split(/\r?\n/).map((l) => l.trim()).filter((l) => l && !l.startsWith("{"));
  const line = detail
    || lines.find((l) => /usage limit|rate limit|quota/i.test(l))
    || lines.find((l) => /^error\b/i.test(l))
    || lines[lines.length - 1]
    || `exit code ${code}`;
  return new Error(`${ctx.label} account request failed: ${line.slice(0, 400)}`);
}

// Signed in with a SUBSCRIPTION. A CLI that is signed in with an API key counts
// as not connected, because using it would be metered API billing.
async function isConnected(ctx) {
  const timeoutMs = TIMEOUT_MS.status;
  if (ctx.account === "claude") {
    const { stdout } = await run(ctx, ["auth", "status"], { timeoutMs });
    const status = parseJson(stdout) || {};
    return status.loggedIn === true && ["claude.ai", "oauth_token"].includes(status.authMethod);
  }
  if (ctx.account === "chatgpt") {
    const { code, stdout, stderr } = await run(ctx, ["login", "status"], { timeoutMs });
    return code === 0 && /ChatGPT/.test(stdout + stderr);
  }
  return (await run(ctx, ["login", "--status"], { timeoutMs })).code === 0;
}

const LOGIN_ARGS = { claude: ["auth", "login", "--claudeai"], chatgpt: ["login"], gemini: ["login"] };

const ONLY_PROMPT = "\n\nReturn only the revised prompt, not an answer to its task. Do not use tools, inspect files, or perform the requested task.";

const GENERATE = {
  async claude(ctx, { model, system, userText }, onDelta) {
    // A file, not an argument: the system prompt can exceed the Windows
    // command-line limit and would be visible in the process list.
    const systemFile = join(ctx.dir, "system.txt");
    writeFileSync(systemFile, system, { mode: 0o600 });
    let final = null;
    const outcome = await run(ctx, [
      "--print", "--output-format", "stream-json", "--verbose", "--include-partial-messages",
      // Pinned: otherwise the user's settings.json may name a model that only
      // works through a proxy.
      "--model", model || "sonnet", "--system-prompt-file", systemFile,
      "--tools", "", "--safe-mode", "--strict-mcp-config", "--mcp-config", '{"mcpServers":{}}',
      "--no-session-persistence", "--permission-mode", "dontAsk"
    ], {
      input: userText + ONLY_PROMPT,
      timeoutMs: TIMEOUT_MS.generate,
      onLine(line) {
        const message = parseJson(line);
        if (message?.type === "stream_event" && message.event?.delta?.type === "text_delta") onDelta(message.event.delta.text);
        else if (message?.type === "result") final = message;
      }
    });
    if (outcome.code !== 0 || !final || final.is_error) throw failure(ctx, outcome, final?.is_error ? String(final.result || "") : "");
    return final.result;
  },

  async chatgpt(ctx, { model, system, userText }) {
    const answer = join(ctx.dir, "answer.txt");
    const outcome = await run(ctx, [
      "exec", "--ignore-user-config", "--skip-git-repo-check", "--ephemeral", "--sandbox", "read-only",
      "--disable", "shell_tool", "--disable", "apps", "-c", 'web_search="disabled"', "--color", "never",
      ...(model ? ["--model", model] : []), "--output-last-message", answer, "-"
    ], { input: `${system}\n\n${userText}${ONLY_PROMPT}`, timeoutMs: TIMEOUT_MS.generate });
    if (outcome.code !== 0) throw failure(ctx, outcome);
    return existsSync(answer) ? readFileSync(answer, "utf8") : outcome.stdout;
  },

  async gemini(ctx, { model, system, userText }, onDelta) {
    let final = null;
    const deny = ["command(*)", "read_file(*)", "write_file(*)", "read_url(*)", "execute_url(*)", "mcp(*)"];
    // stream-json input keeps the text off the command line; closing stdin ends
    // the session after this one turn.
    const outcome = await run(ctx, [
      "--input-format", "stream-json", "--output-format", "stream-json", "--no-server", "--sandbox",
      "--settings", JSON.stringify({ permissions: { deny } }), ...(model ? ["--model", model] : [])
    ], {
      input: `${JSON.stringify({ event: "user", message: { content: `${system}\n\n${userText}${ONLY_PROMPT}` } })}\n`,
      timeoutMs: TIMEOUT_MS.generate,
      onLine(line) {
        const message = parseJson(line);
        const step = message?.step_update;
        if (step?.step_type === "agent_response" && step.text_delta) onDelta(step.text_delta);
        else if (message?.event === "result") final = message.result;
      }
    });
    if (outcome.code !== 0 || final?.status !== "SUCCESS") throw failure(ctx, outcome, final?.error || "");
    return final.response;
  }
};

export async function handle(request, send) {
  const { operation, account } = request || {};
  if (!Object.hasOwn(ACCOUNTS, account) || !Object.hasOwn(TIMEOUT_MS, operation)) throw new Error("Unsupported account request.");
  const { bin, cli, label } = ACCOUNTS[account];
  const dirs = searchPath();
  const command = findCli(bin, dirs);
  if (!command) {
    if (operation === "generate") throw new Error(`${cli} is not installed. Install it and sign in, then try again.`);
    return send({ type: "done", installed: false, connected: false, message: `${cli} is not installed on this computer.` });
  }

  // An empty private folder: the CLI starts with nothing of the user's in reach.
  const dir = mkdtempSync(join(tmpdir(), "metaprompt-"));
  try {
    const ctx = { account, label, command, dir, env: childEnv(dirs) };
    if (operation === "login") {
      const outcome = await run(ctx, LOGIN_ARGS[account], { timeoutMs: TIMEOUT_MS.login });
      if (outcome.code !== 0) throw failure(ctx, outcome);
    }
    const connected = await isConnected(ctx);
    if (operation !== "generate") {
      return send({
        type: "done", installed: true, connected,
        message: connected ? `Connected to your ${label} subscription.` : `${cli} is installed but not signed in with a ${label} subscription.`
      });
    }
    if (!connected) throw new Error(`Sign in to your ${label} subscription first (Settings → Sign in).`);

    const { model = "", system, userText } = request;
    if (typeof system !== "string" || typeof userText !== "string" || !userText) throw new Error("Nothing to revise.");
    // Model names become an argument, so nothing that could read as a flag.
    if (typeof model !== "string" || (model && !/^[\w][\w.:/@[\]-]{0,99}$/.test(model))) throw new Error("Invalid model name.");
    const result = await GENERATE[account](ctx, { model, system, userText }, (text) => send({ type: "delta", text }));
    return send({ type: "done", result: String(result || "").trim() });
  } finally {
    rmSync(dir, { recursive: true, force: true, maxRetries: 3 });
  }
}

function writeFrame(message) {
  let body = Buffer.from(JSON.stringify(message), "utf8");
  if (body.length > MAX_FRAME_BYTES) body = Buffer.from(JSON.stringify({ type: "error", error: "The account's answer is too large to pass to the browser." }));
  const header = Buffer.alloc(4);
  header.writeUInt32LE(body.length);
  return new Promise((resolve) => process.stdout.write(Buffer.concat([header, body]), resolve));
}

function main() {
  let buffer = Buffer.alloc(0);
  let started = false;
  const stop = () => { killActive(); process.exitCode = 0; };
  process.stdin.on("data", async (chunk) => {
    if (started) return;
    buffer = Buffer.concat([buffer, chunk]);
    if (buffer.length < 4) return;
    const length = buffer.readUInt32LE(0);
    if (length > MAX_REQUEST_BYTES) {
      started = true;
      await writeFrame({ type: "error", error: "The request is too large." });
      process.exit(1);
    }
    if (buffer.length < 4 + length) return;
    started = true;
    try {
      await handle(parseJson(buffer.subarray(4, 4 + length).toString("utf8")), writeFrame);
    } catch (error) {
      await writeFrame({ type: "error", error: String(error?.message || error) });
    }
    process.exit(0);
  });
  process.stdin.on("end", () => { if (!started) process.exit(0); stop(); });
  process.stdout.on("error", stop); // Chrome closed the port
  process.on("SIGTERM", stop);
}

// Chrome runs this file directly; tests may import it.
if (process.argv[1] && realpathSync(process.argv[1]) === realpathSync(fileURLToPath(import.meta.url))) main();
