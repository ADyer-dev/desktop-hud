import { spawn } from 'node:child_process';
import { EventEmitter } from 'node:events';
import fs from 'node:fs';
import path from 'node:path';
import { ROOT } from './config.js';
import { tailLines } from './logs.js';

// voice notes for the issues capture box (issue #5). the helper records while the push-to-talk
// chord is held and hands over a 16 khz mono wav; this supervises a whisper.cpp whisper-server
// child on loopback (same shape as llm.js with llama-server) and turns the wav into text. the
// server starts lazily on the first press, so it loads while you speak, and is killed after
// idleSeconds without a note: whisper-server has no idle unload of its own, and vram should be
// free for games. nothing is downloaded here; a missing binary or model is a clear notice.
//
// status (for the log and error messages):
//   off       no chord configured, or whisper-server / the model file is missing
//   stopped   configured, no server running (never used yet, or killed after idle)
//   starting  child spawned, model loading
//   ready     transcribing
//   error     kept crashing; reason says why

const HEALTH_POLL_MS = 150;
const START_TIMEOUT_MS = 60_000;      // model load from a cold disk cache
const TRANSCRIBE_TIMEOUT_MS = 60_000; // a 60 s take on the cpu fallback, with margin
const MAX_CRASHES = 3;                // within CRASH_WINDOW_MS: give up and report
const CRASH_WINDOW_MS = 10 * 60_000;
const MAX_TEXT = 2_000;               // chars, same cap as a typed note (llm.js MAX_NOTE)

// message is safe to show in the widget
export class VoiceError extends Error {
  constructor(message) { super(message); this.name = 'VoiceError'; }
}

// virtual-key codes for the chord's main key. win is left out on purpose: windows owns most
// win+ chords and a swallowed win key-up opens the start menu
const NAMED_KEYS = {
  space: 0x20, pause: 0x13, scrolllock: 0x91, insert: 0x2d, delete: 0x2e, home: 0x24, end: 0x23,
  pageup: 0x21, pagedown: 0x22, backquote: 0xc0, '`': 0xc0, capslock: 0x14, apps: 0x5d,
  numpad0: 0x60, numpad1: 0x61, numpad2: 0x62, numpad3: 0x63, numpad4: 0x64,
  numpad5: 0x65, numpad6: 0x66, numpad7: 0x67, numpad8: 0x68, numpad9: 0x69,
};
const MOD_BITS = { ctrl: 1, control: 1, alt: 2, shift: 4 };

// "ctrl+shift+space" -> { vk, mods } (mods: ctrl=1 alt=2 shift=4, the helper's encoding).
// null for an empty chord (the feature is off); throws VoiceError for one that cannot work
export function parseChord(chord) {
  const parts = String(chord || '').toLowerCase().split('+').map((p) => p.trim()).filter(Boolean);
  if (!parts.length) return null;
  let mods = 0, vk = 0;
  for (const p of parts) {
    if (MOD_BITS[p]) { mods |= MOD_BITS[p]; continue; }
    if (vk) throw new VoiceError(`voice.chord "${chord}" names two keys; use modifiers + one key`);
    if (/^[a-z0-9]$/.test(p)) vk = p.toUpperCase().charCodeAt(0);
    else if (/^f([1-9]|1\d|2[0-4])$/.test(p)) vk = 0x70 + Number(p.slice(1)) - 1;
    else if (NAMED_KEYS[p]) vk = NAMED_KEYS[p];
    else throw new VoiceError(`voice.chord "${chord}": unknown key "${p}"`);
  }
  if (!vk) throw new VoiceError(`voice.chord "${chord}" has no main key (modifiers alone cannot be held as a chord)`);
  // a bare letter or digit would eat that character everywhere the chord applies
  if (!mods && vk < 0x70 && vk !== 0x13 && vk !== 0x91) throw new VoiceError(`voice.chord "${chord}": a plain key needs ctrl, alt or shift (or use a spare key like f13-f24, pause or scrolllock)`);
  return { vk, mods };
}

// whisper marks non-speech as bracketed tags ("[BLANK_AUDIO]", "(wind blowing)"); a note wants
// only the words. control characters go the same way as in llm.js
const cleanTranscript = (text) => String(text ?? '')
  .replace(/\[[^\]]*\]|\([^)]*\)/g, ' ')
  // eslint-disable-next-line no-control-regex
  .replace(/[\x00-\x1f\x7f]/g, ' ')
  .replace(/\s+/g, ' ')
  .trim()
  .slice(0, MAX_TEXT);

