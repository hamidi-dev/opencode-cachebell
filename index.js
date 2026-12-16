import path from "node:path";
import { pathToFileURL } from "node:url";
import { CacheBellRPC } from "./rpc.js";
import { notify } from "./notify.js";

const BACKGROUND_AGENTS = new Set(["title", "summary", "compaction"]);
const KEEPWARM_PROMPT = "This is a keep-alive request. Do not perform any work or use tools. Reply with exactly: OK";
// Ping at 90% of the cache lifetime, so the ping lands before the cache expires.
const KEEPWARM_SHARE = 0.9;
const UNITS = { ms: 1, s: 1_000, m: 60_000, h: 3_600_000, d: 86_400_000 };

function settings(options = {}) {
  const config = {
    warningSeconds: 120,
    sound: "pulse",
    notification: true,
    sessionScope: "open",
    ttlSeconds: {},
    keepwarmSeconds: 8 * 3600,
    keepwarmPrompt: KEEPWARM_PROMPT,
    ...options,
    ...JSON.parse(process.env.OPENCODE_CACHEBELL || "{}"),
  };
  if (!Number.isFinite(config.warningSeconds) || config.warningSeconds <= 0 ||
      ![true, false, "pulse", "chime", "knock", "sheep", "sheep-close", "sheep-field", "cat-meow", "rooster-crow", "horse-neigh", "cow-moo"].includes(config.sound) ||
      typeof config.notification !== "boolean" ||
      !["open", "all"].includes(config.sessionScope) ||
      !config.ttlSeconds || typeof config.ttlSeconds !== "object" ||
      Array.isArray(config.ttlSeconds) ||
      Object.values(config.ttlSeconds).some((n) => !Number.isFinite(n) || n < 0) ||
      !Number.isFinite(config.keepwarmSeconds) || config.keepwarmSeconds <= 0 ||
      typeof config.keepwarmPrompt !== "string" || !config.keepwarmPrompt.trim()) {
    throw new Error("Invalid CacheBell settings");
  }
  return config;
}

/** A `ttlSeconds` override for this model, which beats everything OpenCode reports. */
function overrideTTL(model, config) {
  const apiID = model.api?.id || model.id || "";
  for (const key of [`${model.providerID}/${model.id}`, apiID, model.providerID]) {
    if (Object.hasOwn(config.ttlSeconds, key)) return config.ttlSeconds[key] * 1000;
  }
}

function cacheTTL(model, config) {
  const override = overrideTTL(model, config);
  if (override !== undefined) return override;
  const apiID = model.api?.id || model.id || "";
  if (/(?:^|[/.-])claude(?:[-.]|$)/i.test(apiID)) return 300_000;
  const gpt = apiID.match(/(?:^|\/)gpt-(\d+)(?:\.(\d+))?(?:[-.]|$)/i);
  if (gpt && (+gpt[1] >= 6 || (+gpt[1] === 5 && +gpt[2] >= 6))) return 1_800_000;
  return 0;
}

/** Milliseconds from a model's `cache.ttl` such as "5m" or "1h". */
function parseTTL(ttl) {
  const match = typeof ttl === "string" && ttl.match(/^([\d.]+)(ms|s|m|h|d)$/);
  return match ? Number(match[1]) * UNITS[match[2]] : undefined;
}

function parseKeepwarm(text) {
  const arg = (text || "").trim().toLowerCase();
  if (!arg) return { action: "toggle" };
  if (arg === "status") return { action: "status" };
  if (["off", "stop", "cold"].includes(arg)) return { action: "off" };
  if (["on", "start"].includes(arg)) return { action: "on" };
  const match = arg.match(/^(\d+(?:\.\d+)?)\s*(m|min|mins|minutes?|h|hr|hrs|hours?)?$/);
  if (!match || !(+match[1] > 0)) return { action: "invalid" };
  const hours = match[2]?.startsWith("h");
  return { action: "on", ms: +match[1] * (hours ? 3_600_000 : 60_000) };
}

