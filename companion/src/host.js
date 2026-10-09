import { spawn } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { ROOT } from './config.js';
import { RestartPolicy } from './restart-policy.js';
import { readLines } from './logs.js';

// Supervises HudHost.exe, the desktop layer host (issue #1): spawns it, sends the config as one
// JSON line on stdin, logs its JSON status lines (stdout) and its stderr, and respawns it with the
// back-off in restart-policy.js whenever it exits. HudHost exits by itself when this process
// exits (it watches our pid) or when its stdin closes. helper.js keeps its own restart rule, so
// the Wallpaper Engine path is unchanged.
//   tests: node --test companion/src/host.test.mjs

const EXE = path.join(ROOT, 'helper', 'HudHost.exe');
const KILL_AFTER_MS = 1000; // stop(): stdin EOF first; a kill only when the host is still alive after this

/**
 * Builds the one config line HudHost.exe reads from stdin.
 *
 * @param {{port: number, token: string, monitor: string, pid: number}} cfg - what the host needs
 * @returns {string} compact JSON plus a newline
 * @example
 * proc.stdin.write(configLine({ port: 17865, token, monitor: 'secondary', pid: process.pid }));
 */
export function configLine(cfg) {
  return JSON.stringify({ port: cfg.port, token: cfg.token, monitor: cfg.monitor, pid: cfg.pid }) + '\n';
}

/**
 * Turns one HudHost stdout line into a companion log line.
 *
 * @param {string} line - a trimmed, non-empty stdout line
 * @returns {{text: string, fatal: string|null}} the log text, and the message when the line is a fatal status
 * @example
 * describeStatus('{"t":"fatal","message":"boom"}'); // { text: 'host fatal: boom', fatal: 'boom' }
 */
export function describeStatus(line) {
  let msg = null;
  try { msg = JSON.parse(line); } catch { /* not json: logged as it is */ }
  if (msg && msg.t === 'fatal') return { text: `host fatal: ${msg.message}`, fatal: String(msg.message) };
  return { text: `host: ${line}`, fatal: null };
}

/** Supervisor for HudHost.exe; one instance per companion. */
export class Host {
  /**
   * Creates an idle supervisor; start() spawns the host.
   *
   * @param {(msg: string) => void} log - companion logger: lifecycle lines and fatal status lines
   * @param {object} [deps] - output sink and test seams
   * @param {(msg: string) => void} [deps.out] - receives the host's own stdout and stderr lines (logs/hudhost.log); log when omitted
   * @param {string} [deps.exe] - path of HudHost.exe
   * @param {typeof spawn} [deps.spawn] - child_process.spawn
   * @param {(p: string) => boolean} [deps.exists] - fs.existsSync
   * @param {() => number} [deps.now] - Date.now
   * @param {(fn: () => void, ms: number) => unknown} [deps.schedule] - setTimeout
   * @param {(t: unknown) => void} [deps.cancel] - clearTimeout
   * @param {RestartPolicy} [deps.policy] - the respawn back-off
   * @returns {Host} the supervisor
   * @example
   * const host = new Host(log);
   */
  constructor(log, deps = {}) {
    this.log = log;
    this.out = deps.out || null;
    this.exe = deps.exe || EXE;
    this.spawnFn = deps.spawn || spawn;
    this.exists = deps.exists || fs.existsSync;
    this.now = deps.now || Date.now;
    this.schedule = deps.schedule || setTimeout;
    this.cancel = deps.cancel || clearTimeout;
    this.policy = deps.policy || new RestartPolicy();
    this.proc = null;
    this.config = null;
    this.stopped = true;
    this.respawnTimer = null;
  }

  /**
   * Starts supervising: spawns HudHost.exe and keeps it running until stop().
   *
   * @remarks A missing HudHost.exe is logged once and nothing is spawned or retried; install.ps1
   * builds it only when the desktop host is wanted (-DesktopHost or desktopHost.enabled).
   * @param {{port: number, token: string, monitor: string, pid: number}} config - sent to the host on stdin
   * @returns {void}
   * @example
   * host.start({ port: cfg.port, token: cfg.token, monitor: cfg.desktopHost.monitor, pid: process.pid });
   */
  start(config) {
    this.config = config;
    this.stopped = false;
    this.#spawn();
  }

  /**
   * Spawns one host process and wires its output, its exit and the respawn.
   *
   * @returns {void}
   * @remarks Checks for the exe on every spawn: a missing exe logs once and ends the respawns
   * instead of retrying a spawn that cannot succeed.
   */
  #spawn() {
    this.respawnTimer = null;
    if (this.stopped) return;
    if (!this.exists(this.exe)) {
      this.log(`host missing (${this.exe}) - desktop mode is off. Run install.ps1 -DesktopHost to build it.`);
      return;
    }
    const startedAt = this.now();
    // windowsHide stays false: for a gui exe it puts SW_HIDE into STARTUPINFO, and windows
    // applies that to the first window the process shows, which is the HUD itself
    const proc = this.spawnFn(this.exe, [], { stdio: ['pipe', 'pipe', 'pipe'], windowsHide: false });
    this.proc = proc;
    let lastFatal = null;
    let gone = false;
    /**
     * Handles the end of this process once, whether it came as 'exit' or 'error'.
     *
     * @param {string} reason - exit code and signal, or the spawn error
     * @returns {void}
     */
    const onGone = (reason) => {
      if (gone) return;
      gone = true;
      if (this.proc === proc) this.proc = null;
      if (this.stopped) return;
      const delay = this.policy.nextDelay(startedAt, this.now());
      this.log(`host exited (${reason}${lastFatal ? `; last: ${lastFatal}` : ''}); restarting in ${delay / 1000} s`);
      this.respawnTimer = this.schedule(() => this.#spawn(), delay);
    };
    const out = this.out || this.log;
    readLines(proc.stdout, (line) => {
      const s = describeStatus(line);
      out(s.text);
      if (s.fatal) {
        lastFatal = s.fatal;
        if (this.out) this.log(s.text);
      }
    });
    readLines(proc.stderr, (line) => out(`host stderr: ${line}`));
    proc.on('exit', (code, signal) => onGone(`code ${code}${signal ? `, signal ${signal}` : ''}`));
    proc.on('error', (e) => onGone(`spawn error: ${e.message}`));
    proc.stdin.on('error', () => {});
    proc.stdin.write(configLine(this.config));
  }

  /**
   * Stops supervising: no respawn, stdin EOF (the host exits by itself), a kill after 1 s if it did not.
   *
   * @returns {void}
   * @example
   * host.stop();
   */
  stop() {
    this.stopped = true;
    if (this.respawnTimer) { this.cancel(this.respawnTimer); this.respawnTimer = null; }
    const proc = this.proc;
    if (!proc) return;
    proc.stdin.end();
    this.schedule(() => { if (proc.exitCode === null && proc.signalCode === null) proc.kill(); }, KILL_AFTER_MS);
  }
}
