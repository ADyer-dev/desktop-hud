# Drafting GitHub issues from a one-line note with a small local model

Research and plan for [issue #3](https://github.com/ADyer-dev/desktop-hud/issues/3). Everything below
was measured on this machine on 2026-09-21 (RTX 5080 16 GB, Ryzen 7 9850X3D, 64 GB RAM, driver 616.92,
CUDA 13.4 userspace) with no game running and about 4 GB of VRAM already in use by the desktop.

## TL;DR

- **Runtime: llama.cpp `llama-server`**, portable zip, spawned by the companion on loopback. Cold start
  1.7 s, warm draft 0.47 s, 3.1 GB VRAM while loaded, and `--sleep-idle-seconds` drops that to 0.3 GB
  after N idle seconds with a 1.6 s wake. Ollama is the fallback; LM Studio and Windows' own on-device
  model are out.
- **Model: Qwen3.5-4B Q4_K_M** (Apache 2.0, 2.7 GB). With the "split" schema below it produced the
  exact label set on 24 of 30 fixtures and the right kind label on 27 of 30, with almost no extra labels.
  Qwen3-4B-Instruct-2507 is the faster runner-up (0.25 s) at slightly lower accuracy.
- **Schema: the model classifies, the companion labels.** The model returns
  `{ title, kind, body, areas[], priority }`; the companion maps `kind` to the repo's own label, adds
  area labels only from the repo's list, and adds a `priority:*` label only where the repo has them.
  That single change took exact matches from 14 to 24 of 30 and removed the over-labelling problem.
- **Repo routing works** as a grammar `anyOf` (29 of 30 right across four repos, +0.1 s).
- **Voice: Win+H is a dead end.** Voice typing delivers text through the Text Services Framework, not
  keystrokes, so the desktop (which has no text store) never receives it, and it needs internet anyway.
  Voice means local speech-to-text in the companion with push-to-talk, as a separate follow-up issue.
- **Security posture unchanged.** `github.js` is not touched; the new adapter only talks to 127.0.0.1
  and every model field is re-validated against server-side lists before it reaches the form.

## 1. Runtime

| | llama.cpp `llama-server` | Ollama | LM Studio | Windows AI Foundry (Phi Silica) |
|---|---|---|---|---|
| Portable, no installer | yes: `llama-b#####-bin-win-cuda-13.4-x64.zip` (150 MB) + `cudart-llama-bin-win-cuda-13.4-x64.zip` (420 MB) | yes: `ollama-windows-amd64.zip` (1.46 GB) | no, installer only | n/a |
| Blackwell (sm_120) | only the **CUDA 13.x** asset; the 12.4 asset is built below the 12.8 threshold and has no Blackwell target | bundled libs, works | works | needs a Copilot+ NPU, this box has none; being retired |
| Structured output | `response_format: json_schema` (GBNF grammar), also raw `grammar` | `format: <schema>` (same GBNF underneath) | yes | n/a |
| Idle unload | `--sleep-idle-seconds N`: frees VRAM, keeps the process | `keep_alive` / `OLLAMA_KEEP_ALIVE` | `--ttl` | n/a |
| Model source | any GGUF path | must `ollama create` into its store first | its store | n/a |

**Measured (Qwen3.5-4B Q4_K_M, 4k context, all layers on GPU):**

| Metric | Value |
|---|---|
| Cold start, spawn to `/health` ok (file already in page cache) | 1.7 s |
| VRAM while loaded | +3.1 GB |
| Warm draft, median / p90 | 0.47 s / 0.53 s |
| Generation speed | 165 to 190 tok/s, about 70 to 90 output tokens per draft |
| After `--sleep-idle-seconds 5` and 8 s idle | +0.28 GB VRAM, `/health` still 200 |
| First request after sleep (reload + draft) | 1.6 s |
| After `kill` | +15 MB (fully released) |
| CPU only (`-ngl 0`), median / p90 | 4.2 s / 5.2 s at 17 tok/s, same answers |

So draft-from-sleep is about 2.1 s and draft-while-warm about 0.5 s, both under the 3 s target. The
CPU-only path is the fallback when a game has the GPU and stays usable at around 4 to 5 s.

Notes:
- llama.cpp's release page has a "v0.4.1" tag with no binaries; the real assets hang off the rolling
  `b#####` builds (b11095 was used here). Upgrades must keep picking the `cuda-13.4` asset.
- Loopback binding does not trigger the Windows firewall prompt.
- Windows time-slices the GPU between a game and a CUDA process (HAGS), so a draft while gaming will
  cost a few frames for half a second. Acceptable, but the sleep timeout should be short (5 min) so an
  idle model never sits in a game's VRAM budget.
- Granite needs `--no-reasoning-preserve` or it errors with "empty grammar stack"; Qwen needs
  `--reasoning off` plus `chat_template_kwargs: { enable_thinking: false }`. Both flags are harmless for
  the others, so the companion passes them always.

## 2. Model

Six candidates, all Q4 GGUFs, same prompt and fixtures, temperature 0. 30 fixtures across four real
repos with their real label lists (`companion/prompts/issue-draft.fixtures.json`). "Exact" means the
label set equals the expected one; "kind" means the expected primary label (bug, feature, mod-idea, ...)
is present; "extra" is the mean number of unwanted labels.

| Model (GGUF) | Size | Schema | Exact | Kind | Extra | Draft p50 | Cold | VRAM | Notes |
|---|---|---|---|---|---|---|---|---|---|
| **Qwen3.5-4B Q4_K_M** (unsloth) | 2.74 GB | split | **24/30** | **27/30** | 0.13 | 0.47 s | 1.7 s | 3.1 GB | Apache 2.0; no thinking overhead once disabled |
| Qwen3.5-4B Q4_K_M | | plain | 14/30 | 30/30 | 0.57 | 0.51 s | | | over-labels areas |
| Qwen3.5-4B Q4_K_M | | route | 9/30 | 27/30 | 0.90 | 0.65 s | | | **29/30 repos right** |
| Qwen3-4B-Instruct-2507 Q4_K_M (unsloth) | 2.50 GB | split | 19/30 | 25/30 | 0.30 | **0.25 s** | 1.3 s | 3.3 GB | Apache 2.0; fastest |
| Qwen3-4B-Instruct-2507 Q4_K_M | | plain | 18/30 | 24/30 | 0.40 | 0.25 s | | | sometimes omits the kind label |
| Gemma 4 E4B Q4_0 (ggml-org) | 4.59 GB | plain | 16/30 | 20/30 | 0.37 | 0.54 s | 2.1 s | 3.3 GB | Apache 2.0; slowest cold start |
| Granite 4.2 3B Q4_K_M (ibm) | 2.24 GB | plain | 12/30 | 20/30 | 0.43 | 0.33 s | 1.2 s | 2.7 GB | Apache 2.0; marks a third of notes P1 |
| Qwen3.5-2B Q4_K_M (unsloth) | 1.28 GB | plain | 5/30 | 18/30 | 1.00 | 0.34 s | 1.2 s | 1.6 GB | too weak |
| LFM2.5-2.6B Q4_K_M (LiquidAI) | 1.67 GB | plain | 0/30 | 0/30 | | 1.5 s | 1.1 s | 2.0 GB | ran to the 500-token cap without closing the JSON; licence is not OSI |

Decision: **Qwen3.5-4B Q4_K_M with the split schema.** Qwen3-4B-Instruct-2507 stays in the config as
the documented alternative for anyone who wants half the latency.

What the misses look like (Qwen3.5-4B, split): "screen reader can't read the todo checkboxes" got
`bug` but not `accessibility`; "the toolbar tooltip says right click" got `bug`, `priority:low` but not
`ui`; "look into whether the chat widget could share the pty" was classed as an idea, not research.
These are judgment calls the glance-before-filing step is for. No output ever contained a label outside
the repo's list (the grammar makes that impossible) and no body invented steps, versions or environments.

## 3. Prompt and schema

Three prompt iterations were needed; the lessons are baked into `companion/prompts/issue-draft.system.md`:

1. A "why" section for ideas made the model invent reasons ("allows reusing cards after dying"). Telling
   it to omit the section produced a literal "**why**: none mentioned in note". The body is now one
   restatement line, plus "expected" for bugs only when the note implies it.
2. Offering the whole label list produced `needs-triage`, `discord-feedback`, `question` on almost
   everything. Triage and provenance labels are now filtered out before the model sees anything
   (`discord-feedback`, `needs-triage`, `duplicate`, `invalid`, `wontfix`, `help wanted`,
   `good first issue`).
3. Even then the model added `terminal` to any desktop-hud note. Moving the kind label out of the
   model's hands (the split schema) and telling it that an area label needs the area's name in the note
   fixed most of it.

**The split schema** the companion will use:

```json
{ "title": "string 8..90", "kind": "bug|feature|idea|task|docs|testing|question|research",
  "body": "string ..1200", "areas": ["<one of the repo's non-kind, non-priority labels>", "max 2"],
  "priority": "P0|P1|P2|P3" }
```

Companion-side mapping (per repo, from its real label list, nothing created):

| kind | label, first that exists |
|---|---|
| bug | bug |
| feature | feature, enhancement |
| idea | mod-idea, enhancement |
| task | task, documentation, enhancement |
| docs | documentation |
| testing | testing, task |
| question | question |
| research | research, question |

`priority` becomes `priority:high|medium|low` only if the repo defines those labels and the value is not
the default P2. Otherwise priority stays a field in the draft form for the human to see and is dropped.

Recent titles were fed to the model in the plain variant and made no measurable difference. Dedupe is
cheaper and more reliable in the companion: a similarity check of the draft title against the repo's
last N titles, shown as a hint ("looks like #14"), not a model task.

## 4. Repo routing

The grammar can branch on the repo: `anyOf: [ { repo: const A, areas: enum(A's labels) ... }, ... ]`
with `repo` as the first property, so the labels are constrained to the chosen repo in one call. Across
four repos with one-line hints the model routed 29 of 30 notes correctly (it sent "hold to skip card
reward animations" to spire-qol instead of the ideas backlog, a fair mistake) for about +0.1 s and +300
prompt tokens. Plan: route only when the capture box is used with no repo chosen; the hints come from
config (`github.repoHints: { "owner/repo": "one line" }`); the picker stays as it is.

## 5. Priority

GitHub has no priority field. The model's calibration with the rule "P2 unless the note says otherwise"
was good (28 of 30 P2, P1 for "urgent, people keep asking", P3 for "low prio"). Decision: no on-demand
label creation, so `github.js` keeps its "labels must already exist" rule. Repos that want priority
labels get `priority:high/medium/low` created once by hand (draw-the-spire already has them); the
companion maps to them where they exist and otherwise shows priority in the form only.

## 6. Voice

Windows 11 voice typing (Win+H) inserts text through the Text Services Framework
(`ITextStoreACP::InsertTextAtSelection`) into the focused window's text store. The desktop has none,
Wallpaper Engine's CEF page cannot register one, and voice typing never falls back to synthesised
keystrokes, so the HudHelper hook sees nothing (it also ignores injected keys by design). Voice typing
is online-only (Azure Speech). Win+H is therefore not free and not fixable from our side.

Plan (separate issue, after the text path ships): push-to-talk chord in the existing single low-level
hook (never a second hook), audio captured while held, sent to a local speech-to-text server the
companion spawns the same way as llama-server (whisper.cpp `whisper-server` with `small.en` or
`large-v3-turbo`, CUDA build, MIT; or sherpa-onnx with a streaming Zipformer/Parakeet model, Apache
2.0), and the transcript pushed into the capture box over the existing WebSocket as text, not keys.
Vosk is the low-footprint fallback with worse accuracy on jargon. `Windows.Media.SpeechRecognition` is
out because it needs package identity, which the csc-built helper does not have.

## 7. Security

- The model server binds 127.0.0.1 only, is spawned with an explicit argv (no shell), and is killed with
  the companion. Nothing from the wallpaper reaches the model except the note text and the chosen repo.
- Model output is untrusted: `kind` and `priority` are mapped through server-side tables, `areas` are
  intersected with the repo's fetched label list, `repo` (route mode) must be in the allowlist, title
  and body go through the same `cleanText`/truncate path as today. A draft is only a form fill; filing
  still goes through `gh.create` and all of `github.js`'s checks.
- Prompt injection through the note is bounded: the model has no tools, its output is a schema-constrained
  form fill the human sees before Ctrl+Enter, and the grammar cannot emit labels or repos outside the lists.
- Nothing leaves the machine: no model call goes to the network, only the final `gh.create`.

## Implementation plan (refined)

1. **Runtime install** (`install.ps1`): download the current `llama-b#####-bin-win-cuda-13.4-x64.zip`
   and the matching cudart zip into `companion/runtime/llama/` (gitignored), and
   `Qwen3.5-4B-Q4_K_M.gguf` into `companion/models/` (gitignored). Skip when present; `-NoLlm` opts out.
   Nothing here restarts the companion.
2. **`companion/src/llm.js`**: spawn `llama-server --model … --host 127.0.0.1 --port 17866 -ngl 99
   -c 4096 -np 1 --jinja --reasoning off --no-reasoning-preserve --no-webui --sleep-idle-seconds 300`,
   poll `/health`, restart on exit like `helper.js` does, kill on shutdown. One method:
   `draft({ repo, note, labels, hints })` that builds the split schema from the repo's labels, POSTs to
   `/v1/chat/completions` with `response_format: json_schema` and a 15 s timeout, parses, maps and
   validates, and resolves `{ title, body, labels, priority, kind }`. Health (`off | starting | asleep |
   ready | error`) rides in the `state` message as `llm`.
3. **Server**: `llm.draft` request → `llm.drafted` reply, same error shape as the `gh.*` messages.
   Route mode when `m.repo` is empty and `github.repoHints` is configured.
4. **Wallpaper**: a capture textarea at the top of the Issues tab. Enter drafts (Ctrl+Enter files what is
   in the form; both work from the capture box), the existing fields fill in below as the editable
   result, a "draft…" status shows sleep/wake, and the form stays fully manual when `state.llm` is off or
   errored. Draft text is saved in the store like the rest of the form.
5. **Prompt and tests**: `companion/prompts/issue-draft.system.md` (shipped here) is the single source
   for the companion and for `companion/tools/issue-draft-bench.mjs`. Gate for prompt or model changes:
   at least 24/30 exact and 27/30 kind on the fixtures, warm p50 under 1 s.
6. **README**: label conventions (kind labels the mapping looks for, optional `priority:*`), config keys
   (`llm.enabled`, `llm.model`, `llm.sleepSeconds`, `github.repoHints`), and the voice status.
7. **Voice**: new issue with the plan in section 6.

Config sketch:

```json
"llm": { "enabled": true, "model": "models/Qwen3.5-4B-Q4_K_M.gguf", "port": 17866, "sleepSeconds": 300, "gpuLayers": 99 },
"github": { "repoHints": { "ADyer-dev/sts2-mod-ideas": "slay the spire 2 mod ideas backlog" } }
```

## Acceptance check against the issue

- One-line idea to filed issue in two keystrokes plus a glance: Enter (draft, 0.5 to 2 s) then
  Ctrl+Enter. Met by the measurements above.
- Works offline: everything is local. Met.
- Degrades to the current form when the model server is down: the form is untouched, the capture box is
  additive. Met by design.
- No change to `github.js`: none proposed. Met.

## Reproducing the numbers

```
node companion/tools/issue-draft-bench.mjs <model.gguf> [--route] [--server <path>\llama-server.exe]
```

The tool drives `companion/src/llm.js` itself, so it measures exactly the prompt, schema and label
mapping that ship (the "split" schema above; the research harness's plain and route variants were
one-off). Raw summaries from the research pass are in `issue-drafting-bench-results.jsonl` next to
this file. The web
research behind sections 1, 2 and 6 was done on 2026-09-21 against the llama.cpp, Ollama, LM Studio and
Microsoft documentation, the Hugging Face model pages and a WezTerm issue diagnosing the same voice
typing failure mode; the binaries and models used were downloaded fresh for the run and are not
committed.
