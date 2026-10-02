import { spawn } from 'node:child_process';
import { EventEmitter } from 'node:events';
import path from 'node:path';
import fs from 'node:fs';
import { ROOT } from './config.js';
import { mediaLine, seekLine, followLine } from './media-commands.js';
import { readLines } from './logs.js';

const EXE = path.join(ROOT, 'helper', 'HudHelper.exe');

// Supervises HudHelper.exe (keyboard capture, clipboard, media keys).
export class Helper extends EventEmitter {
  /**
   * Creates an idle supervisor; start() spawns HudHelper.exe.
   *
   * @param {(msg: string) => void} log - companion logger
   * @param {((msg: string) => void) | null} [out] - receives the helper's stderr lines (logs/hudhelper.log); log when omitted
   * @param {{exe?: string, exists?: (p: string) => boolean, spawn?: typeof spawn}} [deps] - test seams; production code passes nothing
   * @returns {Helper} the supervisor
   * @example
   * const helper = new Helper(log, createLogger('hudhelper'));
   */
  constructor(log, out = null, deps = {}) {
    super();
    this.log = log;
    this.out = out || log;
    this.exe = deps.exe || EXE;
    this.exists = deps.exists || fs.existsSync;
    this.spawnFn = deps.spawn || spawn;
    this.proc = null;
    this.capture = false;
    this.desktopForeground = false;
    this.pendingClip = [];
    this.nowPlaying = { active: false };
    this.art = '';
    this.stopped = false;
    this.ptt = null; // push-to-talk chord line, re-sent when the helper restarts
    this.audio = false; // loopback audio feed (config audio.loopback), re-sent when the helper restarts
  }

  /**
   * Spawns HudHelper.exe, wires its stdout protocol and its stderr log, and respawns it 2 s after an exit.
   *
   * @returns {void}
   */
  start() {
    if (!this.exists(this.exe)) {
      this.log(`helper missing (${this.exe}) — keyboard capture disabled. Run install.ps1.`);
      return;
    }
    const proc = this.spawnFn(this.exe, [], { stdio: ['pipe', 'pipe', 'pipe'], windowsHide: true });
    this.proc = proc;
    readLines(proc.stdout, (line) => this.#handle(line));
    readLines(proc.stderr, (line) => this.out(`helper stderr: ${line}`));
    proc.on('exit', (code) => {
      this.proc = null;
      if (this.stopped) return;
      this.log(`helper exited (${code}); restarting in 2s`);
      setTimeout(() => this.start(), 2000);
    });
    proc.stdin.on('error', () => {});
    if (this.capture) this.#send('capture 1');
    if (this.ptt) this.#send(this.ptt);
    if (this.audio) this.#send('audio on');
  }

  #handle(line) {
    let msg;
    try { msg = JSON.parse(line); } catch { return; }
    if (msg.t === 'key') this.emit('key', msg);
    else if (msg.t === 'fg' || msg.t === 'ready') {
      if (msg.desktop !== this.desktopForeground) {
        this.desktopForeground = msg.desktop;
        this.emit('foreground', msg.desktop);
      }
    } else if (msg.t === 'media') {
      // drop the helper's own message type: this object is re-labelled when it is broadcast
      // (as 'nowplaying') and embedded in the state snapshot, and a leftover t would win
      const { t, ...np } = msg;
      this.nowPlaying = { ...np, at: Date.now() };
      this.emit('media', this.nowPlaying);
    } else if (msg.t === 'art') {
      this.art = msg.data;
      this.emit('art', msg.data);
    } else if (msg.t === 'voice') {
      this.emit('voice', msg);
    } else if (msg.t === 'audio') {
      this.emit('audio', msg); // ~30/s while sound plays, then one {active:false}
    } else if (msg.t === 'move') {
      this.emit('move', msg);
    } else if (msg.t === 'clip') this.pendingClip.shift()?.(msg.text);
    else if (msg.t === 'error') this.log(`helper error: ${msg.message}`);
  }

  #send(line) { this.proc?.stdin.write(line + '\n'); }

  setCapture(on) {
    if (on === this.capture) return;
    this.capture = on;
    this.#send(`capture ${on ? 1 : 0}`);
  }

  // voice notes: "ptt <vk> <mods> <anywhere> <maxSeconds>" arms the chord in the helper's
  // hook (voice.js builds it), null disarms it. off unless voice.chord is configured
  setPushToTalk(line) {
    this.ptt = line || null;
    this.#send(this.ptt || 'ptt off');
  }

  /**
   * Turns the helper's loopback audio feed on or off (default output device, never the microphone).
   *
   * @param {boolean} on - true starts capture and ~30 Hz band frames; false stops it
   * @returns {void}
   * @example
   * helper.setAudio(cfg.audio.loopback);
   */
  setAudio(on) {
    const next = !!on;
    if (next === this.audio) return;
    this.audio = next;
    this.#send(`audio ${next ? 'on' : 'off'}`);
  }

  // id (optional) = a media session id from nowPlaying.sources; without it the helper acts on
  // the followed session
  media(action, id) {
    const line = mediaLine(action, id);
    if (line) this.#send(line);
  }

  seek(seconds, id) {
    const line = seekLine(seconds, id);
    if (line) this.#send(line);
  }

  // pin the HUD to a source by id; no id returns to the automatic newest-playing pick
  follow(id) { this.#send(followLine(id)); }

  setClipboard(text) { this.#send(`clipset ${Buffer.from(String(text), 'utf8').toString('base64')}`); }

  getClipboard() {
    if (!this.proc) return Promise.resolve('');
    return new Promise((resolve) => {
      this.pendingClip.push(resolve);
      this.#send('clipget');
    });
  }

  stop() { this.stopped = true; this.proc?.stdin.end(); }
}
