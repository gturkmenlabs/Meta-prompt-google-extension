// Offline checks for the subscription accounts: routing, the native host and its
// installer, run against fake CLIs in a temporary home folder.
import assert from 'node:assert/strict';
import { execFileSync, spawn } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { revise, reviseStreamWithFailover } from './api.js';
import { getActiveConfig, getFailoverConfig } from './config.js';
import { callAccount } from './subscription.js';
import { parseCmdShim } from './native/host.mjs';

// ——— Extension side: provider choice and routing ———
let stored = {};
let script = [];
let sent = null;
let disconnectReason = null;
const connectNative = () => {
  let onMessage, onDisconnect;
  return {
    onMessage: { addListener(fn) { onMessage = fn; } },
    onDisconnect: { addListener(fn) { onDisconnect = fn; } },
    disconnect() {},
    postMessage(message) {
      sent = message;
      queueMicrotask(() => {
        script.forEach((m) => onMessage(m));
        if (disconnectReason) { chrome.runtime.lastError = { message: disconnectReason }; onDisconnect(); }
      });
    }
  };
};
globalThis.chrome = { storage: { local: { get: async () => stored } }, runtime: { connectNative } };
let fetches = 0;
globalThis.fetch = async () => { fetches++; throw new Error('Unexpected API request'); };

assert.equal((await getActiveConfig()).provider, 'claude_account', 'A fresh install uses a subscription');
stored = { provider: 'anthropic', anthropicKey: 'a' };
assert.equal((await getActiveConfig()).provider, 'anthropic', 'A saved API-key choice is kept');
stored = { provider: 'chatgpt_account', anthropicKey: 'a', openrouterKey: 'b', crossProviderFallback: true,
  openrouterWorkingModels: [{ id: 'vendor/model' }] };
let plan = await getFailoverConfig();
assert.deepEqual(plan.models, ['default'], 'An account never gets API-key backups, even with cross-provider on');
assert.equal(plan.apiKey, '');

const call = { system: 'S', userText: 'U', apiKeys: { anthropic: 'a', openrouter: 'b' } };
script = [{ type: 'delta', text: 'he' }, { type: 'delta', text: 'llo' }, { type: 'done', result: 'hello' }];
let streamed = '';
const out = await reviseStreamWithFailover({ ...call, provider: 'claude_account', models: ['claude-opus-4-8'], onDelta: (t) => { streamed += t; } });
assert.deepEqual([out.result, streamed], ['hello', 'hello']);
assert.deepEqual([sent.account, sent.operation, sent.model], ['claude', 'generate', 'claude-opus-4-8'], 'A claude-* model stays on the account');
await revise({ ...call, provider: 'chatgpt_account', model: 'default' });
assert.deepEqual([sent.account, sent.model], ['chatgpt', ''], '"default" leaves the model to the CLI');
script = [{ type: 'error', error: 'usage limit reached' }];
await assert.rejects(reviseStreamWithFailover({ ...call, provider: 'gemini_account', models: ['default', 'vendor/model'] }), /usage limit/);
script = []; disconnectReason = 'Specified native messaging host not found.';
await assert.rejects(callAccount('claude_account', 'status'), /bridge is not installed/);
assert.equal(fetches, 0, 'Accounts never touch an API endpoint');

delete chrome.runtime.connectNative;
stored = { provider: 'claude_account' };
assert.equal((await getActiveConfig()).provider, 'anthropic', 'Without native messaging (macOS app) API keys stay the default');

// ——— npm shims on Windows ———
const shim = '@ECHO off\r\nIF EXIST "%dp0%\\node.exe" (\r\n  SET "_prog=%dp0%\\node.exe"\r\n)\r\n"%_prog%"  "%dp0%\\node_modules\\@openai\\codex\\bin\\codex.js" %*\r\n';
assert.deepEqual(parseCmdShim(shim, '/npm'), [process.execPath, join('/npm', 'node_modules', '@openai', 'codex', 'bin', 'codex.js')]);
assert.equal(parseCmdShim('@echo nothing', '/npm'), null);

