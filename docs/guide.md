# Guide

Setup, every widget and setting, and operations. For what the project is and why, see the [README](../README.md).

## Layout

```
wallpaper/   the HUD page (HTML/CSS/JS, xterm.js), also a WE web wallpaper
companion/   local Node service: PTYs, notifications, calendar, storage
  helper/    HudHelper.cs – native keyboard relay, clipboard, media sessions
             MediaSessionPicker.cs – which media session the HUD follows (pure, unit tested)
             HudHost.cs + HostWindow.cs … – desktop mode host (WebView2), HostLogic.cs its unit-tested rules
install.ps1  one-shot setup (idempotent – re-run after any change)
```

## Why there's a companion

The HUD is a web page, so it cannot start processes or read files, and in Wallpaper Engine it
gets **no keyboard input at all** (mouse only). The companion (`127.0.0.1:17865`)
fills those gaps:

| Widget | Source |
|---|---|
| Terminal | `node-pty` running `C:\Program Files\Git\bin\bash.exe --login -i`. Sessions live in the companion, so they survive wallpaper reloads/switches. |
| Typing | When you click a terminal/todo/note, the wallpaper asks for *capture*. `HudHelper.exe` then swallows keys **only while the desktop is the foreground window** and relays them. Click any app (or anywhere else on the wallpaper) and your keyboard is normal again. Win-key combos, Alt+Tab, media/volume keys always pass through. |
| Now playing | `HudHelper.exe` reads Windows media sessions directly (the volume-flyout player: Spotify, browsers…) – title, artist, album art, position – and controls that session (play/pause, skip, click-to-seek). It follows the source that started playing last; with nothing playing it stays on the last one, then the current session, then Spotify. Every session goes out as a source with an id, and the helper's `media`, `seek` and `follow` commands take that id (`helper/MediaSessionPicker.cs`, tests: `helper/tests/run-tests.ps1`). WE's media integration is only a fallback. |
| Audio-reactive feed | Off by default; `"audio": { "loopback": true }` in `companion/config.json` turns it on. `HudHelper.exe` captures what the default **output** device plays (WASAPI loopback, never the microphone), computes 16 bands plus bass, mid, treble, level and beat (`helper/AudioAnalyzer.cs`, tests: `helper/tests/run-tests.ps1`) and streams ~30 frames/s into `HUD.audio`. Only the numbers leave the helper; no audio is written anywhere. While it flows, WE's audio listener stands down. |
| Notifications | Read from Windows' own toast database (`%LOCALAPPDATA%\Microsoft\Windows\Notifications\wpndatabase.db`). Read-only. |
| Calendar | Any ICS feed(s). |
| Todos / notes | `companion/data/store.json` |

Security: the socket gives a shell, so it listens on loopback only, rejects non-loopback
`Host` headers and any web `Origin`, and requires a random 256-bit token that
`install.ps1` writes into both `companion/config.json` and `wallpaper/config.js`.

## Setup

```powershell
powershell -ExecutionPolicy Bypass -File install.ps1
```

It downloads portable Node (into `companion/runtime`, nothing system-wide), installs
packages, compiles the helper and the desktop host with Windows' built-in `csc.exe`, generates
the token, adds a Startup shortcut, and starts the companion, which shows the HUD. Flags:
`-NoStartup`, `-NoStart`, `-Restart` (the only thing that ever stops a running companion, see
*What survives an update*).

Two programs can show the HUD, one at a time:

| Mode | Shown by | Switch to it |
|---|---|---|
| Desktop mode (default) | `HudHost.exe`, built by the installer | `install.ps1 -DesktopHost -Restart` |
| Wallpaper Engine mode | Wallpaper Engine (paid, on Steam) | `install.ps1 -WallpaperEngine -Restart` |

The switch is saved as `desktopHost.enabled` in `companion/config.json`, so later runs need no
flag. `-Restart` ends every terminal session.

### Desktop mode (no Wallpaper Engine)

`HudHost.exe` shows the HUD as a layer at the back of the desktop on one monitor: over the
normal Windows wallpaper (slideshows keep working), under every app window, clickable and
typeable. It uses the WebView2 runtime that ships with Windows 11 (Evergreen, updated by
Microsoft). Pick its monitor in `companion/config.json`:

```json
{ "desktopHost": { "monitor": "DELL U2723QE" } }
```

`monitor` is `"primary"`, `"secondary"` (the default: the single non-primary monitor) or a monitor name
exactly as Settings → System → Display shows it. A missing monitor falls back to the primary,
and the HUD moves back when it returns.