export class Voice extends EventEmitter {
  /**
   * Creates an idle voice-note supervisor; whisper-server starts on the first note.
   *
   * @param {object} cfg - the voice block of config.json (server, model, port, chord, ...)
   * @param {(msg: string) => void} log - companion logger
   * @param {((line: string) => void) | null} [out] - receives whisper-server's own log lines (logs/whisper-server.log)
   * @returns {Voice} the supervisor
   * @example
   * const voice = new Voice(cfg.voice, log, createLogger('whisper-server'));
   */
  constructor(cfg, log, out = null) {
    super();
    this.cfg = cfg;
    this.log = log;
    this.out = out;
    this.server = path.resolve(ROOT, String(cfg.server || ''));
    this.model = path.resolve(ROOT, String(cfg.model || ''));
    this.proc = null;
    this.ready = null;    // promise of the current child becoming healthy
    this.stopped = false;
    this.crashes = [];
    this.idleTimer = null;
    this.busy = 0;
    this.state = 'off';
    this.reason = '';
    this.chord = null;
    try { this.chord = parseChord(cfg.chord); } catch (e) { this.reason = e.message; }
  }

  // configured = worth starting a server for; reason explains an "off" in the widget
  get configured() {
    if (!this.chord) { if (!this.reason) this.reason = 'no push-to-talk chord set (voice.chord in config.json)'; return false; }
    if (!fs.existsSync(this.server)) { this.reason = `whisper-server is not installed (expected ${path.relative(ROOT, this.server)}, see docs/guide.md "Voice notes")`; return false; }
    if (!fs.existsSync(this.model)) { this.reason = `whisper model missing: ${path.relative(ROOT, this.model)} (see docs/guide.md "Voice notes")`; return false; }
    return true;
  }

  get #base() { return `http://127.0.0.1:${this.cfg.port}`; }

  // the chord line for the helper ("ptt <vk> <mods> <anywhere> <maxSeconds>"), or null when
  // the feature is off. sent even when the server is missing, so a press explains itself
  get helperCommand() {
    if (!this.chord) return null;
    return `ptt ${this.chord.vk} ${this.chord.mods} ${this.cfg.anywhere ? 1 : 0} ${Math.round(Number(this.cfg.maxSeconds) || 60)}`;
  }

  // called at startup: only reports what is missing. the server itself waits for a press
  init() {
    if (this.configured) { this.state = 'stopped'; this.log(`voice: push-to-talk on ${this.cfg.chord} (whisper-server starts on first use)`); }
    else if (this.chord || this.reason) this.log(`voice: off (${this.reason})`);
  }

  // chord pressed: start loading the model while the user speaks. errors surface later, in
  // transcribe(), where the widget is listening for them
  warm() {
    if (this.state === 'error' || this.stopped) return;
    this.#ensure().catch(() => {});
  }

