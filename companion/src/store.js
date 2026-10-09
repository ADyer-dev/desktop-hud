import fs from 'node:fs';
import path from 'node:path';
import { DATA_DIR } from './config.js';

const FILE = path.join(DATA_DIR, 'store.json');
// github: the issues tab's last repo/type, unsent draft and recently filed list (the last few
// still open on github; issues.js drops closed ones and shows the newest three)
// ui: view state a wallpaper reload would otherwise reset (active tabs, terminal layout)
// settings: the hud's own settings panel, property key -> value, overriding wallpaper engine's panel
// wallpaper: the wallpaper widget's favourites and hidden pictures (file name -> true) and its paused flag
const EMPTY = { todos: [], notes: [], notifClearedAt: 0, layout: {}, github: {}, ui: {}, settings: {}, wallpaper: {} };

// Todos, sticky notes and small UI state. Kept here rather than in the
// wallpaper's localStorage so it survives WE cache resets and is a plain,
// editable, back-up-able JSON file.
export class Store {
  constructor() {
    this.data = { ...EMPTY };
    try { Object.assign(this.data, JSON.parse(fs.readFileSync(FILE, 'utf8').replace(/^﻿/, ''))); } catch { /* first run */ }
    this.saveTimer = null;
  }

  set(key, value) {
    if (!(key in EMPTY)) return false;
    this.data[key] = value;
    clearTimeout(this.saveTimer);
    this.saveTimer = setTimeout(() => this.flush(), 300);
    return true;
  }

  flush() {
    clearTimeout(this.saveTimer);
    fs.writeFileSync(FILE + '.tmp', JSON.stringify(this.data, null, 2));
    fs.renameSync(FILE + '.tmp', FILE);
  }
}