function duration(ms) {
  const seconds = Math.round(ms / 1000);
  // Short cache windows need seconds: Claude's 5 minutes pings every 4m 30s.
  if (seconds < 600 && seconds % 60) return seconds < 60 ? `${seconds}s` : `${Math.floor(seconds / 60)}m ${seconds % 60}s`;
  const minutes = Math.round(ms / 60_000);
  if (minutes < 60) return `${minutes}m`;
  const rest = minutes % 60;
  return rest ? `${Math.floor(minutes / 60)}h ${rest}m` : `${minutes / 60}h`;
}

const clock = (time) => new Date(time).toTimeString().slice(0, 5);

function nextKeepwarmPing(state, now) {
  const request = state.request;
  // Busy sessions refresh the cache themselves; an expired cache has nothing left to keep.
  if (state.pinging || state.root !== true || state.status !== "idle" ||
      !request?.confirmed || !(request.ttl > 0) || now >= request.deadline) return Infinity;
  return request.started + request.ttl * KEEPWARM_SHARE;
}

function keepwarmStatus(state, now) {
  const warm = state.warm;
  if (!warm || now >= warm.until) return "Keepwarm is off";

  const pingAt = nextKeepwarmPing(state, now);
  let next = "waiting for an idle session with a live cache";
  if (state.pinging) next = "ping in progress";
  else if (pingAt < warm.until) next = pingAt <= now ? "next ping due now" : `next ping in ~${duration(pingAt - now)}`;
  else if (Number.isFinite(pingAt)) next = "ends before the next ping";

  const pings = `${warm.pings} successful ping${warm.pings === 1 ? "" : "s"}`;
  return `Keepwarm on for ~${duration(warm.until - now)} more · ${pings} · ${next}`;
}

/**
 * The plugin's state machine, shared by both OpenCode generations.
 *
 * `host` is the thin layer that differs between them: how a session is looked
 * up, and how a warning is logged. Everything else -- when a cache window
 * starts, when it is confirmed, and when the bell is due -- is the same.
 * Keepwarm needs `host.ping`, which only OpenCode 2 offers.
 */
