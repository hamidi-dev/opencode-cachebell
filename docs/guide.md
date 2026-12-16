# CacheBell Guide

For installation and sound selection, see the [README](../README.md).

## Platforms

| Platform | Sound | Desktop Notification | Requirements |
| --- | --- | --- | --- |
| macOS | Bundled WAV via `afplay` | Native `osascript` notification | macOS built-ins only |
| WSL 1/2 | Bundled WAV via Windows `SoundPlayer` | Windows notification-area balloon | Windows PowerShell, `wslpath`, and WSL interop enabled |
| Windows | Bundled WAV via `SoundPlayer` | Windows notification-area balloon | Windows PowerShell; best-effort support |
| Desktop Linux | `canberra-gtk-play` | `notify-send` | Optional system packages and a desktop session |

WSL delivery runs on the **Windows host**, not through a Linux audio server or
WSLg. No PowerShell module installation is needed. Native Windows and WSL share
the same notification implementation.

## Installation Details

Use `XDG_CONFIG_HOME` instead of `~/.config` if configured. Keep other plugins
and settings when adding CacheBell. Pin a published version and change the pin
when upgrading; restart OpenCode after changes.

For local development on OpenCode 2, replace the npm entry with the absolute
path to the **checkout directory**, so both server and `./tui` entrypoints load.
On OpenCode 1, use the checkout's `index.js` (or a `file:///C:/.../index.js` URL
on Windows). Keep the `sounds/` directory alongside the code: since 0.2.0,
copying just the JavaScript file is not enough. Remove any older auto-discovered `plugins/cachebell.js` copy
to avoid duplicate notifications. No build or `npm install` is required.

## Timing

| Default Detection (API Model ID) | Estimated TTL | Warning After Request Start |
| --- | --- | --- |
| Claude models | 5 minutes | 3 minutes |
| GPT-5.6 and later, including GPT-6 | 30 minutes | 28 minutes |
| Older GPT models / unknown models | Disabled | Configure an explicit override |

The plugin records every conversational LLM request, including tool-loop
requests and OpenCode-managed retries: `chat.headers` on OpenCode 1, the
`model.request` session hook on OpenCode 2. Titles, summaries and compactions
are excluded, since nobody is waiting on them. **Reported cache reads or writes**
confirm the estimate — from the completed assistant message on OpenCode 1, from
`session.usage.updated` on OpenCode 2. The timer
is anchored to request preparation, **never** to response completion or tool
completion. This is an approximation of provider request arrival, not a
transport-level timestamp.

- One alert per confirmed request, only while the main session is idle.
- A new model request replaces its previous deadline.
- Subagents and internal title/summary/compaction requests do not refresh the
  main conversation's timer or produce their own alerts.
- While generating, running tools, retrying, or awaiting a permission/question,
  reminders are suppressed. On returning to idle, a late alert shows the actual
  estimated time remaining, if any.
- A long response or waking from sleep after expiry does not produce a stale alert.
- Notifications are not suppressed just because the terminal is focused.
- Sessions are tracked independently. Notifications include project, session, and
  model so you can identify which conversation needs attention.
- On OpenCode 2, `sessionScope: "open"` (the default) delivers only
  through a live TUI with the root session tab open. Inactive open tabs remain
  eligible; closed tabs and exited clients stay silent. With tabs disabled,
  only the viewed root session is eligible. A browser/desktop/API-only session
  has no TUI component and therefore stays silent in this mode.
- The TUI checks for due warnings once per second, using each tab's session
  location. The server atomically claims each warning, preventing duplicates
  across clients. The TUI rechecks open tabs after the response arrives.
- Reopening a tab can warn within the remaining cache window. It never refreshes
  the original deadline or replays a warning already claimed by another client.
- `sessionScope: "all"` retains server-side delivery, including sessions whose
  tabs or clients have closed. In this mode notifications run on the server's
  machine; in `"open"` mode they run on the terminal client's machine.
- Deleting a session or disposing the plugin cancels its timers. State is
  in-memory: restarting the server starts tracking with the next request, not with
  historical messages. OpenCode 1 retains its existing process-bound behavior.

**An unexpired timer does not guarantee a cache hit.** Prefix changes, compaction,
model/provider changes, and routing can prevent reuse. OpenAI's 30-minute window
is a minimum eligibility lifetime for newer models, not an exact eviction time.
Older OpenAI models have different retention policies. Claude's default lifetime
is measured from **request start**. On OpenCode 2 the plugin reads each model's
configured `cache.ttl` (such as `"1h"`); on OpenCode 1, 1-hour caching needs an override.
Custom endpoints/subscription routes may differ from the providers' public APIs.

