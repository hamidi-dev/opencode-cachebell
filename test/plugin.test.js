import { test } from "node:test";
import assert from "node:assert/strict";
import childProcess from "node:child_process";
import os from "node:os";
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import plugin from "../index.js";
import { notify } from "../notify.js";
import tui from "../tui.js";
import { CacheBellRPC } from "../rpc.js";

const NOW = 1_800_000_000_000;
const claude = { providerID: "anthropic", id: "claude-sonnet-4-6" };
const gpt = { providerID: "openai", id: "gpt-6-astra" };
const flush = async () => { for (let i = 0; i < 8; i++) await Promise.resolve(); };

async function setup(t, { config, platform = "darwin", release = "", get,
    fail = () => false, failureCode = "ENOENT" } = {}) {
  t.mock.timers.enable({ apis: ["Date", "setTimeout"], now: NOW });
  t.mock.method(os, "platform", () => platform);
  t.mock.method(os, "release", () => release);
  const calls = [];
  const logs = [];
  t.mock.method(childProcess, "execFile", (command, args, options, callback) => {
    calls.push({ command, args, options });
    callback(fail(command) ? Object.assign(new Error("not available"), { code: failureCode }) : null,
      command === "wslpath" ? "\\\\wsl.localhost\\Ubuntu\\home\\User Name\\sounds\\pulse.wav\n" : "");
  });
  const hooks = await plugin.server({
    directory: "/projects/example",
    client: {
      session: { get: get || (async ({ path }) => ({ data: { id: path.id, title: "Resumed" } })) },
      app: { log: async ({ body }) => { logs.push(body.message); } },
    },
  }, config);
  t.after(() => hooks.dispose?.());
  const event = (type, properties) => hooks.event({ event: { type, properties } });
  const create = (id = "root", parentID) => event("session.created", { info: { id, parentID, title: id } });
  const status = (type, id = "root") => event("session.status", { sessionID: id, status: { type } });
  const start = async (model = claude, id = "root", messageID = "message", agent = "build") => {
    await event("message.updated", { info: {
      id: messageID, sessionID: id, role: "assistant", modelID: model.id,
      agent, time: { created: Date.now() },
    } });
    await hooks["chat.headers"]({ sessionID: id, model, agent }, { headers: {} });
  };
  const complete = (model = claude, id = "root", messageID = "message", extra = {}) =>
    event("message.updated", { info: {
      id: messageID, sessionID: id, role: "assistant", modelID: model.id,
      time: { created: NOW, completed: Date.now() }, tokens: { cache: { read: 100, write: 0 } },
      ...extra,
    } });
  const finish = async (...args) => { await complete(...args); await status("idle", args[1]); };
  const advance = async (ms) => { t.mock.timers.tick(ms); await flush(); };
  return { hooks, calls, logs, event, create, status, start, complete, finish, advance };
}

test("Claude warns from request start, once, not from response completion", async (t) => {
  const s = await setup(t);
  await s.create();
  await s.start();
  await s.advance(120_000);
  await s.finish();
  await s.advance(59_999);
  assert.equal(s.calls.length, 0);
  await s.advance(1);
  assert.deepEqual(s.calls.map((c) => c.command), ["osascript", "afplay"]);
  assert.equal(s.calls[1].args[0], fileURLToPath(new URL("../sounds/pulse.wav", import.meta.url)));
  assert.equal(s.calls[0].args.at(-2), "CacheBell - example");
  assert.match(s.calls[0].args.at(-1), /~2m 0s/);
  await s.complete();
  await s.status("idle");
  await s.advance(500_000);
  assert.equal(s.calls.length, 2);
});

test("modern OpenAI uses a 28-minute warning", async (t) => {
  const s = await setup(t);
  await s.create();
  await s.start(gpt);
  await s.finish(gpt);
  await s.advance(1_679_999);
  assert.equal(s.calls.length, 0);
  await s.advance(1);
  assert.equal(s.calls.length, 2);
});

test("each tool-loop request replaces the deadline; tools and status do not refresh it", async (t) => {
  const s = await setup(t);
  await s.create();
  await s.start();
  await s.complete();
  await s.advance(120_000);
  await s.start(claude, "root", "next");
  await s.advance(120_000);
  await s.finish(claude, "root", "next");
  await s.advance(59_999);
  assert.equal(s.calls.length, 0);
  await s.advance(1);
  assert.equal(s.calls.length, 2);
});

test("busy defers warning and idle reports actual remaining time", async (t) => {
  const s = await setup(t);
  await s.create();
  await s.start();
  await s.advance(240_000);
  assert.equal(s.calls.length, 0);
  await s.finish();
  assert.match(s.calls[0].args.at(-1), /~1m 0s/);
});

test("expired responses and sleep past expiry never ring", async (t) => {
  const s = await setup(t);
  await s.create();
  await s.start();
  await s.advance(360_000);
  await s.finish();
  await s.start(claude, "root", "next");
  await s.finish(claude, "root", "next");
  await s.advance(360_000);
  assert.equal(s.calls.length, 0);
});

test("real busy without a conversational request suppresses alerts until idle", async (t) => {
  const s = await setup(t);
  await s.create();
  await s.start();
  await s.finish();
  await s.advance(170_000);
  await s.status("busy");
  await s.advance(60_000);
  assert.equal(s.calls.length, 0);
  await s.status("idle");
  assert.equal(s.calls.length, 2);
  assert.match(s.calls[0].args.at(-1), /~1m 10s/);
});

test("compaction does not refresh the timer or let alerts through while busy", async (t) => {
  const s = await setup(t);
  await s.create();
  await s.start();
  await s.finish();
  await s.advance(170_000);
  await s.status("busy");
  await s.hooks["chat.headers"]({ sessionID: "root", model: gpt, agent: "compaction" });
  await s.advance(180_000);
  await s.status("idle");
  assert.equal(s.calls.length, 0);
});

