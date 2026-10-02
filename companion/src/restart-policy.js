// back-off for respawning HudHost.exe (src/host.js): 2, 4, 8, 16, 32, then 60 s between tries,
// forever. a host that ran for 10 minutes counts as healthy, and its next exit starts over at
// 2 s. pure: the caller passes the start and exit times, nothing here reads a clock.
//   tests: node --test companion/src/restart-policy.test.mjs

export const DELAYS_MS = [2000, 4000, 8000, 16000, 32000, 60000];
export const RESET_AFTER_MS = 10 * 60 * 1000;

/** Respawn back-off state for one supervised process. */
export class RestartPolicy {
  /**
   * Creates a policy with no exits counted.
   *
   * @returns {RestartPolicy} a fresh policy
   * @example
   * const policy = new RestartPolicy();
   */
  constructor() {
    this.failures = 0;
  }

  /**
   * Counts one exit and returns how long to wait before the next spawn.
   *
   * @param {number} startedAt - ms timestamp of the spawn that just ended
   * @param {number} exitedAt - ms timestamp of its exit
   * @returns {number} delay in ms: 2000, 4000, 8000, 16000, 32000, then 60000 for every later exit
   * @remarks An uptime of RESET_AFTER_MS or more resets the count first, so a crash after a long
   * healthy run waits 2 s again.
   * @example
   * setTimeout(respawn, policy.nextDelay(startedAt, Date.now()));
   */
  nextDelay(startedAt, exitedAt) {
    if (exitedAt - startedAt >= RESET_AFTER_MS) this.failures = 0;
    const delay = DELAYS_MS[Math.min(this.failures, DELAYS_MS.length - 1)];
    this.failures += 1;
    return delay;
  }

  /**
   * Forgets every counted exit, so the next delay is 2 s again.
   *
   * @returns {void}
   * @remarks For callers that learn health from something other than uptime, e.g. pulse.js
   * resets on the first valid snapshot of a new stream.
   * @example
   * policy.reset();
   */
  reset() {
    this.failures = 0;
  }
}