1. If Wallpaper Engine shows a Desktop HUD wallpaper, pick another one there (two HUDs fight
   over the terminal size and the key relay; the companion log warns when both connect).
2. Run `install.ps1` (add `-Restart` when a companion is already running). It downloads the
   pinned WebView2 SDK (checked by SHA-256 and Microsoft's signature), runs the C# unit tests
   and builds `HudHost.exe`. If `companion.log` says `host missing`, run `install.ps1 -DesktopHost`.
3. The HUD covers the desktop icons on its monitor: hide them (right-click the desktop → View →
   Show desktop icons) or delete them.
4. To see the Windows wallpaper, turn off **Dark Girl background** in the HUD's Settings; a
   theme, image or video you pick there paints over the wallpaper. The glass panels only blur
   what the HUD paints itself, so for blurred panels give it a background folder (below).
5. Audio reactivity needs `"audio": { "loopback": true }` in `companion/config.json`.

**Background folder.** The HUD can shuffle the pictures (.jpg, .jpeg, .png, .webp) of one
folder behind its panels: a random one, then another random one (never the same twice in a
row) every *Background shuffle (minutes)*, with a 1.5 s crossfade (none when Windows asks for
reduced motion). The Dark Girl scene, image and video stay off while a folder is set, and the
shuffle pauses while the HUD is paused. Set the folder in Settings → **Background folder**, or
give desktop mode a default in `companion/config.json` (a folder typed in Settings wins):

```json
"backgrounds": { "folder": "C:/Users/you/Pictures/backgrounds" }
```

The companion reads the folder from its own saved settings, never from the page, and serves
only image files directly inside it (`/backgrounds/list`, `/backgrounds/image?name=`, both
token-checked). A folder set only in Wallpaper Engine's own properties panel is not seen by the
companion; set it in the HUD's Settings. A changed `backgrounds.folder` applies when the HUD
next reconnects (reload it, or restart the companion).

Right-click on empty HUD space opens the Windows desktop menu with **Display settings** and
**Personalize** on top. It is the classic menu: *View*, *Sort by* and *Refresh* may be missing
or grayed. The HUD pauses drawing (terminals keep running) while a window covers its monitor,
the session is locked, or the display is off. Win+D shows it above the desktop; click it and
type as usual.

Troubleshooting: the host's output is in `companion/data/logs/hudhost.log` (see *Logs and
restarting*); its exits and fatal errors are also in `companion.log` there. Microsoft
Defender may flag `HudHost.exe`, a locally built exe that hosts a browser and shell menus;
install.ps1 builds it from `companion/helper/*.cs`, so allow it there. `HudHost.exe
--dwm-transparency` is the fallback transparency method if the page shows a black background.

### Wallpaper Engine mode

`install.ps1 -WallpaperEngine` copies the wallpaper to
`wallpaper_engine\projects\myprojects\desktop-hud`. Then in Wallpaper Engine:

1. **Installed** tab → pick **Desktop HUD**.
2. Settings → **Performance** → *Other application focused / maximized*: **Keep running**
   (otherwise it pauses while you work; terminals keep running either way, the view just freezes).
3. Settings → **General**: make sure *media integration* is on (for now playing).
4. Hide desktop icons (right-click desktop → View → *Show desktop icons*) – they sit on
   top of the wallpaper and eat clicks. Or keep them and move widgets out of their way.
5. Tweak in the wallpaper's properties panel, or in the HUD's own **Settings** (dock →
   *Settings*, see below): theme options (colored / earring / motion / sound responsive /
   glitch / brightness), or a custom image/video instead, panel opacity, UI scale,
   terminal font size, 12/24h, seconds, and per-widget toggles.

### Dark Girl theme (local only)

The background recreates **Dark Girl | Clock | Audio Responsive | 4K** (Workshop 3446801024).
That's a *scene* wallpaper, and WE can't mix scene content with web widgets or stack two
wallpapers, so `install.ps1` extracts the artwork and fonts from **your own subscribed copy**
(`companion/tools/extract-theme.mjs` unpacks `scene.pkg` and decodes its DXT/LZ4 textures)
into `wallpaper/themes/darkgirl/`. That folder is gitignored and the wallpaper project is
`"visibility": "private"` – nothing is uploaded. Unsubscribing and re-running install turns
the theme off (the HUD falls back to a plain gradient).