If OpenCode or your provider does not report cache usage, the plugin stays silent
rather than claiming a cache exists. It never sends prompts, changes caching
options, or generates API charges itself, unless you turn on `/keepwarm` for a
session.

References: [OpenAI prompt caching](https://platform.openai.com/docs/guides/prompt-caching)
and [Anthropic prompt caching](https://platform.claude.com/docs/en/build-with-claude/prompt-caching).

## Keepwarm

OpenCode 2 only. Type `/keepwarm` in a session to keep its prompt cache alive
while you are away. It runs no model turn itself; a toast confirms it.

| Command | Effect |
| --- | --- |
| `/keepwarm` | Toggle: on for `keepwarmSeconds` (8 hours), or off |
| `/keepwarm status` | Show whether it's on, time left, successful pings, and when the next ping is due |
| `/keepwarm 2h`, `/keepwarm 45m`, `/keepwarm 90` | On for that long (a bare number is minutes) |
| `/keepwarm off` | Off, with the number of pings sent |

- The TUI session sidebar shows the time left while keepwarm is on.
- While the session sits idle, a ping goes out at **90% of the cache lifetime**,
  counted from the last real request or ping. With a `"1h"` `cache.ttl` that is
  every 54 minutes; with Claude's 5-minute default every 4.5 minutes.
- The ping uses OpenCode's `session.generate`: the session's full context plus
  a short keep-alive prompt, answered with "OK". It **does not add to the
  session history**, and its usage counts toward the session's totals.
- Busy sessions are never pinged; a real request restarts the interval.
- Keepwarm stops when its time is up, when a ping fails, or when a ping reports
  no cache reads or more cache writes than reads. Each stop shows a toast.
- A warm session gets no bell. Once keepwarm ends, the bell covers the last window.
- Turned on before the first reply (or after a server restart), it starts with
  the next reply, since there is no known cache window yet.
- It keeps running when you close the tab, until its time is up or `/keepwarm off`.

Cost: with Claude, a cache read costs about a tenth of normal input. A
5-minute cache needs about 13 pings an hour, which is roughly one full cache
rebuild per hour; a 1-hour cache needs one ping an hour. Short windows are
worth warming for short breaks, 1-hour caches for long ones.

OpenCode 2 also has built-in warming for **every** session of a model (the
`warming` setting, or `cache.warming` per model). Keepwarm is the per-session
alternative; do not enable both for the same model.

## Configure

Defaults need no configuration. For either installation method, set
`OPENCODE_CACHEBELL` to a JSON object before starting OpenCode:

```sh
export OPENCODE_CACHEBELL='{"warningSeconds":120,"sound":true,"notification":true,"ttlSeconds":{"anthropic":300,"openai/gpt-5.4":1800}}'
```

Native PowerShell:

```powershell
$env:OPENCODE_CACHEBELL = '{"warningSeconds":120,"sound":true,"notification":true}'
```

OpenCode versions supporting plugin option tuples can also use:

```json
{
  "plugin": [
    ["opencode-cachebell@0.7.0", {
      "warningSeconds": 120,
      "ttlSeconds": { "anthropic": 3600 }
    }]
  ]
}
```

The 3600-second override above assumes you have **already enabled 1-hour caching**
for your Anthropic requests. The plugin's override only changes reminders, not
the API's cache policy. It cannot infer TTLs on individual cache breakpoints.

On OpenCode 2, use the native object form:

```json
{
  "plugins": [{
    "package": "opencode-cachebell@0.7.0",
    "options": { "sessionScope": "open", "sound": "sheep-close" }
  }]
}
```

| Option | Default | Meaning |
| --- | --- | --- |
| `warningSeconds` | `120` | Lead time; positive number. If longer than the TTL, warn as soon as an eligible session becomes idle. |
| `sound` | `"pulse"` | Bundled `"pulse"`, `"chime"`, `"knock"`, `"sheep-field"`, `"sheep-close"`, `"cat-meow"`, `"rooster-crow"`, `"horse-neigh"`, or `"cow-moo"`. `"sheep"` aliases Sheep Field; `true` uses Pulse; `false` disables sound. |
| `notification` | `true` | Show the platform notification. With both booleans false there are no reminders; `/keepwarm` still works on OpenCode 2. |
| `sessionScope` | `"open"` | OpenCode 2: `"open"` warns only in live TUIs with the session open; `"all"` retains server delivery for all tracked sessions. Ignored on OpenCode 1. |
| `ttlSeconds` | `{}` | Override TTL by `providerID/modelID`, API model ID, or provider ID, in that precedence order. `0` disables a match. Beats a model's `cache.ttl`. |
| `keepwarmSeconds` | `28800` | How long `/keepwarm` without a duration keeps a session warm (8 hours). |
| `keepwarmPrompt` | keep-alive text | The prompt each ping sends. |

Model detection uses the underlying API model ID when available, so configuration
aliases work. Environment values override plugin options (the `ttlSeconds` map is
replaced, not deep-merged). Invalid configuration disables the plugin and logs a
warning instead of breaking OpenCode.

## Test Delivery

From the downloaded repository, with Node.js 22+ installed:

```sh
npm run test:notification
```

This plays a real sound and notification immediately, without an API request.
`node index.js --test-notification` works too. It runs on the machine hosting the
OpenCode process, not on a remote attached browser/terminal client.

- **macOS:** allow notifications for the app macOS attributes the AppleScript
  notification to. Focus modes can hide banners; system volume controls sound.
- **WSL:** `powershell.exe` must be executable via WSL interop. If it is absent
  from `PATH`, the plugin tries the standard `/mnt/c/Windows/...` path. For a
  nonstandard Windows mount, add its Windows PowerShell directory to `PATH`.
  `wslpath -w` translates the bundled sound's Linux path into a Windows-readable
  path. If translation fails, the desktop notification still runs and the sound
  failure is logged.
- **Windows/WSL:** notification policy, Focus Assist, and sound settings can
  suppress delivery even when PowerShell succeeds. These are short-lived tray
  balloons, not persistent Action Center reminders or click-to-open links.
- **Desktop Linux:** install your distribution's packages providing `notify-send`
  and `canberra-gtk-play`, or disable the unavailable channel.

Command failures are logged and never interrupt the agent. A successful smoke
test exit only confirms that the commands ran; verify you actually heard/saw it.

## Development

```sh
npm test
```

Uses Node's built-in test runner, fake clocks, and mocked OS commands. No package
installation is needed. Tests cover deadlines, tool loops, model switching,
subagents, resumed sessions, errors, sleep, disposal, and platform command
construction. Windows/WSL command tests are not a substitute for testing actual
desktop delivery on those systems.

Pulse, Chime, and Knock are synthesized by `scripts/generate-sounds.mjs` and are
covered by the MIT license. Run `npm run sounds:generate` to reproduce them.
Sheep Field is a 2.5-second excerpt of a [public-domain field recording](https://commons.wikimedia.org/wiki/File:Sheep_bleating.ogg)
by earthcalling. Sheep Close is a 1.36-second [CC0 recording](https://freesound.org/people/TheKingOfGeeks360/sounds/803460/)
by TheKingOfGeeks360, converted from the public high-quality MP3 preview. The
Cat Meow is excerpted from a [public-domain recording by Heismark](https://commons.wikimedia.org/wiki/File:Meow_of_a_pleading_cat.oga)
(3.65–5.0 seconds); Rooster Crow from a [public-domain recording by alys](https://commons.wikimedia.org/wiki/File:Medium_rooster_crowing.ogg)
(2.4–5.7 seconds). Both were converted to mono PCM with short edge fades and
attenuated to peaks of -11.2 and -16 dBFS respectively. The generator does not
overwrite the animal recordings.
Horse Neigh is converted from a [CC0 recording by Joseph Sardin](https://bigsoundbank.com/horse-neighing-4-s1541.html)
(1.1 seconds, peak -14 dBFS). Cow Moo is excerpted from a [CC0 recording by Joseph Sardin](https://bigsoundbank.com/cow-moos-2-s2382.html)
(0.55–2.5 seconds, peak -16 dBFS). Both use the same mono PCM conversion and
short edge fades.
The npm package includes mono, 44.1 kHz, 16-bit PCM WAV files; users do not
run the generator. The synthesized sounds are under one second and peak at
-5.2 dBFS. The sheep clips are 1.36 and 2.5 seconds; their samples have been
halved (about -6 dB) to keep the longer bleats quieter, with peaks near
-11.2 dBFS. Custom audio files are not currently supported.

MIT licensed.