test("subagents and title requests do not change the root model or deadline", async (t) => {
  const s = await setup(t);
  await s.create();
  await s.create("child", "root");
  await s.start(gpt);
  await s.finish(gpt);
  await s.advance(60_000);
  await s.start(claude, "child");
  await s.finish(claude, "child");
  await s.hooks["chat.headers"]({ sessionID: "root", model: claude, agent: "title" });
  await s.advance(180_000);
  assert.equal(s.calls.length, 0);
  await s.advance(1_440_000);
  assert.equal(s.calls.length, 2);
  assert.match(s.calls[0].args.at(-1), /gpt-6-astra/);
});

test("resumed roots are resolved without blocking requests, unknown ancestry stays silent", async (t) => {
  const s = await setup(t, { get: async ({ path }) => {
    if (path.id === "unknown") throw new Error("offline");
    return { data: { id: path.id, parentID: path.id === "child" ? "root" : undefined } };
  } });
  for (const id of ["root", "child", "unknown"]) {
    await s.start(claude, id);
    await s.finish(claude, id);
  }
  await flush();
  await s.advance(180_000);
  assert.equal(s.calls.length, 2);
});

test("failed/uncached requests and retry backoff do not arm warnings", async (t) => {
  const s = await setup(t);
  for (const id of ["error", "uncached", "retry"]) {
    await s.create(id);
    await s.start(claude, id);
  }
  await s.finish(claude, "error", "message", { error: { name: "APIError" } });
  await s.finish(claude, "uncached", "message", { tokens: { cache: { read: 0, write: 0 } } });
  await s.status("retry", "retry");
  await s.advance(180_000);
  assert.equal(s.calls.length, 0);
});

test("model switches replace timers; aliases use API ids; overrides take precedence", async (t) => {
  const s = await setup(t, { config: { ttlSeconds: { "proxy/my-model": 600 } } });
  await s.create();
  await s.start(claude);
  await s.finish(claude);
  await s.advance(60_000);
  const model = { providerID: "proxy", id: "my-model", api: { id: "claude-opus-5" } };
  await s.start(model, "root", "next");
  await s.finish(model, "root", "next");
  await s.advance(479_999);
  assert.equal(s.calls.length, 0);
  await s.advance(1);
  assert.equal(s.calls.length, 2);
});

test("unknown/older models are skipped unless explicitly configured", async (t) => {
  const s = await setup(t, { config: { ttlSeconds: { "openai/gpt-5.4": 1800 } } });
  for (const id of ["gpt-5.4", "gpt-5.5", "llama-4"]) {
    const model = { providerID: "openai", id };
    await s.create(id);
    await s.start(model, id);
    await s.finish(model, id);
  }
  await s.advance(1_680_000);
  assert.equal(s.calls.length, 2);
  assert.match(s.calls[0].args.at(-1), /gpt-5.4/);
});

test("deletion and disposal cancel timers and ignore late lookups", async (t) => {
  let resolve;
  const s = await setup(t, { get: () => new Promise((r) => { resolve = r; }) });
  await s.start();
  await s.finish();
  await s.event("session.deleted", { info: { id: "root" } });
  resolve({ data: { id: "root" } });
  await flush();
  await s.create();
  await s.start();
  await s.finish();
  await s.advance(180_000);
  assert.equal(s.calls.length, 0);
  await s.create("second");
  await s.start(claude, "second");
  await s.finish(claude, "second");
  await s.hooks.dispose();
  await s.advance(180_000);
  assert.equal(s.calls.length, 0);
});