The scene's effects are rebuilt in WebGL (`wallpaper/js/scene.js`): gradient backdrop,
portrait + earring layers, slow cloud-motion drift, and chromatic aberration +
brightness pulse driven by WE's audio spectrum. The glitch reacts to *beats* (bass spiking
above its running average), not loudness, so sustained loud music stays clean; strength is
the **Theme: glitch intensity** slider (default 25%, 0 turns it off), in WE's panel or the
HUD's own Settings. The Anurati day name / Quicksand date / Lemon
Milk now-playing typography is the scene's own. Not recreated: iris movement.

### Calendar

Right-click the calendar → **Settings…** → **+ Add calendar**, then paste the calendar's secret
ICS address and click **Add**. Each calendar has a name, a color (its events show it), an on/off
switch, **Test** (downloads it once and counts its events) and **✕** (remove, with Undo). A
saved address shows only as "set"; **Replace** pastes a new one. The status line shows
"N calendars, last sync Xm ago", or the error.

The list lives in `companion/config.json` as `calendar.sources`. An older `calendar.icsUrls`
list still works: the sheet shows its entries and moves them into `sources` on the first save.
Where to find the link:

- **Google** – one secret address per calendar (repeat for each calendar in the left sidebar).
- **Outlook.com / Microsoft 365** – Settings → Calendar → *Shared calendars* → *Publish a
  calendar* → copy the **ICS** link.
- **iCloud** – Calendar app → share icon next to the calendar → *Public Calendar* → copy the
  `webcal://` link (it is used as https).
- **An exported file** – edit `config.json` by hand: a source whose `url` is a full path such as
  `"C:\\Users\\you\\Documents\\work.ics"`. A file is a snapshot: it only changes when you export again.

The calendar section is applied **live**: a save in the sheet, or in `config.json`, updates the
widget within a couple of seconds – no companion restart, so terminal sessions are untouched. Links are
re-fetched every `refreshMinutes` (default 10). A meeting with a Google Meet link (Google's feed
carries it) shows a **Meet** tag; click the row and the call opens in your default browser. The
widget is otherwise read-only, and these links are
secrets (anyone holding one can read that calendar); `config.json` is git-ignored. Other config
sections still need a restart (`install.ps1 -Restart`, or `stop-companion.ps1` then
`start-companion.vbs`).

## Using it

**Windows.** Every widget is a free-floating window: drag it by its title bar, resize from
the bottom-right corner (appears on hover). The clock and now-playing are frameless – drag
them anywhere (a dashed outline shows on hover). Now-playing sits under the portrait's chin
as an overlay (song, artist, visualizer, click-to-seek line; controls on hover); the
*Now playing: panel style* property switches it to a glass panel with album art instead. Positions snap to an 8px grid and are saved
in the companion as screen fractions. Hover the bottom-centre edge of the screen for the dock:
**Lock layout** (prevents accidental drags), **Reset layout** and **Settings**.

**Settings.** Every wallpaper property (the same list as Wallpaper Engine's properties panel:
theme, glitch intensity, brightness, custom background, accent, opacity, scale, terminal font,
clock, widget toggles), editable from the wallpaper itself, so nothing depends on WE's panel
when the page is opened through the companion or the WE copy has drifted from this folder.
Changes apply at once and are saved in the companion (`settings` in `store.json`, mirrored to
the page's localStorage so they hold even while the running companion predates the key). A
value set here **overrides** WE's panel for that property; ● marks an override, ↺ per row or
*Reset all* drops them and WE / `project.json` applies again. The glitch row's **Test** fires
one synthetic beat so the strength can be judged without music (outside WE there is no audio
feed, so the glitch never fires on its own there). The feed is normalised by the loudest
recent level (capped at 10x), so a player whose own volume slider sits low still drives the
glitch; WE's *audio threshold* (Settings → General → Audio) should stay at 0 or a quiet
source is gated to nothing before the wallpaper sees it. Inside WE the feed only runs while the
wallpaper's **Audio recording** box is ticked (WE → select Desktop HUD → properties pane on
the right; it is off for a freshly imported project), and WE records the **Windows default
output device**, so music going through another device (a player's own output setting, a
headset that is not the default) reaches WE as silence; WE → Settings → General → Audio →
*Audio input device* picks the device to listen to. The panel tells the two apart under the
glitch row (no samples at all, or samples that stay flat while now playing says a track is
playing), since a beat-driven glitch with no beats looks like a dead slider. The custom image/video rows are path boxes
(absolute, or relative to `wallpaper/`) since a wallpaper cannot browse the disk. Combo
properties are a row of buttons, not a dropdown: a `<select>` that becomes visible crashes
the renderer of Wallpaper Engine's Chromium (the desktop turns into a
STATUS_ILLEGAL_INSTRUCTION error page until the wallpaper is re-applied), so nothing in the
wallpaper may use one. The schema lives in `wallpaper/js/settings.js`; `node companion/tools/check-props.mjs` fails when it and
`project.json` disagree.

