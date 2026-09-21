# Desktop HUD

A Wallpaper Engine web wallpaper that turns a single monitor's desktop into a
workspace: clock, calendar, **live, typeable Git Bash terminals** (tabs or split
grid), now-playing/Spotify controls, todos + sticky notes, and your Windows
notifications.

```
wallpaper/   the WE web wallpaper (HTML/CSS/JS, xterm.js)
companion/   local Node service: PTYs, notifications, calendar, storage
  helper/    HudHelper.cs – native keyboard relay, clipboard, media keys
install.ps1  one-shot setup (idempotent – re-run after any change)
```

## Why there's a companion

Wallpaper Engine sandboxes web wallpapers: no processes, no files, no clipboard,
and **no keyboard input at all** (mouse only). The companion (`127.0.0.1:17865`)
fills those gaps:

| Widget | Source |
|---|---|
| Terminal | `node-pty` running `C:\Program Files\Git\bin\bash.exe --login -i`. Sessions live in the companion, so they survive wallpaper reloads/switches. |
| Typing | When you click a terminal/todo/note, the wallpaper asks for *capture*. `HudHelper.exe` then swallows keys **only while the desktop is the foreground window** and relays them. Click any app (or anywhere else on the wallpaper) and your keyboard is normal again. Win-key combos, Alt+Tab, media/volume keys always pass through. |
| Now playing | WE's built-in media integration (Windows media session – Spotify, browsers…). Buttons send media keys. |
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
packages, compiles the helper with Windows' built-in `csc.exe`, generates the token,
copies the wallpaper to `wallpaper_engine\projects\myprojects\desktop-hud`, adds a
Startup shortcut, and starts the companion. Flags: `-NoStartup`, `-NoStart`.

Then in Wallpaper Engine:

1. **Installed** tab → pick **Desktop HUD**.
2. Settings → **Performance** → *Other application focused / maximized*: **Keep running**
   (otherwise it pauses while you work; terminals keep running either way, the view just freezes).
3. Settings → **General**: make sure *media integration* is on (for now playing).
4. Hide desktop icons (right-click desktop → View → *Show desktop icons*) – they sit on
   top of the wallpaper and eat clicks. Or keep them and set the *Left gutter* property.
5. Tweak in the wallpaper's properties panel: accent color, background image/video,
   dim/blur, panel opacity, UI scale, column width, gutters, terminal font size, 12/24h,
   and per-widget toggles.

### Calendar

Google Calendar → Settings → your calendar → *Integrate calendar* → **Secret address in
iCal format**. Put it in `companion/config.json`:

```json
"calendar": { "icsUrls": ["https://calendar.google.com/calendar/ical/.../basic.ics"] }
```

Outlook/iCloud "publish calendar" ICS links work too. Restart the companion
(`stop-companion.ps1`, then `start-companion.vbs`) after editing config.

## Using it

Click a terminal, then type. Shortcuts (Windows Terminal-like):

| Keys | Action |
|---|---|
| Ctrl+Shift+T / Ctrl+Shift+W | new / close terminal |
| Ctrl+Tab / Ctrl+Shift+Tab | next / previous |
| Ctrl+Shift+G or ⊞ button | toggle tabs ↔ split grid |
| Ctrl+C (with selection) / Ctrl+Shift+C | copy (select with the mouse) |
| Ctrl+V / Ctrl+Shift+V | paste |
| Shift+PgUp/PgDn, Ctrl+Shift+Home/End | scroll |

Todo box: Enter adds. Notes: Enter = newline. Esc or clicking elsewhere releases the keyboard.
Closing the last terminal spawns a fresh one.

## Other config (`companion/config.json`)

```json
{
  "terminal": { "shell": "C:\\Program Files\\Git\\bin\\bash.exe", "args": ["--login","-i"], "cwd": "C:\\Users\\you" },
  "notifications": { "ignoreApps": ["Windows Security"], "max": 30 }
}
```

## Development

Open `http://127.0.0.1:17865/?token=<token>` in a browser (the install output prints it).
Keyboard works natively there. Edit files in `wallpaper/`, then re-run `install.ps1 -NoStartup`
to sync into Wallpaper Engine. Logs: `companion/data/companion.log`.

## Uninstall

`stop-companion.ps1`, delete the *Desktop HUD companion* shortcut from
`shell:startup`, and delete `wallpaper_engine\projects\myprojects\desktop-hud`.