test("WSL uses encoded Windows PowerShell, falling back when PATH omits it", async (t) => {
  const s = await setup(t, { platform: "linux", release: "6.6.87.2-microsoft-standard-WSL2",
    fail: (command) => command === "powershell.exe" });
  await s.create();
  await s.event("session.updated", { info: { id: "root", title: "Quotes ' ; $(bad)\nUnicode: 日本語" } });
  await s.start();
  await s.finish();
  await s.advance(180_000);
  assert.deepEqual(s.calls.map((c) => c.command), ["wslpath", "powershell.exe",
    "/mnt/c/Windows/System32/WindowsPowerShell/v1.0/powershell.exe"]);
  assert.equal(s.calls[0].args[0], "-w");
  assert.equal(s.calls[0].args[1], fileURLToPath(new URL("../sounds/pulse.wav", import.meta.url)));
  const script = Buffer.from(s.calls[1].args.at(-1), "base64").toString("utf16le");
  assert.match(script, /SoundPlayer/);
  assert.match(script, /PlaySync/);
  assert.match(script, /ShowBalloonTip/);
  assert.ok(!script.includes("$(bad)"));
  const data = JSON.parse(Buffer.from(script.match(/FromBase64String\('([^']+)'/)[1], "base64").toString());
  assert.match(data.message, /日本語/);
  assert.equal(data.soundFile, "\\\\wsl.localhost\\Ubuntu\\home\\User Name\\sounds\\pulse.wav");
  assert.equal(s.calls[0].options.windowsHide, true);
});

test("native Windows uses PowerShell and honors sound-only configuration", async (t) => {
  const s = await setup(t, { platform: "win32", config: { notification: false } });
  await s.create();
  await s.start();
  await s.finish();
  await s.advance(180_000);
  assert.equal(s.calls.length, 1);
  assert.equal(s.calls[0].command, "powershell.exe");
  const script = Buffer.from(s.calls[0].args.at(-1), "base64").toString("utf16le");
  assert.match(script, /SoundPlayer/);
  assert.match(script, /PlaySync/);
  assert.doesNotMatch(script, /ShowBalloonTip/);
});

test("notification failures are logged, never retried or thrown into OpenCode", async (t) => {
  const s = await setup(t, { fail: () => true });
  await s.create();
  await s.start();
  await s.finish();
  await s.advance(180_000);
  assert.equal(s.logs.length, 1);
  await s.status("idle");
  assert.equal(s.calls.length, 2);
});

test("invalid options disable the plugin without breaking OpenCode", async (t) => {
  const s = await setup(t, { config: { warningSeconds: -1 } });
  assert.deepEqual(s.hooks, {});
  assert.equal(s.logs.length, 1);
});

for (const sound of ["pulse", "chime", "knock", "sheep", "sheep-close", "sheep-field", "cat-meow", "rooster-crow", "horse-neigh", "cow-moo", true, false]) {
  test(`macOS sound selection: ${sound}`, async (t) => {
    const s = await setup(t, { config: { sound } });
    await s.create();
    await s.start();
    await s.finish();
    await s.advance(180_000);
    assert.equal(s.calls[0].command, "osascript");
    if (sound === false) {
      assert.equal(s.calls.length, 1);
    } else {
      assert.equal(s.calls[1].command, "afplay");
      assert.equal(s.calls[1].args[0], fileURLToPath(new URL(
         `../sounds/${sound === true ? "pulse" : sound === "sheep" ? "sheep-field" : sound}.wav`, import.meta.url,
      )));
    }
  });
}

test("invalid sound names and path traversal disable the plugin", async (t) => {
  const s = await setup(t, { config: { sound: "../../other" } });
  assert.deepEqual(s.hooks, {});
  assert.equal(s.logs.length, 1);
  assert.equal(s.calls.length, 0);
});

test("Linux plays the selected bundled WAV", async (t) => {
  const s = await setup(t, { platform: "linux", config: { sound: "knock" } });
  await s.create();
  await s.start();
  await s.finish();
  await s.advance(180_000);
  assert.equal(s.calls[1].command, "canberra-gtk-play");
  assert.deepEqual(s.calls[1].args, ["-f", fileURLToPath(new URL("../sounds/knock.wav", import.meta.url))]);
});

test("Windows passes the chosen bundled sound as data, not executable code", async (t) => {
  const s = await setup(t, { platform: "win32", config: { sound: "chime" } });
  await s.create();
  await s.start();
  await s.finish();
  await s.advance(180_000);
  const script = Buffer.from(s.calls[0].args.at(-1), "base64").toString("utf16le");
  const data = JSON.parse(Buffer.from(script.match(/FromBase64String\('([^']+)'/)[1], "base64").toString());
  assert.equal(data.soundFile, fileURLToPath(new URL("../sounds/chime.wav", import.meta.url)));
  assert.doesNotMatch(script, /chime\.wav/);
  assert.match(script, /catch \{ \$soundFailed = \$true \}/);
});

test("WSL path translation failure still delivers a notification and logs failed sound", async (t) => {
  const s = await setup(t, { platform: "linux", release: "microsoft",
    fail: (command) => command === "wslpath" });
  await s.create();
  await s.start();
  await s.finish();
  await s.advance(180_000);
  assert.deepEqual(s.calls.map((c) => c.command), ["wslpath", "powershell.exe"]);
  const script = Buffer.from(s.calls[1].args.at(-1), "base64").toString("utf16le");
  assert.match(script, /ShowBalloonTip/);
  assert.doesNotMatch(script, /SoundPlayer/);
  assert.equal(s.logs.length, 1);
});

test("WSL sound off needs no path translation", async (t) => {
  const s = await setup(t, { platform: "linux", release: "microsoft", config: { sound: false } });
  await s.create();
  await s.start();
  await s.finish();
  await s.advance(180_000);
  assert.deepEqual(s.calls.map((c) => c.command), ["powershell.exe"]);
  const script = Buffer.from(s.calls[0].args.at(-1), "base64").toString("utf16le");
  assert.doesNotMatch(script, /SoundPlayer/);
});

test("PowerShell runtime failures do not retry and duplicate notifications", async (t) => {
  const s = await setup(t, { platform: "linux", release: "microsoft",
    fail: (command) => command === "powershell.exe", failureCode: 1 });
  await s.create();
  await s.start();
  await s.finish();
  await s.advance(180_000);
  assert.deepEqual(s.calls.map((c) => c.command), ["wslpath", "powershell.exe"]);
  assert.equal(s.logs.length, 1);
});

test("bundled sounds are non-clipping PCM WAVs usable by Windows SoundPlayer", () => {
  for (const sound of ["pulse", "chime", "knock", "sheep-close", "sheep-field", "cat-meow", "rooster-crow", "horse-neigh", "cow-moo"]) {
    const wav = readFileSync(new URL(`../sounds/${sound}.wav`, import.meta.url));
    assert.equal(wav.toString("ascii", 0, 4), "RIFF");
    assert.equal(wav.readUInt32LE(4), wav.length - 8);
    assert.equal(wav.toString("ascii", 8, 16), "WAVEfmt ");
    assert.equal(wav.readUInt32LE(16), 16);
    assert.equal(wav.readUInt16LE(20), 1);
    assert.equal(wav.readUInt16LE(22), 1);
    assert.equal(wav.readUInt32LE(24), 44100);
    assert.equal(wav.readUInt16LE(34), 16);
    assert.equal(wav.toString("ascii", 36, 40), "data");
    assert.equal(wav.readUInt32LE(40), wav.length - 44);
    const maxDuration = sound === "rooster-crow" ? 4 :
      sound.startsWith("sheep-") || ["cat-meow", "cow-moo"].includes(sound) ? 3 :
      sound === "horse-neigh" ? 1.5 : 1;
    assert.ok((wav.length - 44) / 88200 <= maxDuration);
    let peak = 0;
    for (let offset = 44; offset < wav.length; offset += 2) {
      peak = Math.max(peak, Math.abs(wav.readInt16LE(offset)));
    }
    assert.ok(peak > 1000 && peak < 20000);
    if (sound.startsWith("sheep-")) {
      assert.ok(peak >= 7000 && peak < 10000, `${sound} should remain quieter than the other sounds`);
    }
    if (["cat-meow", "rooster-crow", "horse-neigh", "cow-moo"].includes(sound)) {
      assert.ok(peak >= 4000 && peak < 10000, `${sound} should have a quiet but audible peak`);
    }
  }
});

// --- OpenCode 2 ------------------------------------------------------------
//
// The same state machine, driven through the version 2 surface: a model.request
// hook instead of chat.headers, an event stream instead of an event hook, and a
// session lookup that also reports which directory a session belongs to.

function stream() {
  const queued = [];
  let waiting;
  return {
    push(event) {
      if (waiting) {
        const resolve = waiting;
        waiting = undefined;
        resolve({ value: event, done: false });
        return;
      }
      queued.push(event);
    },
    iterable: {
      [Symbol.asyncIterator]: () => ({
        next: () => queued.length
          ? Promise.resolve({ value: queued.shift(), done: false })
          : new Promise((resolve) => { waiting = resolve; }),
        return: () => Promise.resolve({ value: undefined, done: true }),
      }),
    },
  };
}

async function setupV2(t, { config = { sessionScope: "all" }, directory = "/projects/example", get,
    generate, models } = {}) {
  t.mock.timers.enable({ apis: ["Date", "setTimeout"], now: NOW });
  t.mock.method(os, "platform", () => "darwin");
  t.mock.method(os, "release", () => "");
  const calls = [];
  const logs = [];
  t.mock.method(childProcess, "execFile", (command, args, options, callback) => {
    calls.push({ command, args, options });
    callback(null, "");
  });
  t.mock.method(console, "warn", (message) => { logs.push(message); });

  const events = stream();
  const hooks = {};
  const commands = {};
  const pings = [];
  let methods;
  const cleanup = await plugin.setup({
    options: config,
    location: { directory },
    session: {
      get: get || (async ({ sessionID }) => ({
        id: sessionID, title: "Resumed", location: { directory },
      })),
      hook: async (name, handler) => { hooks[name] = handler; },
      ...(generate && { generate: async (input) => { pings.push({ ...input, at: Date.now() }); return generate(input); } }),
    },
    ...(models && { model: { list: async () => ({ data: models }) } }),
    command: { transform: async (callback) => callback({ add: (definition) => {
      commands[definition.name] = definition;
    } }) },
    event: { subscribe: () => events.iterable },
    rpc: { register: async (definition, handlers) => {
      assert.equal(definition, CacheBellRPC);
      methods = handlers;
      return { dispose: async () => {} };
    } },
  });
  t.after(() => cleanup?.());
  await flush();

  const emit = async (type, data) => { events.push({ type, data }); await flush(); };
  const request = async (model = claude, sessionID = "root", kind = "primary") => {
    // A disabled plugin registers no hook; the callers still drive the sequence.
    await hooks["model.request"]?.({ sessionID, model, kind, agent: "build", headers: {} });
    await flush();
  };
  const cached = (sessionID = "root", cache = { read: 100, write: 0 }) =>
    emit("session.usage.updated", { sessionID, tokens: { cache } });
  const idle = (sessionID = "root") => emit("session.execution.succeeded", { sessionID });
  const advance = async (ms) => { t.mock.timers.tick(ms); await flush(); };
  const notifications = () => calls.filter((call) => call.command === "osascript");
  const collect = async (sessionIDs = ["root"]) => methods.collect({ sessionIDs });
  const keepwarmStatus = async (sessionIDs = ["root"]) => methods.keepwarmStatus({ sessionIDs });
  const keepwarm = async (text = "", sessionID = "root") => {
    await commands.keepwarm.execute({ sessionID, prompt: { text }, delivery: "steer" });
    await flush();
    return (await collect([sessionID])).notices?.map((n) => n.message) ?? [];
  };
  return { calls, logs, emit, request, cached, idle, advance, notifications, collect, cleanup,
    commands, pings, keepwarm, keepwarmStatus };
}

function setupUI(t, s, { open = ["root"], tabsEnabled = true, route = { type: "session", sessionID: "root" },
    collect = s.collect, sessions = {} } = {}) {
  const state = { open, tabsEnabled, route };
  const requests = [];
  const toasts = [];
  const cleanup = tui.setup({
    client: { rpc: (definition) => {
      assert.equal(definition, CacheBellRPC);
      return { collect: async ({ sessionIDs }, options) => {
        requests.push({ sessionIDs, options });
        return collect(sessionIDs, options);
      } };
    } },
    ui: {
      tabs: { enabled: () => state.tabsEnabled, list: () => state.open.map((sessionID) => ({ sessionID })) },
      router: { current: () => state.route },
      toast: { show: (options) => toasts.push(options) },
    },
    data: { session: {
      get: (id) => sessions[id] || { location: { directory: "/projects/example" } },
      root: (id) => id === "child" ? "root" : id,
    } },
  });
  t.after(cleanup);
  return { state, cleanup, requests, toasts };
}

async function arm(s, model = claude, id = "root") {
  await s.request(model, id);
  await s.cached(id);
  await s.idle(id);
}

test("OpenCode 2 defaults to silence without an open client, while preserving the cache deadline", async (t) => {
  const s = await setupV2(t, { config: {} });
  await arm(s);
  await s.advance(180_000);
  assert.equal(s.calls.length, 0);
  assert.deepEqual(await s.collect([]), { warnings: [] });
  const { warnings } = await s.collect();
  assert.equal(warnings.length, 1);
  assert.match(warnings[0].message, /~2m 0s/);
  assert.equal(s.calls.length, 0, "collecting never delivers on the server");
  assert.deepEqual(await s.collect(), { warnings: [] }, "another client cannot claim it again");
});

test("OpenCode 2 open scope keeps tab switches audible and closed tabs silent", async (t) => {
  const s = await setupV2(t, { config: {} });
  const ui = setupUI(t, s, { open: ["root", "closed"], route: { type: "session", sessionID: "closed" } });
  await arm(s);
  await arm(s, claude, "closed");
  ui.state.open = ["root"];
  ui.state.route = { type: "home" }; // Root is an open background tab.
  await s.advance(180_000);
  assert.equal(s.notifications().length, 1);
  assert.match(s.notifications()[0].args.at(-1), /Resumed/);
  const { warnings } = await s.collect(["closed"]);
  assert.equal(warnings.length, 1, "the closed tab was never collected by the TUI");
});

test("OpenCode 2 open scope reopens an unexpired window but never rings an expired one", async (t) => {
  const s = await setupV2(t, { config: {} });
  const ui = setupUI(t, s, { open: [] });
  await arm(s);
  await arm(s, claude, "expired");
  await s.advance(200_000);
  assert.equal(s.calls.length, 0);
  ui.state.open = ["root"];
  await s.advance(1_000);
  assert.equal(s.notifications().length, 1);
  assert.match(s.notifications()[0].args.at(-1), /~1m 39s/);
  await s.advance(100_000);
  ui.state.open = ["expired"];
  await s.advance(1_000);
  assert.equal(s.notifications().length, 1);
});

test("OpenCode 2 open scope rejects busy, unconfirmed, child and foreign-location windows", async (t) => {
  const s = await setupV2(t, { config: {} });
  await s.emit("session.created", { sessionID: "child", parentID: "root", location: { directory: "/projects/example" } });
  await s.emit("session.created", { sessionID: "foreign", location: { directory: "/projects/other" } });
  await arm(s, claude, "child");
  await arm(s, claude, "foreign");
  await s.request(claude, "uncached");
  await s.idle("uncached");
  await s.request(claude, "busy");
  await s.cached("busy");
  await s.advance(180_000);
  assert.deepEqual(await s.collect(["child", "foreign", "uncached", "busy", "missing"]), { warnings: [] });
  await s.idle("busy");
  assert.equal((await s.collect(["busy", "busy"])).warnings.length, 1);
});

test("OpenCode 2 two clients play only one warning; closing the last client leaves the server silent", async (t) => {
  const s = await setupV2(t, { config: {} });
  const first = setupUI(t, s);
  const second = setupUI(t, s);
  await arm(s);
  await s.advance(180_000);
  assert.equal(s.notifications().length, 1);
  first.cleanup();
  second.cleanup();
  await arm(s);
  await s.advance(180_000);
  assert.equal(s.notifications().length, 1);
  await s.cleanup();
  assert.deepEqual(await s.collect(), { warnings: [] });
});

for (const action of ["close tab", "close client"]) {
  test(`OpenCode 2 does not deliver a response that arrives after ${action}`, async (t) => {
    const s = await setupV2(t, { config: {} });
    let resolve;
    const ui = setupUI(t, s, { collect: () => new Promise((done) => { resolve = done; }) });
    await flush();
    if (action === "close tab") ui.state.open = [];
    else ui.cleanup();
    resolve({ warnings: [{ sessionID: "root", title: "CacheBell", message: "Due", sound: "pulse", notification: true }] });
    await flush();
    assert.equal(s.calls.length, 0);
    if (action === "close client") {
      assert.equal(ui.requests[0].options.signal.aborted, true);
      await s.advance(10_000);
      assert.equal(ui.requests.length, 1);
    }
  });
}

test("OpenCode 2 without tabs uses only the viewed root session", async (t) => {
  const s = await setupV2(t, { config: {} });
  const ui = setupUI(t, s, { tabsEnabled: false, open: ["other"], route: { type: "session", sessionID: "child" } });
  await arm(s);
  await arm(s, claude, "other");
  await s.advance(180_000);
  assert.equal(s.notifications().length, 1);
  assert.deepEqual(ui.requests.at(-1).sessionIDs, ["root"]);
  await arm(s);
  ui.state.route = { type: "home" };
  await s.advance(180_000);
  assert.equal(s.notifications().length, 1);
});

test("OpenCode 2 routes tabs to their own locations and skips unavailable metadata", async (t) => {
  const s = await setupV2(t, { config: {} });
  const ui = setupUI(t, s, {
    open: ["root", "foreign", "another", "missing"],
    sessions: {
      foreign: { location: { directory: "/projects/other" } },
      another: { location: { directory: "/projects/example" } },
      missing: {},
    },
    collect: async () => ({ warnings: [] }),
  });
  await flush();
  assert.deepEqual(ui.requests.map((request) => [request.sessionIDs, request.options.location]), [
    [["root", "another"], { directory: "/projects/example" }],
    [["foreign"], { directory: "/projects/other" }],
  ]);
});

test("OpenCode 2 all scope retains server delivery without duplicate client delivery", async (t) => {
  const s = await setupV2(t, { config: { sessionScope: "all" } });
  setupUI(t, s);
  await arm(s);
  await s.advance(180_000);
  assert.equal(s.notifications().length, 1);
  assert.deepEqual(await s.collect(), { warnings: [] });
});

test("a WSL tab closed during path translation does not launch PowerShell", async (t) => {
  t.mock.method(os, "platform", () => "linux");
  t.mock.method(os, "release", () => "microsoft-standard-WSL2");
  const calls = [];
  let translated;
  t.mock.method(childProcess, "execFile", (command, args, options, callback) => {
    calls.push(command);
    translated = callback;
  });
  let open = true;
  const result = notify("CacheBell", "Due", { sound: "pulse", notification: true }, { active: () => open });
  open = false;
  translated(null, "C:\\sounds\\pulse.wav\n");
  assert.equal(await result, true);
  assert.deepEqual(calls, ["wslpath"]);
});

test("invalid session scope disables the plugin", async (t) => {
  const s = await setupV2(t, { config: { sessionScope: "closed" } });
  await arm(s);
  await s.advance(180_000);
  assert.equal(s.calls.length, 0);
  assert.match(s.logs.join("\n"), /Invalid CacheBell configuration/);
});

test("OpenCode 2: a confirmed Claude window rings two minutes before it closes", async (t) => {
  const s = await setupV2(t);
  await s.emit("session.created", {
    sessionID: "root", title: "Root", location: { directory: "/projects/example" },
  });
  await s.request();
  await s.cached();
  await s.idle();
  await s.advance(179_000);
  assert.equal(s.notifications().length, 0);
  await s.advance(1_000);
  assert.equal(s.notifications().length, 1);
  assert.match(s.notifications()[0].args.at(-1), /claude-sonnet-4-6: ~2m 0s cache window remaining/);
  // Once per window, not once per timer tick.
  await s.advance(60_000);
  assert.equal(s.notifications().length, 1);
});

test("OpenCode 2: an unconfirmed window stays silent", async (t) => {
  const s = await setupV2(t);
  await s.emit("session.created", {
    sessionID: "root", location: { directory: "/projects/example" },
  });
  await s.request();
  await s.idle();
  await s.advance(600_000);
  assert.equal(s.notifications().length, 0);
});

test("OpenCode 2: auxiliary requests never arm a window", async (t) => {
  const s = await setupV2(t);
  await s.emit("session.created", {
    sessionID: "root", location: { directory: "/projects/example" },
  });
  for (const kind of ["title", "compaction", "generate"]) await s.request(claude, "root", kind);
  await s.cached();
  await s.idle();
  await s.advance(600_000);
  assert.equal(s.notifications().length, 0);
});

test("OpenCode 2: only the instance owning the session rings", async (t) => {
  // Version 2 runs one plugin instance per location against one shared event
  // stream, so every other instance must ignore this session entirely.
  const s = await setupV2(t, { directory: "/projects/other" });
  await s.emit("session.created", {
    sessionID: "root", location: { directory: "/projects/example" },
  });
  await s.request();
  await s.cached();
  await s.idle();
  await s.advance(600_000);
  assert.equal(s.notifications().length, 0);
});

test("OpenCode 2: subagent sessions never ring", async (t) => {
  const s = await setupV2(t);
  await s.emit("session.created", {
    sessionID: "child", parentID: "root", location: { directory: "/projects/example" },
  });
  await s.request(claude, "child");
  await s.cached("child");
  await s.idle("child");
  await s.advance(600_000);
  assert.equal(s.notifications().length, 0);
});

test("OpenCode 2: work defers the bell, and a modern OpenAI window is longer", async (t) => {
  const s = await setupV2(t);
  await s.emit("session.created", {
    sessionID: "root", title: "Root", location: { directory: "/projects/example" },
  });
  await s.request(gpt);
  await s.cached();
  // Still working when the warning would have been due.
  await s.emit("session.execution.started", { sessionID: "root" });
  await s.advance(1_700_000);
  assert.equal(s.notifications().length, 0);
  await s.idle();
  await s.advance(0);
  assert.equal(s.notifications().length, 1);
  assert.match(s.notifications()[0].args.at(-1), /gpt-6-astra: ~1m 40s cache window remaining/);
});

test("OpenCode 2: someone at the keyboard is not told about their own window", async (t) => {
  const s = await setupV2(t);
  await s.emit("session.created", {
    sessionID: "root", location: { directory: "/projects/example" },
  });
  await s.request();
  await s.cached();
  await s.emit("permission.asked", { sessionID: "root" });
  await s.advance(600_000);
  assert.equal(s.notifications().length, 0);
});

for (const type of ["session.execution.interrupted", "session.execution.failed"]) {
  test(`OpenCode 2: ${type} abandons the window`, async (t) => {
    const s = await setupV2(t);
    await s.emit("session.created", {
      sessionID: "root", location: { directory: "/projects/example" },
    });
    await s.request();
    await s.cached();
    await s.emit(type, { sessionID: "root" });
    await s.idle();
    await s.advance(600_000);
    assert.equal(s.notifications().length, 0);
  });
}

test("OpenCode 2: a resumed session is resolved through the session lookup", async (t) => {
  const s = await setupV2(t, {
    get: async ({ sessionID }) => ({
      id: sessionID, title: "Resumed", location: { directory: "/projects/example" },
    }),
  });
  await s.request();
  await s.cached();
  await s.idle();
  await s.advance(180_000);
  assert.equal(s.notifications().length, 1);
  assert.match(s.notifications()[0].args.at(-1), /Resumed - claude-sonnet-4-6/);
});

test("OpenCode 2: invalid options disable the plugin without breaking OpenCode", async (t) => {
  const s = await setupV2(t, { config: { warningSeconds: -1 } });
  await s.request();
  await s.cached();
  await s.idle();
  await s.advance(600_000);
  assert.equal(s.notifications().length, 0);
  assert.match(s.logs.join("\n"), /Invalid CacheBell configuration/);
});

test("OpenCode 2: a rename never adopts a session this instance does not own", async (t) => {
  const s = await setupV2(t, { directory: "/projects/other" });
  await s.emit("session.created", {
    sessionID: "root", location: { directory: "/projects/example" },
  });
  await s.request();
  await s.cached();
  await s.emit("session.renamed", { sessionID: "root", title: "Renamed" });
  await s.idle();
  await s.advance(600_000);
  assert.equal(s.notifications().length, 0);
});

const warmHit = async () => ({ tokens: { cache: { read: 50_000, write: 0 } } });
const hourModels = [{ providerID: "anthropic", id: "claude-sonnet-4-6", settings: { cache: { ttl: "1h" } } }];

test("keepwarm pings at 90% of the model's configured cache.ttl and silences the bell", async (t) => {
  const s = await setupV2(t, { generate: warmHit, models: hourModels });
  await arm(s);
  assert.deepEqual(await s.keepwarm(), [`Keepwarm on until ${new Date(NOW + 8 * 3_600_000).toTimeString().slice(0, 5)}, pinging every ~54m`]);
  await s.advance(54 * 60_000 - 1_000);
  assert.equal(s.pings.length, 0);
  await s.advance(1_000);
  assert.equal(s.pings.length, 1);
  assert.equal(s.pings[0].sessionID, "root");
  assert.match(s.pings[0].prompt, /Reply with exactly: OK/);
  // The ping renews the window, so the next one is 54 minutes after it, not after the request.
  await s.advance(54 * 60_000 - 1_000);
  assert.equal(s.pings.length, 1);
  await s.advance(1_000);
  assert.equal(s.pings.length, 2);
  assert.equal(s.notifications().length, 0, "a warm session never rings");
});

test("keepwarm toggles, takes a duration, and rejects nonsense", async (t) => {
  const s = await setupV2(t, { generate: warmHit, models: hourModels });
  await arm(s);
  assert.match((await s.keepwarm("2h"))[0], /^Keepwarm on until \d\d:\d\d, pinging every ~54m$/);
  await s.advance(54 * 60_000);
  assert.deepEqual(await s.keepwarm(), ["Keepwarm off after 1 ping"]);
  await s.advance(3 * 3_600_000);
  assert.equal(s.pings.length, 1);
  assert.match((await s.keepwarm("soon"))[0], /unknown argument "soon"/);
  assert.deepEqual(await s.keepwarm("off"), ["Keepwarm was not on"]);
});

test("keepwarm status reports the session's state without changing the schedule", async (t) => {
  const s = await setupV2(t, { generate: warmHit });
  assert.deepEqual(await s.keepwarm("status"), ["Keepwarm is off"]);
  await s.keepwarm("10m");
  assert.match((await s.keepwarm("status"))[0], /10m more .*0 successful pings .*waiting/);
  await arm(s);
  assert.deepEqual((await s.collect(["root", "other"])).keepwarm, [{ sessionID: "root", remainingMs: 600_000 }]);
  assert.equal((await s.collect(["other"])).keepwarm, undefined);
  assert.match((await s.keepwarm("status"))[0], /next ping in ~4m 30s$/);
  assert.deepEqual(await s.keepwarm("status", "other"), ["Keepwarm is off"]);
  assert.equal(s.pings.length, 0, "checking status does not ping");
  await s.advance(270_000);
  assert.match((await s.keepwarm("status"))[0], /5m 30s more .*1 successful ping .*next ping in ~4m 30s$/);
  assert.equal(s.pings.length, 1);
  await s.advance(270_000);
  assert.match((await s.keepwarm("status"))[0], /2 successful pings .*ends before the next ping$/);
  await s.advance(60_000);
  assert.deepEqual(await s.keepwarm("status"), ["Keepwarm is off"]);
  assert.equal((await s.collect()).keepwarm, undefined);
  assert.equal(s.pings.length, 2);
});

test("the read-only Keepwarm RPC does not consume TUI notices", async (t) => {
  const s = await setupV2(t, { generate: warmHit, config: {} });
  await arm(s);
  await s.commands.keepwarm.execute({ sessionID: "root", prompt: { text: "1m" } });
  assert.deepEqual(await s.keepwarmStatus(["root", "other"]), [{ sessionID: "root", remainingMs: 60_000 }]);
  assert.match((await s.collect()).notices[0].message, /Keepwarm on until/);
  await s.advance(60_000);
  assert.deepEqual(await s.keepwarmStatus(), []);
  assert.match((await s.collect()).notices[0].message, /Keepwarm ended/);
});

test("keepwarm ends after its duration and the bell takes over again", async (t) => {
  const s = await setupV2(t, { generate: warmHit });
  await arm(s); // No configured ttl: Claude's 5-minute default, pings every 4.5 minutes.
  assert.match((await s.keepwarm("10m"))[0], /pinging every ~4m 30s$/);
  await s.advance(270_000);
  await s.advance(270_000);
  assert.equal(s.pings.length, 2);
  await s.advance(60_000);
  assert.deepEqual((await s.collect()).notices.map((n) => n.message), ["Keepwarm ended after 10m"]);
  // The last ping's window closes 5 minutes after it: the bell rings 2 minutes before that.
  await s.advance(120_000);
  assert.equal(s.notifications().length, 1);
  assert.equal(s.pings.length, 2);
});

test("the bell can ring after keepwarm expires even before its timer runs", async (t) => {
  const s = await setupV2(t, { config: { ttlSeconds: { anthropic: 3600 } }, generate: warmHit });
  await arm(s);
  await s.keepwarm("40m");
  t.mock.method(Date, "now", () => NOW + 59 * 60_000);
  assert.match((await s.collect()).warnings[0].message, /1m 0s cache window remaining/);
});

test("keepwarm expires and can be toggled back on without a confirmed cache window", async (t) => {
  const s = await setupV2(t, { generate: warmHit });
  assert.match((await s.keepwarm("1m"))[0], /starts after the next reply$/);
  await s.advance(60_000);
  assert.deepEqual((await s.collect()).notices.map((n) => n.message), ["Keepwarm ended after 1m"]);
  assert.match((await s.keepwarm())[0], /Keepwarm on until/);
  assert.equal(s.pings.length, 0);
});

test("keepwarm expires after a failed turn clears the cache window", async (t) => {
  const s = await setupV2(t, { generate: warmHit });
  await arm(s);
  await s.keepwarm("1m");
  await s.request();
  await s.emit("session.execution.failed", { sessionID: "root" });
  await s.advance(60_000);
  assert.deepEqual((await s.collect()).notices.map((n) => n.message), ["Keepwarm ended after 1m"]);
  assert.equal(s.pings.length, 0);
});

test("a new model request keeps the keepwarm expiry timer armed while busy", async (t) => {
  const s = await setupV2(t, { generate: warmHit });
  await arm(s);
  await s.keepwarm("1m");
  await s.request();
  await s.advance(60_000);
  assert.deepEqual((await s.collect()).notices.map((n) => n.message), ["Keepwarm ended after 1m"]);
  assert.equal(s.pings.length, 0);
});

test("keepwarm stops when a ping misses the cache", async (t) => {
  const s = await setupV2(t, { generate: async () => ({ tokens: { cache: { read: 0, write: 80_000 } } }) });
  await arm(s);
  await s.keepwarm();
  await s.advance(270_000);
  assert.equal(s.pings.length, 1);
  const { notices } = await s.collect();
  assert.deepEqual(notices, [{ sessionID: "root", message: "Keepwarm stopped: the ping missed the cache", variant: "warning" }]);
  await s.advance(3_600_000);
  assert.equal(s.pings.length, 1);
});

test("keepwarm stops on zero cache reads even when the provider reports no writes", async (t) => {
  const s = await setupV2(t, {
    config: {},
    generate: async () => ({ tokens: { cache: { read: 0, write: 0 } } }),
  });
  await arm(s, gpt);
  await s.keepwarm();
  await s.advance(27 * 60_000);
  const { notices } = await s.collect();
  assert.match(notices[0].message, /missed the cache/);
  await s.advance(60_000);
  assert.equal((await s.collect()).warnings.length, 0, "the old cache window must not ring");
  await s.advance(29 * 60_000 - 1_000);
  assert.equal((await s.collect()).warnings.length, 0, "a miss does not create a fresh cache window");
  assert.equal(s.pings.length, 1);
});

test("a stale ping miss does not stop keepwarm for a newer turn", async (t) => {
  let release;
  const s = await setupV2(t, { generate: () => new Promise((resolve) => { release = resolve; }) });
  await arm(s);
  await s.keepwarm();
  await s.advance(270_000);
  await arm(s);
  release({ tokens: { cache: { read: 0, write: 0 } } });
  await s.advance(0);
  assert.match((await s.keepwarm("status"))[0], /next ping in ~4m 30s$/);
  await s.advance(270_000);
  assert.equal(s.pings.length, 2);
  release(await warmHit());
});

test("keepwarm waits while busy, restarts from real requests, and arms before the first reply", async (t) => {
  const s = await setupV2(t, { generate: warmHit });
  assert.match((await s.keepwarm())[0], /starts after the next reply$/);
  await s.advance(600_000);
  assert.equal(s.pings.length, 0);
  await arm(s);
  await s.advance(200_000);
  await s.request(); // A real turn: busy, and a fresh window from now.
  await s.advance(200_000);
  assert.equal(s.pings.length, 0, "never pings a busy session");
  await s.cached();
  await s.idle();
  await s.advance(69_000);
  assert.equal(s.pings.length, 0);
  await s.advance(1_000);
  assert.equal(s.pings.length, 1, "4.5 minutes after the real request, not after keepwarm started");
});

test("a failed ping stops keepwarm and is logged", async (t) => {
  const s = await setupV2(t, { generate: async () => { throw new Error("offline"); } });
  await arm(s);
  await s.keepwarm();
  await s.advance(270_000);
  assert.deepEqual((await s.collect()).notices.map((n) => n.variant), ["error"]);
  assert.match(s.logs.join("\n"), /keepwarm ping failed/);
  await s.advance(600_000);
  assert.equal(s.pings.length, 1);
});

test("a ttlSeconds override beats the model's configured cache.ttl", async (t) => {
  const s = await setupV2(t, { generate: warmHit, models: hourModels,
    config: { sessionScope: "all", ttlSeconds: { anthropic: 600 } } });
  await arm(s);
  assert.match((await s.keepwarm())[0], /pinging every ~9m$/);
});

test("the TUI shows keepwarm notices as toasts", async (t) => {
  const s = await setupV2(t, { generate: warmHit, config: {} });
  const ui = setupUI(t, s);
  await arm(s);
  await s.commands.keepwarm.execute({ sessionID: "root", prompt: { text: "" }, delivery: "steer" });
  await s.advance(1_000);
  await s.advance(1_000);
  assert.equal(ui.toasts.length, 1, "each notice is shown once");
  assert.equal(ui.toasts[0].title, "CacheBell");
  assert.equal(ui.toasts[0].sessionID, "root");
  assert.match(ui.toasts[0].message, /^Keepwarm on until/);
});

test("turning keepwarm off and on during a ping keeps the new keepwarm running", async (t) => {
  let release;
  const s = await setupV2(t, { generate: () => new Promise((resolve) => { release = resolve; }) });
  await arm(s);
  await s.keepwarm();
  await s.advance(270_000);
  assert.equal(s.pings.length, 1);
  assert.deepEqual(await s.keepwarm("off"), ["Keepwarm off after 0 pings"]);
  await s.keepwarm("on");
  release({ tokens: { cache: { read: 50_000, write: 0 } } });
  await s.advance(0);
  await s.advance(270_000);
  assert.equal(s.pings.length, 2, "the in-flight ping renewed the window and the new keepwarm took over");
});

test("keepwarm can expire while a ping is still in flight", async (t) => {
  let release;
  const s = await setupV2(t, { generate: () => new Promise((resolve) => { release = resolve; }) });
  await arm(s);
  await s.keepwarm("5m");
  await s.advance(270_000);
  assert.equal(s.pings.length, 1);
  await s.advance(30_000);
  assert.deepEqual((await s.collect()).notices.map((n) => n.message), ["Keepwarm ended after 5m"]);
  release(await warmHit());
  await s.advance(0);
  await s.advance(270_000);
  assert.equal(s.pings.length, 1);
});