**Lock screen.** *Set as lock screen* at the bottom of Settings renders the background as it
looks right now (theme options, brightness, dim; no widgets, motion or glitch) at the primary
monitor's resolution and makes it the Windows lock screen picture. Windows draws its own clock,
day name and date over it; Windows Spotlight and the lock-screen tips overlay are switched off
so the picture stays. It is per-user (WinRT `LockScreen.SetImageFileAsync`, no admin, Home
edition is fine) and works from a shell too: `node companion/tools/set-lockscreen.mjs`
(`--size WxH`, `--render-only`). The still is the wallpaper page opened in a headless Edge or
Chrome with `?still=1`, served from a throwaway loopback port (WebGL cannot read `file://`
textures); the picture is written to `companion/data/lockscreen.png`.

**Terminals.** Each terminal is a tab, Git Bash (`❯_`) or Windows PowerShell (`PS`):
`+ Bash` / `+ PS`, double-click empty tab-bar space (Bash), Ctrl+Shift+T / Ctrl+Shift+P.
New tabs open in `terminal.cwd` – by default the folder that contains `desktop-hud`
(`install.ps1 -TerminalDir <dir>` to change). Middle-click or ✕ closes; a dot marks background
tabs with new output. The ◫ button splits all terminals into a grid instead.

**Pop out / dock.** ⧉ on a tab (or Ctrl+Shift+O) opens that *same live session* in its own
Windows Terminal window – nothing restarts; the tab stays, dimmed with ↗. To bring it back,
drag the window onto the terminal widget (a dashed "drop to dock" outline appears while you
drag), click its tab, or just close the window (`exit` ends the shell for real). This works
because shells live in the companion and windows are thin clients (`companion/src/attach.js`),
so the **HUD Bash** / **HUD PowerShell** Start-menu shortcuts and Windows Terminal profiles
open windows that can be docked too. A shell window started some other way can't have its
running process moved into another program (Windows doesn't allow it), so dropping one on the
widget opens a matching tab in the same folder and leaves the original window alone.

Click a terminal, then type – or skip the mouse: with the desktop focused (Win+D), **Ctrl+`**
focuses the terminal, and pressing it again moves to the next widget (Shift reverses).
The strip under the tabs shows the shortcuts that apply right now (Ctrl+Tab once there are
two tabs, Ctrl+C while text is selected, …) and retires each one after you have used it five
times; **?** in the bar lists them all and switches the strip between *All*, *Contextual* and
*Off* (also the *Terminal: shortcut hints* wallpaper property; *Reset* brings retired hints
back). Shortcuts (Windows Terminal-like):

| Keys | Action |
|---|---|
| Ctrl+` / Ctrl+Shift+` | focus next / previous widget (works with nothing focused) |
| Ctrl+Shift+T / Ctrl+Shift+P | new Bash / PowerShell tab |
| Ctrl+Shift+O | pop the current tab out into a window |
| Ctrl+Shift+W | close terminal |
| Ctrl+Tab / Ctrl+Shift+Tab | next / previous |
| Ctrl+Alt+1…9 | jump to tab N |
| Ctrl+Alt+← / → | previous / next tab |
| Ctrl+Shift+G or ◫ button | toggle tabs ↔ split grid |
| select with the mouse | copies on release ("Copied" flashes); Ctrl+C / Ctrl+Shift+C also copy |
| Ctrl+V / Ctrl+Shift+V | paste |
| Shift+PgUp/PgDn, Ctrl+Shift+Home/End | scroll |

Full-screen apps that draw their own selection (tmux, vim with `mouse=a`) copy through the
terminal's OSC 52 sequence, which the widget honours (write-only: programs can set the
clipboard, never read it). Apps that only ask for mouse clicks and wheel reports (Claude
Code) don't take the mouse away: dragging over them still selects and copies as in a plain
shell, and the wheel still scrolls the app.

**Todo / Notes / Issues.** Ctrl+Tab switches tabs, Tab moves between fields, Esc or clicking
elsewhere releases the keyboard. Todo box: Enter adds. Tasks nest: the **+** on a row opens a
box under it (Tab reaches it too), Enter adds a subtask and keeps the box open for the next
one, Esc closes it. Subtasks nest as deep as you like and a parent shows how many of its own
are done. Checking a task checks everything under it; reopening a subtask reopens the tasks
above it; deleting a task takes its subtasks with it; Clear done prunes at every level.
Notes: Enter = newline, Ctrl+N = new note. Long text wraps and the box grows with it (then
scrolls, keeping the caret in view). Closing the last terminal spawns a fresh one.

**Calendar.** The wheel scrolls the agenda anywhere over the widget. From the keyboard
(Ctrl+` to the widget): ↑↓ and PgUp/PgDn scroll, ← → change the month, Home jumps to today,
End to the bottom of the agenda, Esc releases the keyboard.

