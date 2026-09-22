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

### 2b. Model card pass (2026-09-21, after merge)

The [Qwen3.5-4B](https://huggingface.co/Qwen/Qwen3.5-4B) and
[unsloth/Qwen3.5-4B-GGUF](https://huggingface.co/unsloth/Qwen3.5-4B-GGUF) cards were read against
the shipped implementation. What they say that matters here:

- Thinking is on by default and only the chat template's `enable_thinking` switch turns it off; the
  `/think` and `/nothink` soft switches are not supported. `--reasoning off` sets exactly that
  switch, and the per-request `chat_template_kwargs` repeats it. Already correct; comments now say why.
- Instruct-mode recipe: temperature 0.7, top_p 0.8, top_k 20, min_p 0, presence_penalty 1.5
  (repetition_penalty 1.0). The presence penalty is offered "to reduce endless repetitions", with the
  caveat that higher values can cost accuracy. No warning against greedy decoding.
- Native context 262k; the routing prompt over 12 hinted repos with their live label lists is 1.4k
  tokens, so the 4096 window is fine (8192 was tried: +130 MiB VRAM, nothing else).
- Unsloth's own command runs the UD-Q4_K_XL quant (2.91 GB, "Unsloth Dynamic 2.0"), not Q4_K_M.

Measured through the bench (same fixtures, seed 42; "route" = no repo given, the model picks it):

| Quant | Decoding | Exact | Kind | Extra | Route exact | Route kind | Repo | Route extra | p50 | VRAM |
|---|---|---|---|---|---|---|---|---|---|---|
| **Q4_K_M** | **greedy** | **25/30** | 28/30 | 0.13 | **18/30** | 26/30 | 30/30 | 0.47 | 0.55 s | 3.2 GB |
| Q4_K_M | greedy + presence 1.5 | 25/30 | 28/30 | 0.13 | 18/30 | 26/30 | 30/30 | 0.47 | 0.55 s | 3.2 GB |
| Q4_K_M | card recipe (temp 0.7) | 23/30 | 29/30 | 0.13 | 16/30 | 26/30 | 29/30 | 0.50 | 0.51 s | 3.3 GB |
| UD-Q4_K_XL | greedy | 25/30 | 29/30 | 0.10 | 18/30 | 26/30 | 30/30 | 0.43 | 0.54 s | 3.4 GB |
| UD-Q4_K_XL | card recipe | 23/30 | 27/30 | 0.17 | 15/30 | 26/30 | 30/30 | 0.50 | 0.56 s | 3.4 GB |

Outcome, all in `companion/src/config.js` `llm.sampling` and overridable per install:

- Temperature stays 0. The card's 0.7 loses two exact label sets in both modes, and a classifier
  wants the argmax anyway. Every sampler field is now sent explicitly so llama-server's defaults
  (top_k 40, min_p 0.05) never apply by accident.
- The card's presence penalty of 1.5 ships: label output is identical with and without it, so it
  only guards the free-text title and body against repetition, which is what the card offers it for.
- Q4_K_M stays. UD-Q4_K_XL ties on exact sets and gains one kind hit for 160 MiB more VRAM and a
  bigger download; not worth re-fetching for every install.
- The route prompt now repeats the "add an area only if the note names it" rule per repo, as the
  single-repo prompt already did. Route exact went 16 → 18 with fewer stray `terminal` labels; the
  remaining route misses are the model tacking a plausible area onto notes that name none.
- The bench takes `--sampling <json>` and `--seed` so a decoding change is measured like a prompt one.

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

**Implemented (issue #5, 2026-09-22).** As planned, with these choices:

- *Chord*: `voice.chord` in `companion/config.json` (empty by default, so off). The companion
  parses it (`companion/src/voice.js`, `parseChord`) and sends `ptt <vk> <mods> <anywhere>
  <maxSeconds>` to the helper, which checks it first in the one `WH_KEYBOARD_LL` callback: exact
  modifier match on press, stop on the key's release whatever the modifiers did meanwhile, repeats
  swallowed. Desktop-foreground only unless `voice.anywhere`. The hook only flips a flag; recording
  runs on its own MTA thread, because a blocking low-level hook stalls every keyboard.
- *Capture*: WASAPI through hand-written COM interop (`IMMDeviceEnumerator` → `IMMDevice` →
  `IAudioClient` → `IAudioCaptureClient`, vtable prefixes only), shared mode with
  `AUTOCONVERTPCM | SRC_DEFAULT_QUALITY` so the audio engine converts the mix format to 16 kHz mono
  16-bit PCM itself: no resampler in the helper, and no NuGet. `waveIn*` was the fallback and was
  not needed. The take is buffered in memory and written to `%TEMP%\hud-voice-<ticks>.wav`; the
  path goes over the existing stdout channel (`{"t":"voice","phase":"stop","path":…}`), which
  keeps megabytes of base64 off the JSON-lines pipe. Takes under 0.3 s are dropped as taps.
- *STT*: `whisper-server` spawned lazily on the first press (the model loads while you speak),
  `/inference` with the WAV, bracketed non-speech tags stripped, the WAV deleted either way. The
  server has no idle unload, so the companion kills it after `voice.idleSeconds` (300) without a
  note: the same VRAM policy as the drafting model, by a different mechanism. Missing binary or
  model is a notice in the Issues status line; nothing is downloaded.
- *Delivery*: `{t:"voice", phase:"text", text}` to widget clients, appended to the capture box by
  `wallpaper/js/issues.js` (`onVoice`); no keystroke synthesis.

Not measured yet: end-to-end latency on the target machine (the acceptance asks for about a
second from release with the server warm; `small.en` on a CUDA build is well under that for a
sentence in whisper.cpp's own benchmarks, the cold start adds the model load).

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

## 8. Code-grounded enrichment (2026-09-22)

The first release restated the note by design (section 3: a 4B model asked to elaborate
without source material invents). The ask that followed was an issue that knows the code:
where the bug lives, what the cause probably is, how to approach it. That needs the code in
the prompt; no model size substitutes for an absent context. Three questions were researched
(web, 2026-09-22, primary sources) and then measured.

**Harness.** Claude Code pointed at a local server works (llama-server has had an
Anthropic-compatible `/v1/messages` since PR #17570, Nov 2025) but carries 20-30k tokens of
fixed system prompt and tool schema per session and defeats the prompt cache unless its
attribution header is disabled; the general harnesses (opencode, aider, Goose, OpenHands)
add framework weight without control over output shape. For a fixed 5-10 turn job the right
layer is llama-server's OpenAI-compatible endpoint driven from the companion: tool-calling
turns with `tools`, then one tool-free request with a JSON-schema `response_format`, because
llama.cpp refuses tools and a grammar in one request (issue #11847). `--cache-reuse 256` and
`cache_prompt` keep the constant prefix (prompt + repo map) paid once per repo.

**Retrieval.** These repos are 20-200 files. A regex symbol map (types, members, first doc
sentence; 2-6k tokens) handed to the model up front plus `git grep` on demand covers what an
index would; SQLite FTS5 or tree-sitter would be justified at 1000+ files, embeddings not at
all for identifier-shaped queries (BM25 matches or beats dense retrieval on code in 2025-26
evaluations). No new dependency: git is the only child process.

**Model.** Candidates for a 16 GB RTX 5080 were ranked from model cards, llama.cpp issues and
community reports (Qwen3-Coder-30B-A3B, Qwen3.6-35B-A3B, Devstral Small 2 24B, gpt-oss-20b,
Nemotron 3 Nano, GLM-4.7-Flash, Gemma 4, Granite 4.x) and the top two mixture-of-experts picks
were downloaded, along with the dense Qwen3.5-9B as a middle option. Measured through
`tools/issue-enrich-bench.mjs` on 13 real notes against four local checkouts (desktop-hud,
sts2-spire-qol, sts2-draw-the-spire, claude-code-config); "hit" = an expected file cited,
"calls" = tool calls per note, seed 42, greedy:

| Explorer | On GPU | VRAM | Hit | Calls | p50 | p90 | Classifier exact | Notes |
|---|---|---|---|---|---|---|---|---|
| **Qwen3.5-4B Q4_K_M** | all | 4.0 GB (32k ctx) | **13/13** | 7.5 | **13 s** | 22 s | **25/30** | shipped; one server does both stages; measured last, with 240-line reads (the 30B row had 160-line reads, the 9B 240) |
| Qwen3.5-9B UD-Q4_K_XL | all | 6.6 GB | 13/13 | 9.8 | 18 s | 34 s | 16/30 | better calibrated (says "low" when unsure), missed the case-9 double patch, muddled case 1 |
| Qwen3-Coder-30B-A3B UD-Q4_K_XL | 12 of 48 expert layers | 8.5 GB + ~11 GB RAM | 13/13 | 8.0 | 63 s | 82 s | 23/30 | wrong about a guard it had read (case 1); spent calls on git_log |
| Qwen3.6-35B-A3B UD-Q4_K_XL | would need more offload | 22 GB file | not run | | | | | same class as the 30B, slower; pointless once the 30B lost on latency |

Spot checks against the code: the 4B's case-9 claim (two Harmony patches on
`Creature.GainBlockInternal` both crediting `BlockGained`) is true, and neither larger model
found it. The 4B's case-7 cause ignores the `HasNode(ButtonName)` guard it had read (the 9B
mentioned it). The 30B's case-1 cause claims the submit function lacks an early return it
has. Nothing here is a diagnosis; the reported confidence is the useful signal, and the
prompt asks for "low" plus what to check when the code shows no cause.

Two runs failed before the context was widened: a 22k-char C# map plus eight 160-line reads
overflowed 16k tokens. The shipped window is 32k with a transcript budget that forces the
answer at ~70% of it, and `read_file` returns up to 240 lines so a small file is one call.
Neither the 4B nor the others stop before the turn cap on their own; the cap is the budget.

Safety: `src/repos.js` exposes git-tracked text files only (ignored secrets are invisible by
construction), resolves every path inside the checkout, caps every result, and runs nothing
but git. The client can only name a repo the picker may file into, never a folder.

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
                                           [--sampling '{"temperature":0.7}'] [--seed 42]
node companion/tools/issue-enrich-bench.mjs <model.gguf> [--cpu-moe 36] [--only <repo or note substring>]
node companion/tools/repo-map.mjs <owner/repo>
```

The enrichment bench needs the fixture repos checked out under `github.repoRoots`; it writes
every enriched body to `companion/data/bench/enrich-<tag>.md`, which is where the judgement
above came from (the hit count only says the right file was cited).

The tool drives `companion/src/llm.js` itself, so it measures exactly the prompt, schema and label
mapping that ship (the "split" schema above; the research harness's plain and route variants were
one-off). Raw summaries from the research pass are in `issue-drafting-bench-results.jsonl` next to
this file. The web
research behind sections 1, 2 and 6 was done on 2026-09-21 against the llama.cpp, Ollama, LM Studio and
Microsoft documentation, the Hugging Face model pages and a WezTerm issue diagnosing the same voice
typing failure mode; the binaries and models used were downloaded fresh for the run and are not
committed.