function createBell(config, directory, host) {
  const sessions = new Map();
  const deleted = new Set();
  let disposed = false;
  const project = path.basename(directory || "OpenCode");
  const stateFor = (id) => {
    if (!sessions.has(id)) sessions.set(id, { id, status: "busy" });
    return sessions.get(id);
  };
  const cancel = (state) => {
    clearTimeout(state.timer);
    state.timer = undefined;
    clearTimeout(state.warmTimer);
    state.warmTimer = undefined;
  };
  const bell = Boolean(config.sound || config.notification);
  // The latest keepwarm message per session, shown by the TUI as a toast.
  const notice = (state, message, variant = "info") => {
    state.notice = { sessionID: state.id, message, variant };
  };

  function claim(state) {
    const request = state?.request;
    const now = Date.now();
    // A warm session needs no bell: the ping keeps its cache alive.
    if (disposed || !bell || state?.root !== true || state.status !== "idle" || state.warm?.until > now ||
        !request?.confirmed || request.notified) return;
    const remaining = request.deadline - now;
    if (remaining <= 0 || remaining > config.warningSeconds * 1000) return;
    // Claim synchronously before another client can collect the same warning.
    request.notified = true;
    const seconds = Math.ceil(remaining / 1000);
    const time = seconds >= 60 ? `${Math.floor(seconds / 60)}m ${seconds % 60}s` : `${seconds}s`;
    return {
      sessionID: state.id,
      title: `CacheBell - ${project}`,
      message: `${state.title || state.id} - ${request.model}: ~${time} cache window remaining`,
      sound: config.sound,
      notification: config.notification,
    };
  }

  /**
   * Keepwarm sends a ping at 90% of the cache lifetime while the session sits
   * idle, until its time is up. A real request starts a new window, which the
   * next call here picks up; the ping itself renews the current one.
   */
  function keepwarm(state) {
    const warm = state.warm;
    if (disposed || !warm) return;
    const now = Date.now();
    if (now >= warm.until) {
      state.warm = undefined;
      notice(state, `Keepwarm ended after ${duration(warm.until - warm.since)}`);
      return;
    }
    const request = state.request;
    const pingAt = nextKeepwarmPing(state, now);
    // Always schedule expiration, even without a cache window or during an in-flight ping.
    const nextCheck = now < pingAt ? Math.min(pingAt, warm.until) : warm.until;
    const delay = Math.min(nextCheck - now, 10_000);
    state.warmTimer = setTimeout(() => schedule(state), delay);
    state.warmTimer.unref?.();
    if (now < pingAt) return;
    state.pinging = true;
    Promise.resolve(host.ping(state.id)).then((result) => {
      state.pinging = false;
      if (disposed || sessions.get(state.id) !== state) return;
      const { read = 0, write = 0 } = result?.tokens?.cache ?? {};
      if (state.request === request && state.warm === warm) {
        if (read <= 0 || read < write) {
          state.warm = undefined;
          notice(state, "Keepwarm stopped: the ping missed the cache", "warning");
        } else {
          warm.pings += 1;
        }
      }
      // A zero-read, zero-write ping invalidates the old window. Never touch a newer turn's window.
      if (state.request === request) {
        state.request = read > 0 || write > 0
          ? { ...request, started: now, deadline: now + request.ttl, notified: false }
          : undefined;
      }
      schedule(state);
    }, () => {
      state.pinging = false;
      if (disposed || sessions.get(state.id) !== state) return;
      if (state.request === request && state.warm === warm) {
        state.warm = undefined;
        notice(state, "Keepwarm stopped: the ping failed", "error");
        host.log("A keepwarm ping failed; keepwarm stopped for this session.");
      }
      schedule(state);
    });
  }

  function schedule(state) {
    cancel(state);
    keepwarm(state);
    // OpenCode 2 clients collect warnings for their open tabs. The persistent
    // server must never play sounds after the user closes a tab or client.
    if (host.pull || !bell) return;
    const request = state.request;
    if (disposed || state.root !== true || state.status !== "idle" || state.warm ||
        !request?.confirmed || request.notified) return;
    const remaining = request.deadline - Date.now();
    if (remaining <= 0) return;
    const delay = remaining - config.warningSeconds * 1000;
    if (delay <= 0) {
      const warning = claim(state);
      if (!warning) return;
      void notify(warning.title, warning.message, config).then((ok) => {
        if (!ok) host.log("A CacheBell sound/notification failed. Check OS notification permissions and platform commands.");
      }).catch(() => host.log("CacheBell notification failed."));
      return;
    }
    // Recheck wall time after sleep/clock changes instead of playing stale alarms.
    state.timer = setTimeout(() => schedule(state), Math.min(delay, 10_000));
    state.timer.unref?.();
  }

  function metadata(state, info) {
    // A session belongs to exactly one directory. OpenCode 2 runs one plugin
    // instance per location against one shared event stream, so without this
    // every instance would ring for the same window.
    const owned = !info.directory || !directory || info.directory === directory;
    state.root = owned && !info.parentID;
    state.title = info.title;
    schedule(state);
  }

  function lookup(state) {
    // Resumed sessions need ancestry lookup. Do not block model dispatch on it.
    if (state.root !== undefined || state.lookup) return;
    state.lookup = true;
    Promise.resolve(host.session(state.id))
      .then((info) => {
        if (!disposed && sessions.get(state.id) === state && info) metadata(state, info);
      })
      .catch(() => {})
      .finally(() => { state.lookup = false; });
  }

  return {
    collect(sessionIDs) {
      if (!host.pull) return [];
      return [...new Set(sessionIDs)].flatMap((id) => {
        const warning = claim(sessions.get(id));
        return warning ? [warning] : [];
      });
    },
    /** Keepwarm messages for these sessions, each handed out once. */
    notices(sessionIDs) {
      return [...new Set(sessionIDs)].flatMap((id) => {
        const state = sessions.get(id);
        const notice = state?.notice;
        if (!notice) return [];
        state.notice = undefined;
        return [notice];
      });
    },
    activeKeepwarm(sessionIDs) {
      const now = Date.now();
      return [...new Set(sessionIDs)].flatMap((sessionID) => {
        const state = sessions.get(sessionID);
        const warm = state?.warm;
        if (state?.root !== true || !warm || now >= warm.until) return [];
        return [{ sessionID, remainingMs: warm.until - now }];
      });
    },
    /** `/keepwarm [status|duration|off]` for one session. */
    keepwarm(sessionID, text) {
      if (disposed || deleted.has(sessionID) || !host.ping) return;
      const state = stateFor(sessionID);
      let { action, ms } = parseKeepwarm(text);
      if (action === "invalid") {
        notice(state, `Keepwarm: unknown argument "${text.trim()}". Use /keepwarm, /keepwarm status, /keepwarm 2h or /keepwarm off`, "error");
        return;
      }
      const now = Date.now();
      if (action === "status") {
        notice(state, keepwarmStatus(state, now));
        return;
      }
      lookup(state);
      if (state.warm?.until <= now) state.warm = undefined;
      if (action === "toggle") action = state.warm ? "off" : "on";
      if (action === "off") {
        const warm = state.warm;
        state.warm = undefined;
        notice(state, warm ? `Keepwarm off after ${warm.pings} ping${warm.pings === 1 ? "" : "s"}` : "Keepwarm was not on");
        schedule(state);
        return;
      }
      const length = ms ?? config.keepwarmSeconds * 1000;
      state.warm = { since: now, until: now + length, pings: 0 };
      const request = state.request;
      const live = request?.confirmed && request.ttl > 0 && now < request.started + request.ttl;
      notice(state, live
        ? `Keepwarm on until ${clock(now + length)}, pinging every ~${duration(request.ttl * KEEPWARM_SHARE)}`
        : `Keepwarm on until ${clock(now + length)}; starts after the next reply`);
      schedule(state);
    },
    /** A model request started: a fresh cache window, if the model has one. */
    request(sessionID, model) {
      if (disposed || deleted.has(sessionID)) return;
      const state = stateFor(sessionID);
      state.status = "busy";
      const ttl = cacheTTL(model, config);
      // OpenCode 2 also knows the model's configured `cache.ttl`; it arrives a
      // moment later and replaces the guess unless `ttlSeconds` overrides it.
      const configured = host.ttl && overrideTTL(model, config) === undefined;
      const request = ttl > 0 || configured ? {
        started: Date.now(),
        deadline: Date.now() + ttl,
        ttl,
        messageID: state.messageID,
        model: model.id,
      } : undefined;
      state.request = request;
      schedule(state);
      lookup(state);
      if (!configured) return;
      Promise.resolve(host.ttl(model)).then((actual) => {
        if (disposed || state.request !== request || !(actual > 0) || actual === request.ttl) return;
        request.ttl = actual;
        request.deadline = request.started + actual;
        if (state.status === "idle") schedule(state);
      }).catch(() => {});
    },
    /** Only reported cache reads/writes confirm a window worth warning about. */
    confirm(sessionID, cache) {
      if (disposed || deleted.has(sessionID)) return;
      const state = sessions.get(sessionID);
      const request = state?.request;
      if (!request || request.notified) return;
      if (!(cache?.read > 0 || cache?.write > 0)) return;
      request.confirmed = true;
      schedule(state);
    },
    /** The window only counts down while nobody is working in the session. */
    status(sessionID, status) {
      if (disposed) return;
      const state = sessions.get(sessionID);
      if (!state) return;
      state.status = status;
      schedule(state);
    },
    /** A failed or interrupted run leaves no window to warn about. */
    abandon(sessionID) {
      const state = sessions.get(sessionID);
      if (!state) return;
      state.request = undefined;
      schedule(state);
    },
    info(sessionID, info) {
      if (disposed || deleted.has(sessionID)) return;
      metadata(stateFor(sessionID), info);
    },
    /** A title change says nothing about ancestry or ownership; only relabel. */
    rename(sessionID, title) {
      const state = sessions.get(sessionID);
      if (disposed || !state) return;
      state.title = title;
    },
    remove(sessionID) {
      deleted.add(sessionID);
      const state = sessions.get(sessionID);
      if (state) cancel(state);
      sessions.delete(sessionID);
    },
    /** Assistant message bookkeeping, OpenCode 1 only. */
    message(sessionID, id) {
      if (disposed || deleted.has(sessionID)) return;
      stateFor(sessionID).messageID = id;
    },
    matches(sessionID, info) {
      const request = sessions.get(sessionID)?.request;
      return Boolean(request) &&
        (!request.messageID || request.messageID === info.id) &&
        info.modelID === request.model &&
        info.completed >= request.started;
    },
    dispose() {
      disposed = true;
      for (const state of sessions.values()) cancel(state);
      sessions.clear();
    },
  };
}

