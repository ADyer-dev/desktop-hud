# Desktop HUD

[![test](https://github.com/ADyer-dev/desktop-hud/actions/workflows/test.yml/badge.svg)](https://github.com/ADyer-dev/desktop-hud/actions/workflows/test.yml)

Turns the Windows desktop into a workspace: live terminals you can type in, a calendar, todos and notes, now playing, and your Windows notifications. Every panel is a window you can move and resize. It runs as a Wallpaper Engine web wallpaper or, without Wallpaper Engine, as a desktop layer of its own.

![The HUD with demo data: a terminal, clock, calendar, todos and now playing](docs/demo.png)

Personal project for Windows 11. The screenshot uses made-up data; `companion/tools/demo-shot.mjs` renders it.

## How it works

Web wallpapers run in a sandbox with no processes, no files and no keyboard. A small local service fills those gaps, and a native helper does what only Windows APIs can.

```mermaid
flowchart LR
  ui[Wallpaper UI<br/>HTML, CSS, JS, xterm.js] <-->|WebSocket on 127.0.0.1<br/>token, Host and Origin checks| companion[Companion<br/>Node]
  companion --> pty[Terminals<br/>node-pty]
  companion --> ics[Calendar<br/>ICS feeds]
  companion --> toast[Windows notification<br/>database, read only]
  companion --> store[(Todos and notes<br/>JSON store)]
  companion <--> helper[HudHelper<br/>C#]
  helper --> win[Keyboard relay, clipboard,<br/>media sessions, audio levels]
  companion -.optional.-> llm[Local LLM<br/>drafts GitHub issues]
```

## Design decisions

| Decision | Why |
|---|---|
| A local companion instead of a browser extension or cloud service | The wallpaper sandbox cannot start processes or read the keyboard. A local service can, and nothing leaves the machine. |
| Loopback only, with a random token and Host and Origin checks | The socket can open a shell. Any web page can reach localhost, so the checks stop a page from using it. |
| Keys are captured only while the desktop has focus | Click any other window and the keyboard is normal again. System shortcuts such as Win and Alt+Tab always pass through. |
| Terminals live in the companion | Sessions survive wallpaper reloads and switches; the wallpaper reattaches and replays them. |
| Calendar through ICS links, not OAuth | No app registration, no stored refresh tokens, and it works with Google, Outlook and iCloud alike. |
| Issue drafts from a local model | Voice notes and quick ideas become GitHub issues without sending text to a cloud API. |

## Tests

```powershell
cd companion
npm ci
npm test
```

About 400 tests cover the companion and the wallpaper. The wallpaper tests load the real UI in headless Chrome against a fake companion, so they need no running service, and they run on GitHub for every pull request. The C# helper has its own tests in `companion/helper/tests/`.

## Docs

[docs/guide.md](docs/guide.md) covers setup, every widget and setting, desktop mode, logs and uninstalling.

## Tech

Vanilla JavaScript, xterm.js, WebGL, Node, node-pty, WebSockets, C# (.NET, WebView2, WASAPI, Windows media sessions), PowerShell.

## License

[MIT](LICENSE). Wallpaper Engine scenes and their art belong to their creators and are not included.
