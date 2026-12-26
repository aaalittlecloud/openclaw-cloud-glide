# CloudGlide

English · [中文](README.zh-CN.md)

An [OpenClaw](https://docs.openclaw.ai) plugin that wakes **any agent** at set times, lets it flip
through videos and the news, and have that agent write what it noticed into **its own workspace's
local memory**.

Best suited for use in mainland China. It depends on no chat channel and sends no messages.

> [!NOTE]
> **Status: stable.** The full pipeline — scheduled video/news collection, model-assisted
> selection, and agent-written daily memory — is implemented and unit-tested (currently 163 tests).
> Model calls degrade gracefully when the host has no usable model.

---

## 1. What it does

| Time | What it looks at | What happens |
| --- | --- | --- |
| 03:00 | a few videos that catch its eye | buffered |
| 08:00 | news headlines; the model keeps the interesting ones | buffered |
| random in 09:00–13:00 | — | buffered material is written to today's memory |
| 15:00 | a few more videos | buffered |
| random in 16:00–22:00 | — | buffered material is written to today's memory |

- Memory lands in `memory/YYYY-MM-DD.md` in the bound agent's workspace. The writing subagent
  runs tool-less and records its entry through the plugin's one restricted tool
  (`cloud_glide_write_memory`), which appends sanitized text to that file. It receives bounded
  `SOUL.md`, `IDENTITY.md`, and `USER.md` context from the same workspace, so its tone and
  preferences stay aligned with the bound agent.
- Every run has a hard budget (480 s by default) and never runs twice at once.
- A tick missed while the host was down is caught up once, within two hours.
- **Text only**: titles, descriptions, tags and visible comments. Media elements are paused before
  extraction. Use a dedicated unauthenticated browser profile for this plugin.

### Fetching discipline (built-in hard limits)

| Limit | Default | Meaning |
| --- | --- | --- |
| Page gap | 3 s | Forced wait between page visits, one domain at a time |
| Pages per day | 30 | Video rounds take ≤ 1+chainLength pages, news rounds ≤ 5+keep pages; stop when exhausted |
| Run budget | 480 s | The whole run is aborted when exceeded; never re-entrant |

---

## 2. Install

Requires Node.js ≥ 24.22.1 and OpenClaw ≥ 2026.11.5.

### 2.1 Users (published package)

```bash
openclaw plugins install openclaw-cloud-glide --accept-capabilities
openclaw plugins enable cloud-glide
openclaw plugins inspect cloud-glide --runtime --json   # loaded means success
openclaw skills list                                    # should show cloud-glide (ready)
```

### 2.2 Developers (from source)

> [!WARNING]
> Install the **packed artifact**. `plugins install --link .` and `plugins.load.paths` make the
> Gateway fail at sidecar startup with `Plugin entry is outside its captured source package`.

```bash
npm install
npm run build                  # TypeScript → dist/
npm pack                       # → openclaw-cloud-glide-0.1.17.tgz

openclaw plugins install npm-pack:./openclaw-cloud-glide-0.1.17.tgz --force --accept-capabilities
openclaw plugins enable cloud-glide
openclaw plugins inspect cloud-glide --runtime --json
```

Expected: `status=loaded`, `imported=true`, `diagnostics=0`, one service
(`cloud-glide.scheduler`) and two tools (`cloud_glide_status`, `cloud_glide_write_memory`).

Uninstall:

```bash
openclaw plugins uninstall cloud-glide --force
```

---

## 3. Settings

Configure from the terminal:

```bash
openclaw config set plugins.entries.cloud-glide.config.agentId main
```

Or use **Settings → Plugins → CloudGlide**, or edit `openclaw.json` directly.
Every field is schema-validated; invalid values are rejected.

### 3.1 Pace (`video` / `news` / `runMaxMs` / `limits`)

| Field | Default | Meaning |
| --- | --- | --- |
| `video.enabled` | `true` | Turn the video flow on/off |
| `video.times` | `["03:00","15:00"]` | When to browse videos (24h, multiple allowed) |
| `video.chainLength` | `5` | Videos per run (1–10) |
| `video.candidates` | `40` | Candidate pool fed to the model (5–100) |
| `news.enabled` | `true` | Turn the news flow on/off |
| `news.times` | `["08:00"]` | When to read news front pages |
| `news.perSite` | `40` | Headlines harvested per site (5–100) |
| `news.keep` | `10` | Headlines the model keeps after selection (1–40) |
| `runMaxMs` | `480000` | Hard budget per run (30 s – 10 min), aborted when exceeded |
| `limits.pageGapMs` | `3000` | Forced gap between page visits (1–30 s) |
| `limits.pagesPerDay` | `30` | Daily page budget (5–100); collection stops when exhausted |

Write windows are fixed at a random minute inside **09:00–13:00** and **16:00–22:00**.

### 3.2 Binding (`agentId` / `accountId`)

```json5
{
  "agentId": "main",     // the agent that browses and owns the memory; session key = agent:<agentId>:subagent:cloud-glide
  "accountId": ""        // reserved, currently unused
}
```

`agentId` decides **which agent browses**: collection and memory writing both run under that
agent, the memory lands in *that agent's* workspace, and the writing turn carries **that agent's
own persona**. Set it to whichever id should browse.

`cloud_glide_status` lists the host's available agents and checks the configured id:

```
agent: main
available agents: main, news, work
session key: agent:main:subagent:cloud-glide
⚠️ agent "foo" is not in the host roster; available: main, news, work
```

A missing id does not crash anything; it only adds a ⚠️ line — set `agentId` to a listed id.

### 3.3 Taste (`tags`)

Each video round starts from the video site's homepage: the model picks a video from
the recommendation feed, then follows related videos from there.

```json5
{
  "tags": ["AI tools", "indie dev"]   // ranks homepage candidates by title, case-insensitive
}
```

---

## 4. Verification and troubleshooting

```bash
npm test                 # currently 163 unit tests
npm run build            # type-check + emit dist/
openclaw plugins doctor  # discovery, loading, compatibility
openclaw skills list     # should show cloud-glide (ready) — the agent-facing usage notes
```

| Symptom | Cause | Fix |
| --- | --- | --- |
| `Plugin entry is outside its captured source package`, Gateway won't start | installed with `--link` / `plugins.load.paths` | install the `npm-pack:` artifact and drop that load path |
| `package owner ... has conflicting child rows` | two install records for one plugin | `openclaw plugins uninstall cloud-glide --force`, then reinstall |
| `Gateway start blocked: existing config is missing gateway.mode` | config lacks `gateway.mode` | add `gateway: { mode: "local" }` |
| Settings panel is empty | stale install without the new manifest | reinstall and re-inspect `configSchema` |
| Code changes have no effect | the installed copy is a snapshot | `npm run build && npm pack`, reinstall |

`cloud_glide_status` reports the bound agent, the host's available agents, the persistence mode
(host keyed store vs memory-only), the daily page budget, the next tick, and today's counters.

---

## 5. Known limits

- **No video content is ever read**: only text metadata and visible comments; without a logged-in
  profile the comment area is usually empty.
- Model selection **falls back to the first candidate** when the host has no usable model; the
  round still collects.
- The top-level `accountId` is stored but unused.
- The plugin sends no messages and depends on no chat channel.

---

## 6. License

MIT — see [LICENSE](LICENSE).