  #ensure() {
    if (this.proc && this.ready) return this.ready;
    if (!this.configured) { this.state = 'off'; return Promise.reject(new VoiceError(`voice notes are off: ${this.reason}`)); }
    const args = [
      '-m', this.model, '--host', '127.0.0.1', '--port', String(this.cfg.port),
      '-t', String(this.cfg.threads || 4),
      // a fixed language skips detection (faster, and english jargon is not misread as
      // another language); "auto" leaves it to the model (multilingual models only)
      '-l', String(this.cfg.language || 'en'),
      ...(this.cfg.gpu === false ? ['-ng'] : []),
    ];
    let proc;
    try {
      proc = spawn(this.server, args, { cwd: path.dirname(this.server), stdio: ['ignore', 'ignore', 'pipe'], windowsHide: true });
    } catch (e) { return Promise.reject(new VoiceError(`could not start whisper-server: ${e.message}`)); }
    this.proc = proc;
    this.state = 'starting';
    this.log(`voice: starting whisper-server (${path.basename(this.model)}, port ${this.cfg.port})`);
    const tailOf = tailLines(proc.stderr, this.out); // every line to logs/whisper-server.log
    proc.on('error', (e) => this.log(`voice: ${e.message}`));
    proc.on('exit', (code) => {
      if (this.proc === proc) { this.proc = null; this.ready = null; }
      if (this.stopped || proc.idleKill) { if (!this.stopped) this.state = 'stopped'; return; }
      const now = Date.now();
      this.crashes = [...this.crashes.filter((t) => now - t < CRASH_WINDOW_MS), now];
      const tail = tailOf();
      const why = tail.filter((l) => /error|fail/i.test(l)).pop() || tail[tail.length - 1] || '';
      this.log(`voice: whisper-server exited (${code}) ${why}`);
      // no automatic restart: the next press starts it again, unless it keeps dying
      if (this.crashes.length >= MAX_CRASHES) { this.state = 'error'; this.reason = `whisper-server keeps exiting (code ${code}); see data/logs/whisper-server.log`; }
      else this.state = 'stopped';
    });
    this.ready = this.#waitHealthy(proc);
    return this.ready;
  }

  // whisper-server builds with /health answer 503 while loading and 200 when ready; older
  // builds without it answer 404 once listening, which (they load before listening) is ready too
  async #waitHealthy(proc) {
    const t0 = Date.now();
    while (this.proc === proc && Date.now() - t0 < START_TIMEOUT_MS) {
      try {
        const r = await fetch(`${this.#base}/health`, { signal: AbortSignal.timeout(2000) });
        if (r.ok || r.status === 404) {
          this.state = 'ready';
          this.log(`voice: ready in ${Date.now() - t0} ms`);
          this.#touch();
          return;
        }
      } catch { /* not listening yet */ }
      await new Promise((r) => setTimeout(r, HEALTH_POLL_MS));
    }
    if (this.proc === proc) { this.log('voice: whisper-server never became healthy'); proc.kill(); }
    throw new VoiceError(this.state === 'error' ? this.reason : 'whisper-server did not start (see data/logs/whisper-server.log)');
  }

  // the unload policy: idleSeconds after the last note, the process goes (vram back to games)
  #touch() {
    clearTimeout(this.idleTimer);
    const secs = Number(this.cfg.idleSeconds);
    if (!(secs > 0)) return; // 0 = keep it loaded
    this.idleTimer = setTimeout(() => {
      if (!this.proc) return;
      if (this.busy) { this.#touch(); return; } // a long take is still being transcribed
      this.log(`voice: idle ${secs} s, stopping whisper-server`);
      this.proc.idleKill = true;
      this.proc.kill();
    }, secs * 1000);
    this.idleTimer.unref?.();
  }

  // wav path (written by the helper) -> cleaned transcript. the file is deleted either way; it
  // holds the user's voice and has no use after this. throws VoiceError for the widget
  async transcribe(wavPath) {
    // only files the helper writes are read (or deleted): hud-voice-<ticks>.wav
    if (!/^hud-voice-\d+\.wav$/.test(path.basename(String(wavPath)))) throw new VoiceError('unexpected recording path');
    try {
      if (this.state === 'error') throw new VoiceError(`voice notes failed: ${this.reason}`);
      await this.#ensure();
      this.busy++;
      let res;
      try {
        const form = new FormData();
        form.append('file', new Blob([await fs.promises.readFile(wavPath)], { type: 'audio/wav' }), 'note.wav');
        form.append('response_format', 'json');
        form.append('temperature', '0.0');
        res = await fetch(`${this.#base}/inference`, { method: 'POST', body: form, signal: AbortSignal.timeout(TRANSCRIBE_TIMEOUT_MS) });
      } catch (e) {
        throw new VoiceError(e.name === 'TimeoutError' ? 'transcription took too long (is a game hogging the gpu?)' : `whisper-server unreachable: ${e.message}`);
      } finally {
        this.busy--;
        this.#touch();
      }
      if (!res.ok) throw new VoiceError(`whisper-server returned ${res.status}: ${(await res.text().catch(() => '')).slice(0, 200)}`);
      const json = await res.json().catch(() => null);
      const text = cleanTranscript(json?.text);
      if (!text) throw new VoiceError('heard nothing — hold the chord while you speak');
      return text;
    } finally {
      fs.promises.unlink(wavPath).catch(() => {});
    }
  }

  stop() {
    this.stopped = true;
    clearTimeout(this.idleTimer);
    this.proc?.kill();
    this.proc = null;
  }
}
