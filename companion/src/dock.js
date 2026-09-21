import os from 'node:os';

// Decides what to do when a window is dropped (end of a user drag) at screen point (x, y).
// Windows opened by attach.js carry "[hud:<id>]" in their title and dock back as tabs;
// other shell windows can't have their running shell moved, so they get a new tab
// of the same kind in the same folder instead.

export const SHELL_WINDOW_CLASSES = new Set(['mintty', 'ConsoleWindowClass', 'CASCADIA_HOSTING_WINDOW_CLASS']);

export const isShellWindow = (w) => /\[hud:\d+\]/.test(w.title) || SHELL_WINDOW_CLASSES.has(w.cls);

export function cwdFromTitle(title) {
  const mingw = /MINGW\d*:(\/([a-z])(\/[^\]]*?)?|~)(\s*\[hud:\d+\])?\s*$/i.exec(title);
  if (mingw) {
    if (mingw[1] === '~') return os.homedir();
    return `${mingw[2].toUpperCase()}:${(mingw[3] || '\\').replace(/\//g, '\\')}`;
  }
  const win = /([A-Z]:\\[^<>:"|?*\]]*)/i.exec(title);
  return win ? win[1].trim() : undefined;
}

export function profileFor(w) {
  if (/powershell|pwsh/i.test(w.title)) return 'powershell';
  if (w.cls === 'mintty' || /MINGW|MSYS|bash/i.test(w.title)) return 'bash';
  return null;
}

/** @returns {{action:'none'}|{action:'dock', id:string}|{action:'adopt', profile:string, cwd?:string}} */
export function decideDrop(w, rect, hasSession) {
  if (!rect || w.x < rect.x || w.y < rect.y || w.x > rect.x + rect.w || w.y > rect.y + rect.h) return { action: 'none' };
  const hud = /\[hud:(\d+)\]/.exec(w.title);
  if (hud && hasSession(hud[1])) return { action: 'dock', id: hud[1] };
  if (!SHELL_WINDOW_CLASSES.has(w.cls)) return { action: 'none' };
  const profile = profileFor(w);
  return profile ? { action: 'adopt', profile, cwd: cwdFromTitle(w.title) } : { action: 'none' };
}