**Notifications.** Click a notification (or Ctrl+` to the widget, ↑↓, Enter) to open it. Toasts
that carry a protocol deep link (Slack, Signal, Windows Security, …) open exactly what the real
toast would – the conversation itself; the rest bring their app up, and the row's tooltip says
which of the two a click will do. Discord is the notable "app only" case: its toasts carry no
link at all (title, body, avatar), and the map from a toast to its channel lives only inside
Discord's own process, so no outside reader can open the message. System toasts with nothing
behind them just shake. The widget is a log, not a mirror: Slack withdraws a toast from Windows
the moment the message is read on any device, so notifications are kept for
`notifications.retainHours` (default 24; 0 = mirror Windows) after they are withdrawn – in
memory only, so a companion restart starts again from what Windows still has. Slack only raises
a toast when it isn't the focused window, and honours its own notification schedule/DND.

**What survives an update.** Todos, notes, layout, issue drafts and view state (active tabs,
terminal layout) live in `companion/data/store.json`; terminal sessions live in the companion
process, so stopping it ends every session (including any Claude Code run inside one).
Re-running `install.ps1` therefore never stops a running companion on its own: wallpaper-only
changes re-sync and reload with all sessions intact, and changes to what the companion runs
from (`companion/src`, the helper, `config.json`, packages) are synced to disk but the old
process keeps running, with a warning listing what changed. Pass `-Restart` when losing the
sessions is fine; that is the only flag that stops it.

### GitHub issues

The **Issues** tab files an issue into one of your repos. With the local drafting model
installed (see below) it is a capture box and a card: describe the thing in a sentence
("the parallax jitters when Spotify changes track", "mod idea: relic that refunds a card play
on kill"), press **Enter**, and the draft appears as a card underneath: repo, kind and
priority, title, the repo's labels, and the description rendered; glance, **Ctrl+Enter**
files it. The model picks only from the repo's own labels: the companion maps the kind of
issue to `bug`, `feature`/`enhancement`, `mod-idea`, `documentation`, `testing`, `question`
or `research`, adds an area label only when the note names the area, and a
`priority:high/low` label only in repos that define them. With no repo picked it routes the
note to one of the repos listed in `github.repoHints`; a note that names one of them ("spire
qol: …", "sts2-draw-the-spire …") goes there without asking the model. After filing, the
repo stays selected for the next note, but only as a default: a note naming another of those
repos drafts there instead. A repo you pick in the fields always holds. About 0.5 s per draft
on the GPU, 2 s when the model has to wake up, 4 s on the CPU. Everything stays on this machine.

**Editing.** The fields behind the card (repo, labels, title, description) open with
**Ctrl+E**, the card's Edit button, or a click on the part of the card to change; Ctrl+E
(or Done) shows the card again. In the fields: type to filter the repo list (↑↓, Enter),
the labels field offers that repo's own labels the same way (↑↓, Enter toggles, Backspace
removes the last one; Ctrl+L jumps there), Enter in the title moves to the description,
Ctrl+R reloads the repo and label lists. With the model off the fields are the tab, as
they are the only way to write an issue then. The draft is saved as you type and a failed
request never clears it; filed issues are listed underneath as cards (click to open).

Create a **fine-grained token** (GitHub → Settings → Developer settings): repository access
*All repositories* (or *Only select repositories* for the ones you file into), permission
**Issues: Read and write**, nothing else. A token with no repository access authenticates
fine but lists no repos, which the tab reports. Put it in
`companion/config.json` (git-ignored) or the `HUD_GITHUB_TOKEN` environment variable, then
restart the companion:

```json
{
  "github": {
    "token": "github_pat_…",
    "repos": ["you/repo-one", "you/repo-two"],
    "labels": [],
    "repoHints": { "you/repo-one": "the windows desktop hud", "you/repo-two": "mod ideas backlog" }
  }
}
```

`repos` is the allowlist behind the picker – leave it empty to list every non-archived repo
the token can reach (owned, collaborator or org member; a fine-grained token can still only
file into the repos it was granted). `labels` are added to every issue on top of the ones
picked per issue. Same model as `discord-feedback-to-issues`: the token never reaches the
wallpaper, which only sends `{ repo, labels, title, body }`; the companion re-validates the
repo, checks every label against the repo's own list, cleans the text, refuses double
submits and caps filing at 10/minute. `repoHints` (optional) is what the capture box routes
by when no repo is picked: one line per repo saying what lives there.

### Local-only repos (git-bug)

Repos with no GitHub remote can be filed into too, with no token. Their issues go into
[git-bug](https://github.com/git-bug/git-bug), which stores each issue inside the repo's own git
data (`refs/bugs`): nothing leaves the machine, and a plain `git push` never sends them.
`install.ps1` downloads a pinned, hash-checked `git-bug.exe` into `companion/runtime/git-bug`.
List each repo's folder in `companion/config.json`; it shows in the picker as `local/<folder>`:

```json
{
  "github": {
    "localRepos": ["C:/Users/you/projects/print-o-matic"],
    "repoHints": { "local/print-o-matic": "label printer scripts" }
  }
}
```

Each folder must already be a git checkout (`git init`). The first issue filed in a repo creates
its git-bug identity from that repo's `git config user.name` and `user.email`. Labels offered
are a default set (`bug`, `feature`, `documentation`, `testing`, `question`, `research`,
`priority:high`, `priority:low`; override with `github.localLabels`) plus any label the repo's
issues already use. Bodies are capped at 25,000 characters (the Windows command-line limit).
Clicking a filed local issue opens it with `git-bug bug show` in a console window; browse them
all with `companion\runtime\git-bug\git-bug.exe termui` inside the repo.

### Local drafting model

`install.ps1` downloads a portable [llama.cpp](https://github.com/ggml-org/llama.cpp)
`llama-server` (CUDA 13 build, the one with an RTX 50 target) into `companion/runtime/llama`
and [Qwen3.5-4B Q4_K_M](https://huggingface.co/unsloth/Qwen3.5-4B-GGUF) (2.7 GB, Apache 2.0)
into `companion/models`, both ignored by version control; `-NoLlm` skips them. The companion
runs the server on loopback, unloads the model after 5 idle minutes (0.3 GB of VRAM instead
of 3.1 GB, so a game gets it back) and reloads it on the next draft. Config, all optional:

```json
{
  "llm": {
    "enabled": true,
    "model": "models/Qwen3.5-4B-Q4_K_M.gguf",
    "sleepSeconds": 30,
    "gpuLayers": 99,
    "sampling": { "temperature": 0, "topP": 0.8, "topK": 20, "minP": 0, "presencePenalty": 1.5 }
  }
}
```

`gpuLayers: 0` keeps the model off the GPU entirely (about 4 s per draft). `sampling` is the
[Qwen3.5 model card's](https://huggingface.co/Qwen/Qwen3.5-4B) instruct-mode recipe with the
temperature at 0: the card's 0.7 scored two fewer exact label sets on the fixtures, and greedy
drafts repeat. Thinking is off through the template's `enable_thinking` switch, the only one
the card supports. Any GGUF works in `model` (Unsloth's UD-Q4_K_XL measured the same exact
count as Q4_K_M for 160 MiB more VRAM); the prompt is
`companion/prompts/issue-draft.system.md` and
`node companion/tools/issue-draft-bench.mjs <model.gguf> [--sampling '{"temperature":0.7}']`
scores a model, prompt or sampling change against the fixture set (the shipped setup gets
25/30 exact label sets; how the choice was made is in `docs/research/`). Windows voice typing (Win+H) cannot type into a wallpaper; dictating a
note goes through the push-to-talk chord instead (see **Voice notes** below).

### Staying out of the way

The model is background work and loses every contest with what you are doing. On spawn the
companion puts `llama-server` in the Idle priority class, and once the model has loaded
`companion/helper/LowPri.exe` (compiled by `install.ps1`) marks the process EcoQoS (Windows
schedules it onto the E-cores whenever the P-cores have foreground work), sets its memory
priority to low (its pages are evicted first) and its WDDM scheduling class to idle (its GPU
work packets go last). The server's own threads run low (`--prio -1`) and are capped. Before
a draft, once our own GPU work has been quiet for two seconds, the companion asks
`nvidia-smi` for utilization and the shell whether a full-screen app owns the display; it
waits up to `gpuWaitSeconds` for the GPU to come free and then refuses the draft ("the gpu
is busy with another program") instead of contending. After `sleepSeconds` idle the weights
leave VRAM and RAM (0.2 GB and 0.4 GB stay for the process, at 0 % CPU). Config, all optional:

```json
{
  "llm": {
    "yield": { "lowPriority": true, "threads": 8, "gpuBusyPct": 70, "gpuWaitSeconds": 10 }
  }
}
```

`threads: 0` lets llama-server pick (all cores); `gpuBusyPct: 0` never checks the GPU;
`lowPriority: false` leaves the process at normal priority.
`node companion/tools/model-matrix-bench.mjs <manifest.json> --route --cpu` scores a list of
GGUFs on the fixtures and measures each one's loaded and asleep footprint.

### Code-grounded drafts

The short draft is what the note says; the second stage is what the code says. When the
repo you are filing into has a local checkout, the same model then explores it with four
read-only tools (search over tracked files with `git grep`, read a file range, list a
folder, recent commits for a file), seeded with a map of the repo: every tracked file plus
the top-level symbols of each source file and the first sentence of its doc comment. After
a handful of calls it answers through a JSON grammar and the body grows three sections:
**where to look** (files and functions, each with a line on why), **likely cause** with the
model's own confidence, and **suggested approach**. Every cited path is checked against
the checkout's tracked files before it reaches the form, so nothing it did not see gets
cited. The status line shows each tool call while it runs, about 15 s in all; the form is
usable throughout, Ctrl+Enter files whatever is on screen, and edits you make meanwhile
are kept, with the new sections appended. Filing, redrafting or changing repo drops a
result that arrives late.

Checkouts are found by scanning `github.repoRoots` (default: the folder that holds
`desktop-hud`) three levels deep for `.git` folders and matching each origin remote to the
repo name, so nested workspaces work. The model sees git-tracked text files only: anything
ignored (`config.json`, `.env`, `local.props`) is invisible even when asked for by name,
paths cannot leave the checkout, and no tool writes or runs anything. Config, all optional:

```json
{
  "github": { "repoRoots": ["C:\\Users\\you\\code"] },
  "llm": {
    "enrich": { "enabled": true, "model": "", "maxTurns": 8, "contextTokens": 32768 }
  }
}
```

`enrich.model` empty means the classifier's own server, started with the larger window
(about 4 GB of VRAM while awake instead of 3). A different GGUF there runs on its own
`llama-server`; `cpuMoeLayers` keeps that many layers' expert weights in system RAM for a
mixture-of-experts model bigger than the card. That path was measured and rejected for the
default: on the 13 enrichment fixtures (`companion/prompts/issue-enrich.fixtures.json`,
real notes against real checkouts) the 4B found the expected file in all 13 and took 13 s per
note; Qwen3.5-9B found 13 at 18 s with no better text; Qwen3-Coder-30B-A3B with 36 of 48
expert layers in RAM found 13 at 63 s and was wrong more often about what it read. What
matters is the context the model gets, not its size. The prompt is
`companion/prompts/issue-enrich.system.md`,
`node companion/tools/repo-map.mjs <owner/repo>` prints exactly what the model sees of a
checkout, and `node companion/tools/issue-enrich-bench.mjs <model.gguf>` scores a model
or prompt change and writes every enriched body to `companion/data/bench/` for reading.
The model's causes are leads to check, not diagnoses: it reads the guard it is looking at
correctly most of the time, and the confidence it reports is worth reading.

### Voice notes

Hold a push-to-talk chord, say the note, release: the sentence lands in the Issues
capture box (the body field when the drafting model is off) and Enter → draft →
Ctrl+Enter works as if you had typed it. Everything stays on the machine: `HudHelper`
records the default microphone while the chord is held (WASAPI, 16 kHz mono) and the
companion transcribes the take with a local [whisper.cpp](https://github.com/ggml-org/whisper.cpp)
`whisper-server` (MIT). The chord is one more case in the helper's existing keyboard hook
and is **off until you set one**. Nothing is downloaded for this, by `install.ps1` or
otherwise; set it up by hand:

1. From a [whisper.cpp release](https://github.com/ggml-org/whisper.cpp/releases), take
   the Windows CUDA x64 zip (`whisper-cublas-…-bin-x64.zip`; the CPU zip also works, set
   `"gpu": false`) and extract `whisper-server.exe` **with the DLLs next to it** into
   `companion/runtime/whisper/`.
2. Put a ggml model in `companion/models/`: `ggml-small.en.bin` (466 MB, the default) or
   `ggml-large-v3-turbo.bin` (1.6 GB, better on jargon), both from
   [ggerganov/whisper.cpp on Hugging Face](https://huggingface.co/ggerganov/whisper.cpp/tree/main).
3. Set a chord in `companion/config.json`, then run `install.ps1 -Restart` when it suits
   you (it ends the terminal sessions): that recompiles `HudHelper.exe` with the chord
   support and the companion reads the chord at startup.

```json
{
  "voice": {
    "chord": "ctrl+shift+space",
    "model": "models/ggml-small.en.bin"
  }
}
```

Other keys, all optional: `server` (default `runtime/whisper/whisper-server.exe`),
`anywhere` (default `false`: like Ctrl+\`, the chord only works while the desktop is the
foreground window; `true` makes it global), `maxSeconds` (60, a take stops there),
`idleSeconds` (300: the server is killed after that long without a note, so the model's
VRAM goes back to games; the next press starts it again while you speak), `language`
(`"en"`; `"auto"` only with a multilingual model), `threads` (4), `gpu` (`true`) and
`port` (17868). A chord is `ctrl`/`alt`/`shift` plus one key (a-z, 0-9, f1-f24, space,
pause, scrolllock, insert, home, end, pageup, pagedown, backquote, numpad0-9); a spare key
such as `f13` or `pause` works alone. Win combinations are refused (Windows owns them),
and chords with Alt can flash the menu bar of the app in front when Alt is released, so
Ctrl+Shift is the better pair. Windows must let desktop apps use the microphone
(Settings → Privacy & security → Microphone). A missing binary or model, a denied or
missing microphone, or a take under 0.3 s shows up as a notice in the Issues status line;
the recording is a temp WAV deleted right after transcription.

## Other config (`companion/config.json`)

```json
{
  "terminal": { "cwd": "C:\\Users\\you\\code", "default": "bash",
                "profiles": { "powershell": { "shell": "pwsh.exe" } } },
  "notifications": { "ignoreApps": ["Windows Security"], "max": 30, "retainHours": 24 }
}
```

## Logs and restarting

Every HUD log is in one folder: `companion/data/logs/`.

| File | What writes it |
|---|---|
| `companion.log` | the companion (also gets HudHost exits and fatal errors, llama/whisper crash lines) |
| `companion-stderr.log` | the companion's stderr, overwritten on each start: a crash before logging starts lands here |
| `hudhost.log` | HudHost.exe output (desktop mode) |
| `hudhelper.log` | HudHelper.exe stderr |
| `llama-server.log` | the drafting model server (`llama-enrich.log` when the explorer has its own server) |
| `whisper-server.log` | the voice-note server |

Each file rotates at 2 MiB: `name.log` becomes `name.log.1`, older files shift up to
`name.log.5`, and the oldest is deleted.

`install.ps1` adds two shortcuts to the Start menu and the desktop. Each runs as you (no
admin prompt) and ends with a Windows notification:

- **Restart HUD** (`scripts/restart-hud.ps1`): stops the companion, HudHost, HudHelper, the
  companion's own llama-server and whisper-server, and the host's WebView2 processes, then
  starts the companion the same way logon does and waits up to 20 s for it to answer. Every
  terminal session in the HUD ends. Other llama-servers and other node processes keep running.
- **Start HUD** (`scripts/start-hud.ps1`): does nothing when the companion already answers;
  otherwise the same as Restart HUD.

When the companion does not answer, the notification shows the log folder, an **Open logs**
button, and the last 20 lines of `companion-stderr.log` (when it has text) or `companion.log`.
Add `-WhatIf` to either script to see what it would stop and start without
touching anything. Self-tests: `scripts/tests/hud-control.test.ps1` (part of `npm test`).

## Development

Open `http://127.0.0.1:17865/?token=<token>` in a browser (the install output prints it).
Keyboard works natively there. Edit files in `wallpaper/`, then reload the page;
in Wallpaper Engine mode re-run `install.ps1 -NoStartup` to sync them there. Logs: `companion/data/logs/` (see *Logs and restarting*).

`npm test` in `companion/` runs the tests. The wallpaper ones load `wallpaper/` in headless
Chrome (or Edge; `CHROME_PATH` picks one) against a fake companion socket, so they need no
running companion and never touch the real one. `test/harness.mjs` is the entry point:
`open({ state, handlers })` serves the page, sends `state` on hello, answers requests from
`handlers`, and returns helpers to evaluate in the page, click, wheel, relay keys the way the
native helper does, and screenshot. Wallpaper Engine's browser still differs (no native wheel
scrolling in overflow boxes, no `<select>`), so check a change there before calling it done.

## Uninstall

`stop-companion.ps1`, delete the *Desktop HUD companion* shortcut from
`shell:startup`, and, if you used Wallpaper Engine mode, delete
`wallpaper_engine\projects\myprojects\desktop-hud`.