/** OpenCode 2 entrypoint: a plugin definition with an id and a setup function. */
async function setup(ctx) {
  let config;
  const log = (message) => {
    try {
      console.warn(`cachebell: ${message}`);
    } catch { /* A notification must never interrupt the agent. */ }
  };
  try {
    config = settings(ctx.options);
  } catch {
    log("Invalid CacheBell configuration; plugin disabled. Check OPENCODE_CACHEBELL/options.");
    return;
  }

  const directory = ctx.location?.directory;
  // Configured `cache.ttl` per model, refreshed at most once a minute.
  let models;
  const modelList = () => {
    if (!models || Date.now() - models.time > 60_000) {
      models = { time: Date.now(), list: Promise.resolve(ctx.model?.list?.()).then((r) => Array.isArray(r) ? r : r?.data ?? []) };
      models.list.catch(() => { models = undefined; });
    }
    return models.list;
  };
  const bell = createBell(config, directory, {
    log,
    pull: config.sessionScope === "open",
    session: async (sessionID) => {
      const info = await ctx.session.get({ sessionID });
      return info && {
        id: info.id,
        parentID: info.parentID,
        title: info.title,
        directory: info.location?.directory,
      };
    },
    // The ping runs on the session's own context without adding to its history.
    ping: ctx.session.generate && ((sessionID) =>
      ctx.session.generate({ sessionID, prompt: config.keepwarmPrompt })),
    ttl: ctx.model?.list && (async (model) => {
      const info = (await modelList()).find((m) => m.providerID === model.providerID && m.id === model.id);
      return parseTTL(info?.settings?.cache?.ttl);
    }),
  });

  const rpc = await ctx.rpc.register(CacheBellRPC, {
    keepwarmStatus: async ({ sessionIDs }) => bell.activeKeepwarm(sessionIDs),
    collect: async ({ sessionIDs }) => {
      const notices = bell.notices(sessionIDs);
      const keepwarm = bell.activeKeepwarm(sessionIDs);
      return {
        warnings: bell.collect(sessionIDs),
        ...(notices.length ? { notices } : {}),
        ...(keepwarm.length ? { keepwarm } : {}),
      };
    },
  });

  if (ctx.command?.transform && ctx.session.generate) {
    await ctx.command.transform((editor) => editor.add({
      name: "keepwarm",
      description: "keep this session's prompt cache warm [status|duration|off], toggles without one",
      execute: async ({ sessionID, prompt }) => bell.keepwarm(sessionID, prompt?.text ?? ""),
    }));
  }

  await ctx.session.hook("model.request", (event) => {
    // Titles, summaries and compactions are the agent's own bookkeeping; only
    // a primary request is a cache window the user is sitting on.
    if (event.kind !== "primary") return;
    bell.request(event.sessionID, event.model);
  });

  const controller = new AbortController();
  void (async () => {
    try {
      for await (const event of ctx.event.subscribe({ signal: controller.signal })) {
        const data = event.data ?? {};
        switch (event.type) {
          case "session.usage.updated":
            bell.confirm(data.sessionID, data.tokens?.cache);
            break;
          case "session.execution.started":
            bell.status(data.sessionID, "busy");
            break;
          case "session.execution.succeeded":
            bell.status(data.sessionID, "idle");
            break;
          case "session.execution.failed":
          case "session.execution.interrupted":
            bell.abandon(data.sessionID);
            break;
          // Someone at the keyboard does not need a bell.
          case "permission.asked":
          case "form.created":
            bell.status(data.sessionID, "waiting");
            break;
          case "session.created":
            bell.info(data.sessionID, {
              id: data.sessionID,
              parentID: data.parentID,
              title: data.title,
              directory: data.location?.directory,
            });
            break;
          case "session.renamed":
            bell.rename(data.sessionID, data.title);
            break;
          case "session.deleted":
            bell.remove(data.sessionID);
            break;
          default:
            break;
        }
      }
    } catch {
      // The stream ends with the plugin.
    }
  })();

  return async () => {
    controller.abort();
    bell.dispose();
    await rpc.dispose();
  };
}

