// Subscription accounts: revisions run through the official CLI the user has
// already signed in to (Claude Code, Codex, Antigravity) instead of an API key.
// A browser extension cannot start a program itself, so the request goes over
// Chrome native messaging to native/host.mjs, which starts the CLI.
//
// The extension never sees a login token: sign-in belongs to each CLI. An account
// failure is reported as is; it never falls back to an API key, because that
// would silently bill the user.

export const NATIVE_HOST = "com.metaprompt.bridge";

// Provider id -> the short account name the native host understands.
export const ACCOUNT_PROVIDERS = {
  claude_account: "claude",
  chatgpt_account: "chatgpt",
  gemini_account: "gemini"
};

// Placeholder model id: let the CLI use its own default model.
export const CLI_DEFAULT_MODEL = "default";

// Slightly above the host's own limits, so its clearer error wins.
const CLIENT_TIMEOUT_MS = { status: 45000, login: 320000, generate: 320000 };

export function isAccountProvider(provider) {
  return Object.hasOwn(ACCOUNT_PROVIDERS, provider);
}

// False in the macOS app (it has its own CLI bridge) and in the offline tests.
export function accountsSupported() {
  return typeof globalThis.chrome?.runtime?.connectNative === "function";
}

function bridgeError(raw) {
  const text = String(raw || "");
  if (/not found|forbidden/i.test(text)) {
    return new Error("The subscription bridge is not installed for this extension. Open Settings and follow the one-time setup.");
  }
  return new Error(`The subscription bridge stopped unexpectedly.${text ? ` ${text}` : ""}`);
}

// One request per native port. Resolves with the host's final message.
export function callAccount(provider, operation, payload = {}, onDelta = () => {}) {
  return new Promise((resolve, reject) => {
    if (!isAccountProvider(provider)) { reject(new Error("Unknown subscription account.")); return; }
    if (!accountsSupported()) { reject(new Error("Subscription accounts are not available here.")); return; }

    const port = chrome.runtime.connectNative(NATIVE_HOST);
    let settled = false;
    const finish = (fn, value) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      try { port.disconnect(); } catch (_) {}
      fn(value);
    };
    const timer = setTimeout(
      () => finish(reject, new Error("The subscription account did not answer in time.")),
      CLIENT_TIMEOUT_MS[operation] || CLIENT_TIMEOUT_MS.status
    );

    port.onMessage.addListener((message) => {
      if (settled) return;
      if (message.type === "delta") {
        try { onDelta(message.text); } catch (error) { finish(reject, error); }
      } else if (message.type === "done") finish(resolve, message);
      else if (message.type === "error") finish(reject, new Error(message.error || "The account request failed."));
    });
    port.onDisconnect.addListener(() => finish(reject, bridgeError(chrome.runtime.lastError?.message)));
    port.postMessage({ operation, account: ACCOUNT_PROVIDERS[provider], ...payload });
  });
}

export async function reviseWithAccount({ provider, model, system, userText, onDelta }) {
  const { result } = await callAccount(provider, "generate", {
    model: model && model !== CLI_DEFAULT_MODEL ? model : "",
    system,
    userText
  }, onDelta);
  const text = String(result || "").trim();
  if (!text) throw new Error("The account returned an empty response.");
  return text;
}
