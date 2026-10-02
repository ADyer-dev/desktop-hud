import fs from 'node:fs';
import path from 'node:path';
import { DATA_DIR } from './config.js';

// One folder for every HUD log (issue #25): companion.log, hudhost.log, hudhelper.log,
// llama-server.log (llama-enrich.log when the explorer has its own server), whisper-server.log and
// companion-stderr.log (written by start-companion.vbs, see scripts/hud-control.ps1). Each file
// rotates at MAX_BYTES: <name>.log -> <name>.log.1 ... -> <name>.log.5, the oldest is deleted.
// Writes are synchronous appends (open, write, close), so a reader or a rename never meets a
// handle this process keeps open.
//   tests: node --test companion/src/logs.test.mjs

export const LOG_DIR = path.join(DATA_DIR, 'logs');
export const MAX_BYTES = 2 * 1024 * 1024;
export const KEEP = 5;

/**
 * Lists the file operations that rotate one log: drop the oldest kept file, shift each older
 * file up by one, move the live file to .1.
 *
 * @param {string} file - path of the live log file
 * @param {number} keep - how many rotated files to keep (0 deletes the live file instead)
 * @returns {Array<{remove: string} | {from: string, to: string}>} the steps, in the order to run them
 * @example
 * rotationSteps('logs/a.log', 2); // [{remove:'logs/a.log.2'}, {from:'logs/a.log.1', to:'logs/a.log.2'}, {from:'logs/a.log', to:'logs/a.log.1'}]
 */
export function rotationSteps(file, keep) {
  if (keep <= 0) return [{ remove: file }];
  const steps = [{ remove: `${file}.${keep}` }];
  for (let n = keep - 1; n >= 1; n--) steps.push({ from: `${file}.${n}`, to: `${file}.${n + 1}` });
  steps.push({ from: file, to: `${file}.1` });
  return steps;
}

/**
 * Tells whether a log must rotate before the next write.
 *
 * @param {number} size - bytes the live file holds now
 * @param {number} adding - bytes about to be appended
 * @param {number} maxBytes - the size cap
 * @returns {boolean} true when a non-empty file would grow past the cap
 * @remarks An empty file always takes the write, so one line longer than the cap cannot loop.
 * @example
 * shouldRotate(90, 11, 100); // true
 */
export function shouldRotate(size, adding, maxBytes) {
  return size > 0 && size + adding > maxBytes;
}

/**
 * Stamps one log message with an ISO time.
 *
 * @param {string} msg - the message, without a trailing newline
 * @param {Date} [date] - the time to stamp; now when omitted
 * @returns {string} "[<iso time>] <msg>\n"
 * @example
 * formatLine('ready'); // "[2026-10-01T12:00:00.000Z] ready\n"
 */
export function formatLine(msg, date = new Date()) {
  return `[${date.toISOString()}] ${msg}\n`;
}

/** One rotating log file in the logs folder. */
export class LogFile {
  /**
   * Opens nothing yet: the folder is created and the size read on the first write.
   *
   * @param {string} name - file name without ".log" (companion, hudhost, llama-server, ...)
   * @param {{dir?: string, maxBytes?: number, keep?: number}} [opts] - folder, size cap and rotated files to keep
   * @returns {LogFile} the log file
   * @example
   * const f = new LogFile('hudhost'); f.write('started\n');
   */
  constructor(name, opts = {}) {
    this.dir = opts.dir || LOG_DIR;
    this.path = path.join(this.dir, `${name}.log`);
    this.maxBytes = opts.maxBytes || MAX_BYTES;
    this.keep = opts.keep ?? KEEP;
    this.size = -1; // unknown until the first write
  }

  /**
   * Appends text, rotating first when the cap would be passed. Never throws: a log that cannot
   * be written must not take the companion down.
   *
   * @param {string} text - the text to append, newline included
   * @returns {void}
   */
  write(text) {
    try {
      if (this.size < 0) {
        fs.mkdirSync(this.dir, { recursive: true });
        this.size = fs.existsSync(this.path) ? fs.statSync(this.path).size : 0;
      }
      const bytes = Buffer.byteLength(text);
      if (shouldRotate(this.size, bytes, this.maxBytes)) this.#rotate();
      fs.appendFileSync(this.path, text);
      this.size += bytes;
    } catch { /* logging is best effort */ }
  }

  /**
   * Runs the rotation steps; a step whose file is missing (or locked by a reader) is skipped.
   *
   * @returns {void}
   */
  #rotate() {
    for (const s of rotationSteps(this.path, this.keep)) {
      try {
        if ('remove' in s) fs.rmSync(s.remove, { force: true });
        else if (fs.existsSync(s.from)) fs.renameSync(s.from, s.to);
      } catch { /* skipped: the next rotation tries again */ }
    }
    this.size = fs.existsSync(this.path) ? fs.statSync(this.path).size : 0;
  }
}

/**
 * Creates a logger that writes stamped lines to logs/<name>.log.
 *
 * @param {string} name - file name without ".log"
 * @param {{dir?: string, maxBytes?: number, keep?: number, echo?: {write: (s: string) => unknown}}} [opts] - LogFile options, plus a stream that gets a copy of each line
 * @returns {(msg: string) => void} the logger
 * @example
 * const log = createLogger('companion', { echo: process.stdout });
 * log('desktop-hud companion on http://127.0.0.1:17865');
 */
export function createLogger(name, opts = {}) {
  const file = new LogFile(name, opts);
  return (msg) => {
    const line = formatLine(msg);
    if (opts.echo) { try { opts.echo.write(line); } catch { /* no console */ } }
    file.write(line);
  };
}

/**
 * Calls onLine for every complete, trimmed, non-empty line of a child's output stream.
 *
 * @param {import('node:stream').Readable | import('node:events').EventEmitter & {setEncoding: (e: string) => unknown}} stream - a child's stdout or stderr
 * @param {(line: string) => void} onLine - receives each line
 * @returns {void}
 * @example
 * readLines(proc.stderr, (line) => out(`host stderr: ${line}`));
 */
export function readLines(stream, onLine) {
  let buf = '';
  stream.setEncoding('utf8');
  stream.on('data', (chunk) => {
    buf += chunk;
    let nl;
    while ((nl = buf.indexOf('\n')) >= 0) {
      const line = buf.slice(0, nl).trim();
      buf = buf.slice(nl + 1);
      if (line) onLine(line);
    }
  });
}

/**
 * Reads a child's log stream (llama-server and whisper-server write theirs to stderr): forwards
 * each line to out and keeps the last few lines for the crash message.
 *
 * @param {import('node:stream').Readable | import('node:events').EventEmitter & {setEncoding: (e: string) => unknown}} stream - the child's stderr
 * @param {((line: string) => void) | null} out - receives every line (a createLogger logger), or null to keep the tail only
 * @param {number} [keep] - how many lines the tail holds
 * @returns {() => string[]} returns the current tail, oldest first
 * @example
 * const tail = tailLines(proc.stderr, createLogger('llama-server'));
 * proc.on('exit', () => log(`exited: ${tail().pop() || ''}`));
 */
export function tailLines(stream, out, keep = 5) {
  let tail = [];
  readLines(stream, (line) => {
    tail = [...tail, line].slice(-keep);
    if (out) out(line);
  });
  return () => tail;
}