/** OpenCode 1 entrypoint, kept so one package serves both generations. */
async function server({ client, directory }, options) {
  const log = (message) => {
    try {
      Promise.resolve(client.app?.log?.({ body: {
        service: "cachebell", level: "warn", message,
      } })).catch(() => {});
    } catch { /* A notification must never interrupt the agent. */ }
  };
  let config;
  try {
    config = settings(options);
  } catch {
    log("Invalid CacheBell configuration; plugin disabled. Check OPENCODE_CACHEBELL/options.");
    return {};
  }
  if (!config.sound && !config.notification) return {};

  const bell = createBell(config, directory, {
    log,
    session: async (id) => {
      const { data } = await client.session.get({ path: { id } });
      return data && { id: data.id, parentID: data.parentID, title: data.title };
    },
  });

  return {
    "chat.headers": async (input) => {
      if (BACKGROUND_AGENTS.has(input.agent)) return;
      bell.request(input.sessionID, input.model);
    },
    event: async ({ event }) => {
      const p = event.properties;
      if (event.type === "server.instance.disposed") {
        if (!p.directory || p.directory === directory) bell.dispose();
        return;
      }
      if (event.type === "session.deleted") {
        bell.remove(p.info.id);
        return;
      }
      if (event.type === "session.created" || event.type === "session.updated") {
        bell.info(p.info.id, p.info);
        return;
      }
      if (event.type === "message.updated") {
        const info = p.info;
        if (info.role !== "assistant" || info.summary || BACKGROUND_AGENTS.has(info.agent)) return;
        if (!info.time.completed) {
          bell.message(info.sessionID, info.id);
          return;
        }
        if (!bell.matches(info.sessionID, {
          id: info.id, modelID: info.modelID, completed: info.time.completed,
        })) return;
        if (info.error) {
          bell.abandon(info.sessionID);
          return;
        }
        // Completion may follow slow tools; it must never move the deadline.
        bell.confirm(info.sessionID, info.tokens?.cache);
        return;
      }
      if (event.type === "session.status" || event.type === "session.idle" ||
          event.type === "permission.asked" || event.type === "question.asked") {
        bell.status(p.sessionID, event.type === "session.idle" ? "idle" :
          event.type === "session.status" ? p.status.type : "waiting");
      }
    },
    dispose: async () => bell.dispose(),
  };
}

/**
 * One package, both OpenCode generations: version 2 reads `id` and `setup`,
 * version 1 calls `server()` and ignores the rest.
 */
export default { id: "cachebell", setup, server };

// Smoke-test native delivery without an API request or an OpenCode session.
if (process.argv[1] && pathToFileURL(path.resolve(process.argv[1])).href === import.meta.url &&
    process.argv.includes("--test-notification")) {
  const ok = await notify("CacheBell", "Test: ~2 minutes of cache window remaining", settings());
  if (!ok) {
    console.error("Notification command failed. Check OS permissions and platform commands in README.md.");
    process.exitCode = 1;
  }
}