// ——— Installer and host (POSIX only: the fakes are scripts with a shebang) ———
if (process.platform !== 'win32') {
  const root = dirname(fileURLToPath(import.meta.url));
  const home = mkdtempSync(join(tmpdir(), "metaprompt it's "));
  const bin = join(home, 'fake bin');
  mkdirSync(bin);
  const fake = (name, body) => writeFileSync(join(bin, name), `#!${process.execPath}
const { readFileSync, writeFileSync, existsSync, appendFileSync } = require('node:fs');
const args = process.argv.slice(2);
const after = (flag) => args[args.indexOf(flag) + 1];
const state = (n) => existsSync(${JSON.stringify(home)} + '/' + n);
appendFileSync(${JSON.stringify(home)} + '/calls.jsonl', JSON.stringify({ name: ${JSON.stringify(name)}, args, env: Object.keys(process.env), cwd: process.cwd() }) + '\\n');
const print = (o) => process.stdout.write(JSON.stringify(o) + '\\n');
${body}`, { mode: 0o755 });
  fake('claude', `
if (args[0] === 'auth') print({ loggedIn: true, authMethod: state('claude-api') ? 'api_key' : 'claude.ai' });
else {
  const system = readFileSync(after('--system-prompt-file'), 'utf8'), input = readFileSync(0, 'utf8');
  if (state('claude-limit')) { print({ type: 'result', is_error: true, result: 'usage limit reached' }); process.exit(1); }
  if (state('claude-hang')) { writeFileSync(${JSON.stringify(home)} + '/pid', String(process.pid)); setInterval(() => {}, 1000); }
  else {
    for (const text of ['Çık', 'tı 🌍']) print({ type: 'stream_event', event: { type: 'content_block_delta', delta: { type: 'text_delta', text } } });
    print({ type: 'result', is_error: false, result: 'Çıktı 🌍' + '|' + system + '|' + input.split('\\n')[0] });
  }
}`);
  fake('codex', `
if (args[0] === 'login') console.error(state('codex-api') ? 'Logged in using an API key' : 'Logged in using ChatGPT');
else { const input = readFileSync(0, 'utf8'); console.log('noise'); writeFileSync(after('--output-last-message'), 'codex:' + input.split('\\n')[0]); }`);
  fake('agy', `
if (args[0] === 'login') process.exit(state('agy-out') ? 1 : 0);
const { message } = JSON.parse(readFileSync(0, 'utf8'));
print({ event: 'step_update', step_update: { step_type: 'user_input', text_delta: 'IGNORED' } });
print({ event: 'step_update', step_update: { step_type: 'agent_response', state: 'DONE', text_delta: 'agy' } });
print({ event: 'result', result: { status: 'SUCCESS', response: 'agy:' + message.content.split('\\n')[0] } });`);

  const env = { ...process.env, HOME: home, PATH: `${bin}:${process.env.PATH}` };
  const install = (...args) => execFileSync(process.execPath, [join(root, 'native', 'install.mjs'), ...args], { env, encoding: 'utf8', stdio: 'pipe' });
  try {
    assert.throws(() => install('not-an-id'), /Usage/, 'Installer refuses a malformed extension id');
    const id = 'abcdefghijklmnopabcdefghijklmnop';
    install(id);
    const manifestFile = process.platform === 'darwin'
      ? join(home, 'Library/Application Support/Google/Chrome/NativeMessagingHosts/com.metaprompt.bridge.json')
      : join(home, '.config/google-chrome/NativeMessagingHosts/com.metaprompt.bridge.json');
    const manifest = JSON.parse(readFileSync(manifestFile, 'utf8'));
    assert.deepEqual(manifest.allowed_origins, [`chrome-extension://${id}/`], 'Only this extension may start the host');

    // Start the installed launcher the way Chrome does: minimal PATH, framed JSON,
    // plus API keys that must not reach a CLI.
    const start = () => spawn(manifest.path, [`chrome-extension://${id}/`], {
      env: { HOME: home, PATH: '/usr/bin:/bin', ANTHROPIC_API_KEY: 'x', OPENAI_API_KEY: 'x', CODEX_API_KEY: 'x', GEMINI_API_KEY: 'x', ANTHROPIC_BASE_URL: 'x' }
    });
    const frame = (message) => {
      const body = Buffer.from(JSON.stringify(message));
      const header = Buffer.alloc(4);
      header.writeUInt32LE(body.length);
      return Buffer.concat([header, body]);
    };
    const request = (message) => new Promise((resolve, reject) => {
      const child = start();
      const chunks = [];
      child.stdout.on('data', (c) => chunks.push(c));
      child.on('error', reject);
      child.on('close', () => {
        let data = Buffer.concat(chunks);
        const messages = [];
        while (data.length) {
          const end = 4 + data.readUInt32LE(0);
          messages.push(JSON.parse(data.subarray(4, end)));
          data = data.subarray(end);
        }
        resolve(messages);
      });
      // Split inside the header and inside a multi-byte character.
      const bytes = frame(message);
      child.stdin.write(bytes.subarray(0, 3));
      setTimeout(() => child.stdin.write(bytes.subarray(3)), 20);
    });
    const generate = (account, extra = {}) => request({ operation: 'generate', account, model: '', system: 'SİSTEM', userText: 'metin', ...extra });

    assert.deepEqual((await generate('claude')).map((m) => m.text ?? m.result), ['Çık', 'tı 🌍', 'Çıktı 🌍|SİSTEM|metin'], 'Claude streams, then finishes');
    assert.equal((await generate('chatgpt')).at(-1).result, 'codex:SİSTEM', 'Codex answer comes from its output file, not its log');
    assert.deepEqual((await generate('gemini')).map((m) => m.text ?? m.result), ['agy', 'agy:SİSTEM'], 'Only the agent response is streamed');

    const calls = readFileSync(join(home, 'calls.jsonl'), 'utf8').trim().split('\n').map((l) => JSON.parse(l));
    for (const { env: names, args, cwd } of calls) {
      assert.ok(!names.some((n) => /API_KEY|BASE_URL/.test(n)), 'API keys never reach a CLI');
      assert.ok(!args.join(' ').includes('metin'), 'The source text is never on the command line');
      assert.ok(!existsSync(cwd), 'The private work folder is removed');
    }

    writeFileSync(join(home, 'claude-api'), ''); writeFileSync(join(home, 'codex-api'), ''); writeFileSync(join(home, 'agy-out'), '');
    for (const account of ['claude', 'chatgpt', 'gemini']) {
      assert.match((await generate(account)).at(-1).error, /Sign in to your .* subscription/, `${account}: API-key or missing login is refused`);
      assert.equal((await request({ operation: 'status', account })).at(-1).connected, false);
    }
    rmSync(join(home, 'claude-api'));
    writeFileSync(join(home, 'claude-limit'), '');
    assert.match((await generate('claude')).at(-1).error, /usage limit reached/);
    rmSync(join(home, 'claude-limit'));
    assert.match((await generate('claude', { model: '--dangerously-skip-permissions' })).at(-1).error, /Invalid model/);
    assert.match((await request({ operation: 'shell', account: 'claude' })).at(-1).error, /Unsupported/);

    // Closing the port cancels the running CLI.
    writeFileSync(join(home, 'claude-hang'), '');
    const child = start();
    child.stdin.write(frame({ operation: 'generate', account: 'claude', system: 'S', userText: 'U' }));
    const until = async (test, what) => {
      for (let i = 0; i < 200; i++) { if (test()) return; await new Promise((r) => setTimeout(r, 50)); }
      assert.fail(what);
    };
    const pidFile = join(home, 'pid');
    await until(() => existsSync(pidFile) && readFileSync(pidFile, 'utf8'), 'CLI started');
    const pid = Number(readFileSync(pidFile, 'utf8'));
    child.stdin.end();
    await until(() => { try { process.kill(pid, 0); return false; } catch (_) { return true; } }, 'CLI is stopped when Chrome closes the port');

    install('--uninstall');
    assert.ok(!existsSync(manifestFile) && !existsSync(dirname(manifest.path)), 'Uninstall removes everything');
  } finally {
    rmSync(home, { recursive: true, force: true });
  }
}

console.log('Account checks passed: default provider, routing, no API-key fallback, bridge errors, installer, framing, streaming, key isolation, login gate, cancellation.');
