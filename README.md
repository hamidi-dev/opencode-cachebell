# CacheBell

Get a reminder before your OpenCode prompt cache expires. Continuing the
conversation while the cache is available means paying less for repeated input.

CacheBell plays a short sound and shows a desktop notification about **two minutes
beforehand**, while the agent is idle.

![CacheBell warns that Claude’s cache has about two minutes left. Running /keepwarm 2h keeps the session warm.](docs/cachebell.gif)

[Hear the sheep](docs/cachebell.mp4) · 14-second simulation with a sped-up clock.

## Install

For OpenCode 2, add to `plugins` in `~/.config/opencode/opencode.json`, keeping your other entries:

```json
{
  "plugins": ["opencode-cachebell@0.8.0"]
}
```

**Restart OpenCode.** It installs the package automatically. On OpenCode 1, use
`"plugin"` instead of `"plugins"`.

Works with OpenCode 1 and OpenCode 2 from the same package. Supports macOS and
WSL, with best-effort native Windows and Linux desktop support.

## Sounds

Nine sounds are included:

| Sound | Style |
| --- | --- |
| **Pulse** (default) | Short, rising electronic signal |
| Chime | Two warm bell notes |
| Knock | Soft, woody double-tap |
| Sheep Field | Quiet, 2.5-second field bleat |
| Sheep Close | Quiet, 1.36-second close-up bleat |
| Cat Meow | Short, soft meow |
| Rooster Crow | Short farmyard crow |
| Horse Neigh | Soft, short whinny |
| Cow Moo | Soft, short moo |

To choose a sound, replace the plugin entry with:

```json
{
  "plugins": [{ "package": "opencode-cachebell@0.8.0", "options": { "sound": "sheep-close" } }]
}
```

Use `"pulse"`, `"chime"`, `"knock"`, `"sheep-field"`, `"sheep-close"`,
`"cat-meow"`, `"rooster-crow"`, `"horse-neigh"`, `"cow-moo"`, or `false` for silence.
`"sheep"` remains an alias for `"sheep-field"`. Restart after changes.

On OpenCode 1, use the tuple form:
`"plugin": [["opencode-cachebell@0.8.0", { "sound": "sheep-close" }]]`.

Sheep Field is an excerpt of a [public-domain recording by earthcalling](https://commons.wikimedia.org/wiki/File:Sheep_bleating.ogg).
Sheep Close is a [CC0 recording by TheKingOfGeeks360](https://freesound.org/people/TheKingOfGeeks360/sounds/803460/),
converted from its publicly available high-quality MP3 preview. Both are mono PCM WAVs for desktop playback.
Cat Meow is an excerpt of a [public-domain recording by Heismark](https://commons.wikimedia.org/wiki/File:Meow_of_a_pleading_cat.oga).
Rooster Crow is an excerpt of a [public-domain recording by alys](https://commons.wikimedia.org/wiki/File:Medium_rooster_crowing.ogg).
Horse Neigh comes from a [CC0 recording by Joseph Sardin](https://bigsoundbank.com/horse-neighing-4-s1541.html).
Cow Moo is excerpted from a [CC0 recording by Joseph Sardin](https://bigsoundbank.com/cow-moos-2-s2382.html).

## Timing

Defaults: **5 minutes for Claude**, **30 minutes for GPT-5.6+**. On OpenCode 2,
a model's configured `cache.ttl` (such as `"1h"`) wins. The clock starts
with the model request, not when its answer finishes. Other models and custom
cache durations need an override. These are estimates, not guaranteed cache hits.

## Open sessions

On OpenCode 2, reminders now default to **open session tabs only**. Switching to
another tab keeps the reminder; closing the tab or terminal stops it. With tabs
disabled, only the currently viewed session is eligible. The persistent server
does not play sounds on its own. The included TUI component loads automatically.

Set `"sessionScope": "all"` in the plugin's `options` to retain server-side
reminders for all tracked sessions, even after closing their tabs or clients.
The default is `"sessionScope": "open"`. This setting applies to OpenCode 2;
OpenCode 1 retains its existing process-bound behavior.

## Keep a session warm

On OpenCode 2, type **`/keepwarm`** in a session to keep its cache alive while
you are away: it sends a tiny keep-alive request at 90% of the cache lifetime,
without adding anything to the session history. `/keepwarm 2h` sets the length
(default 8 hours), `/keepwarm off` stops it. It also stops by itself if a ping
misses the cache. Each keep-alive is a real, cheap request; see
[Keepwarm](docs/guide.md#keepwarm) for costs.

[Configuration and troubleshooting](docs/guide.md) |
[npm](https://www.npmjs.com/package/opencode-cachebell) | MIT
