// input cleanup and filing limits shared by every issues-tab backend (github.js, local-issues.js).
// the widget's pickers are not a control: each backend re-checks the repo and labels itself, and
// this module cleans the text and enforces one-at-a-time filing and a per-minute cap.

export const MAX_BODY = 60_000;     // github caps bodies at 65536 chars; leave room for the footer
export const MAX_LABELS = 20;       // per issue
const MAX_TITLE = 250;              // github caps titles at 256 chars
const MAX_LABEL_CHARS = 50;
const MAX_PER_MINUTE = 10;          // a stuck key or a rogue client cannot flood a repo
// provenance footer, like the discord integration, so triage can tell where an issue came from
const FOOTER = '---\n<sub>filed from desktop hud</sub>';

// a bad request from the widget: shown to the user as is. status 0 = no remote was involved
export class IssueInputError extends Error {
  /**
   * Creates an input error whose message is safe to show in the widget.
   *
   * @param {string} message - what is wrong and what to do about it
   */
  constructor(message) {
    super(message);
    this.name = 'IssueInputError';
    this.status = 0;
  }
}

/**
 * Strips control characters (keeps tab and newline), normalizes line endings, and trims.
 *
 * @param {unknown} text - any value; null and undefined become ''
 * @returns {string} the cleaned text
 * @example
 * cleanText(' a\r\nb '); // 'a\nb'
 */
export const cleanText = (text) => String(text ?? '')
  .replace(/\r\n?/g, '\n')
  // eslint-disable-next-line no-control-regex
  .replace(/[\x00-\x08\x0b\x0c\x0e-\x1f\x7f]/g, '')
  .trim();

/**
 * Cuts text to a maximum length, ending it with an ellipsis when cut.
 *
 * @param {string} text - the text
 * @param {number} max - maximum length, ellipsis included
 * @returns {string} the text, at most max chars
 * @example
 * truncate('abcdef', 4); // 'abc…'
 */
export const truncate = (text, max) => (text.length <= max ? text : `${text.slice(0, max - 1)}…`);

/**
 * Validates and cleans an issue from the widget: the label list's shape, a single-line title,
 * and a capped body with the provenance footer. Whether the labels exist is the backend's check.
 *
 * @param {{labels?: unknown, title?: unknown, body?: unknown}} input - the widget's request
 * @param {{maxBody?: number}} [opts] - maxBody caps the body before the footer (default MAX_BODY)
 * @returns {{labels: string[], title: string, body: string}} unique labels, clean title, body with footer
 * @throws {IssueInputError} when the labels are malformed or the title is empty
 * @example
 * prepareIssue({ labels: ['bug'], title: 'fan loud', body: '' }).body; // '---\n<sub>filed from desktop hud</sub>'
 */
export function prepareIssue({ labels, title, body }, { maxBody = MAX_BODY } = {}) {
  const chosen = [...new Set(Array.isArray(labels) ? labels : [])];
  if (chosen.length > MAX_LABELS || chosen.some((l) => typeof l !== 'string' || !l || l.length > MAX_LABEL_CHARS)) throw new IssueInputError('bad labels');
  const cleanTitle = truncate(cleanText(title).replace(/\s+/g, ' '), MAX_TITLE);
  if (!cleanTitle) throw new IssueInputError('title is required');
  const text = truncate(cleanText(body), maxBody);
  return { labels: chosen, title: cleanTitle, body: `${text}${text ? '\n\n' : ''}${FOOTER}` };
}

// one filing at a time (a double enter must not file the same issue twice) and at most
// MAX_PER_MINUTE successful filings in any 60 s window
export class FilingGuard {
  /**
   * Creates an idle guard with no recent filings.
   */
  constructor() {
    this.recent = []; // timestamps of recent successful filings
    this.inflight = false;
  }

  /**
   * Runs one filing under the guard. Only a filing that resolves counts toward the rate limit.
   *
   * @template T
   * @param {() => Promise<T>} file - the filing itself
   * @returns {Promise<T>} what file resolves
   * @throws {IssueInputError} when another filing is running or the minute's cap is reached;
   *   otherwise rethrows what file throws
   * @example
   * const issue = await guard.run(() => api.post(...));
   */
  async run(file) {
    if (this.inflight) throw new IssueInputError('another issue is still being filed');
    const now = Date.now();
    this.recent = this.recent.filter((t) => now - t < 60_000);
    if (this.recent.length >= MAX_PER_MINUTE) throw new IssueInputError('rate limit: too many issues this minute');
    this.inflight = true;
    try {
      const out = await file();
      this.recent.push(now);
      return out;
    } finally {
      this.inflight = false;
    }
  }
}
