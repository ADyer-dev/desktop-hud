import { execFile } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { promisify } from 'node:util';

const run = promisify(execFile);

// local checkouts of the repos the issues tab files into, and the read-only view of them the
// drafting model gets while it explores a note (enrich.js). everything here is deliberately
// narrow: git-tracked files only (so ignored secrets such as config.json, .env or local.props
// are invisible even when the model asks for them by name), text extensions only, paths
// resolved inside the checkout, output capped per call. no tool here writes or runs anything
// from the repo; the only child process is git.
//
// discovery: cfg.github.repoRoots lists folders to scan (depth 3) for .git directories; each
// checkout's origin remote gives its "owner/repo". a repo without a checkout simply cannot be
// enriched (the issue is drafted from the note alone, as before).

const SCAN_DEPTH = 3;
const REFRESH_MS = 10 * 60_000;
const GIT_TIMEOUT_MS = 8_000;
const MAX_SEARCH_LINES = 40;
const MAX_LINE_CHARS = 200;
const MAX_READ_LINES = 240;   // a whole small source file in one call; models otherwise burn turns paging
const MAX_LIST_ENTRIES = 120;
const MAX_LOG_ENTRIES = 8;
const MAP_CHARS = 24_000;          // about 6k tokens: the repo overview handed to the model up front; paid once per repo thanks to the prompt cache
const MAX_MAP_FILE_BYTES = 200_000; // bigger source files get a tree entry but no symbols
// files the model may read and search. anything else (images, scenes, binaries, lockfiles) is
// listed in the tree only
const TEXT_EXT = new Set(['cs', 'js', 'mjs', 'cjs', 'ts', 'tsx', 'jsx', 'json', 'md', 'txt', 'ps1', 'sh', 'py', 'yml', 'yaml',
  'toml', 'ini', 'cfg', 'props', 'csproj', 'sln', 'xml', 'html', 'css', 'gd', 'tscn', 'tres', 'godot', 'editorconfig', 'gitignore', 'gitattributes', 'example', 'vbs']);
const SKIP_DIRS = new Set(['node_modules', '.git', 'dist', 'build', 'bin', 'obj', '.godot', 'vendor', 'runtime', 'models']);

const extOf = (p) => { const b = path.basename(p); const i = b.lastIndexOf('.'); return i < 0 ? '' : b.slice(i + 1).toLowerCase(); };
const isText = (p) => TEXT_EXT.has(extOf(p)) || /^(README|LICENSE|CLAUDE|Directory\.Build)/i.test(path.basename(p));
const clip = (s, n) => (s.length > n ? s.slice(0, n - 1) + '…' : s);

// "owner/repo" from any github remote form: https, ssh, with or without .git
export function repoFromRemote(url) {
  const m = String(url || '').trim().match(/github\.com[:/]([\w.-]+)\/([\w.-]+?)(?:\.git)?\/?$/i);
  return m ? `${m[1]}/${m[2]}` : null;
}

async function git(dir, args) {
  const { stdout } = await run('git', ['-C', dir, ...args], { timeout: GIT_TIMEOUT_MS, maxBuffer: 8 * 1024 * 1024, windowsHide: true });
  return stdout;
}

export class LocalRepos {
  constructor(roots, log) {
    this.roots = (Array.isArray(roots) ? roots : []).map((r) => path.resolve(String(r))).filter((r) => fs.existsSync(r));
    this.log = log;
    this.paths = new Map(); // "owner/repo" (lowercase) -> checkout dir
    this.scannedAt = 0;
    this.files = new Map(); // dir -> { at, list: string[], set: Set<string> }
  }

  // walk the roots for checkouts. cheap (a few hundred directory reads) so it reruns every
  // REFRESH_MS on demand; a clone made after the companion started is found on the next draft
  async refresh(force) {
    if (!force && Date.now() - this.scannedAt < REFRESH_MS) return;
    const found = new Map();
    const walk = async (dir, depth) => {
      let entries;
      try { entries = fs.readdirSync(dir, { withFileTypes: true }); } catch { return; }
      if (entries.some((e) => e.name === '.git')) {
        try {
          const repo = repoFromRemote(await git(dir, ['remote', 'get-url', 'origin']));
          if (repo && !found.has(repo.toLowerCase())) found.set(repo.toLowerCase(), dir);
        } catch { /* not a usable checkout */ }
        // keep walking: a workspace repo may hold its projects as nested checkouts (sts2mods/)
      }
      if (depth >= SCAN_DEPTH) return;
      for (const e of entries) if (e.isDirectory() && !e.name.startsWith('.') && !SKIP_DIRS.has(e.name)) await walk(path.join(dir, e.name), depth + 1);
    };
    for (const root of this.roots) await walk(root, 0);
    this.paths = found;
    this.scannedAt = Date.now();
  }

  // checkout dir for "owner/repo", or null
  async pathOf(repo) {
    await this.refresh(false);
    return this.paths.get(String(repo || '').toLowerCase()) || null;
  }

  // tracked files (forward slashes, repo-relative), cached briefly per checkout
  async tracked(dir) {
    const c = this.files.get(dir);
    if (c && Date.now() - c.at < 60_000) return c;
    const list = (await git(dir, ['ls-files', '-z'])).split('\0').filter(Boolean).map((p) => p.replace(/\\/g, '/'));
    const entry = { at: Date.now(), list, set: new Set(list) };
    this.files.set(dir, entry);
    return entry;
  }

  // a tracked, text, in-checkout path or an error string the model can act on
  async #resolve(dir, rel) {
    const clean = String(rel || '').replace(/\\/g, '/').replace(/^\.\//, '').replace(/^\/+/, '');
    const abs = path.resolve(dir, clean);
    if (abs !== dir && !abs.startsWith(dir + path.sep)) return { error: 'path is outside the repository' };
    const { set } = await this.tracked(dir);
    if (!set.has(clean)) return { error: `not a tracked file: ${clean} (use list_dir or search to find real paths)` };
    if (!isText(clean)) return { error: `not a text file: ${clean}` };
    return { abs, rel: clean };
  }

  // ---------------------------------------------------------------- tools
  // each returns a string for the model; errors are strings too, so the loop never breaks on
  // a bad argument, the model just reads why and tries again

  async search(dir, { pattern, glob }) {
    const pat = String(pattern || '').trim();
    if (!pat) return 'error: pattern is required';
    if (pat.length > 200) return 'error: pattern too long';
    const args = ['grep', '-n', '-I', '-i', '-E', '--no-color', '-e', pat, '--'];
    const g = String(glob || '').trim();
    if (g) { if (/[\s;|&`$]/.test(g)) return 'error: glob may not contain spaces or shell characters'; args.push(g); }
    let out;
    try { out = await git(dir, args); } catch (e) {
      if (e.code === 1) return `no matches for /${pat}/${g ? ` in ${g}` : ''}`;
      return `error: ${clip(String(e.stderr || e.message).trim(), 200)}`;
    }
    const lines = out.split('\n').filter(Boolean).filter((l) => isText(l.split(':')[0]));
    const shown = lines.slice(0, MAX_SEARCH_LINES).map((l) => clip(l.replace(/\\/g, '/'), MAX_LINE_CHARS));
    return `${lines.length} matching line${lines.length === 1 ? '' : 's'}${lines.length > shown.length ? ` (first ${shown.length}; narrow with glob or a longer pattern)` : ''}:\n${shown.join('\n')}`;
  }

  async readFile(dir, { path: rel, start, end }) {
    const r = await this.#resolve(dir, rel);
    if (r.error) return `error: ${r.error}`;
    let text;
    try { text = fs.readFileSync(r.abs, 'utf8'); } catch (e) { return `error: cannot read ${r.rel}: ${e.code || e.message}`; }
    const lines = text.split(/\r?\n/);
    let s = Math.max(1, Number.parseInt(start, 10) || 1);
    let e = Number.parseInt(end, 10) || (s + MAX_READ_LINES - 1);
    if (e < s) e = s;
    if (e - s + 1 > MAX_READ_LINES) e = s + MAX_READ_LINES - 1;
    e = Math.min(e, lines.length);
    if (s > lines.length) return `error: ${r.rel} has only ${lines.length} lines`;
    const width = String(e).length;
    const body = lines.slice(s - 1, e).map((l, i) => `${String(s + i).padStart(width)}| ${clip(l, MAX_LINE_CHARS)}`).join('\n');
    return `${r.rel} lines ${s}-${e} of ${lines.length}:\n${body}`;
  }

  async listDir(dir, { path: rel }) {
    const clean = String(rel || '').replace(/\\/g, '/').replace(/^\.\/?/, '').replace(/^\/+/, '').replace(/\/+$/, '');
    const { list } = await this.tracked(dir);
    const prefix = clean ? clean + '/' : '';
    const dirs = new Set(); const files = [];
    for (const p of list) {
      if (!p.startsWith(prefix)) continue;
      const rest = p.slice(prefix.length);
      const i = rest.indexOf('/');
      if (i < 0) files.push(rest); else dirs.add(rest.slice(0, i) + '/');
    }
    if (!dirs.size && !files.length) return `error: no tracked files under ${clean || '/'}`;
    const entries = [...[...dirs].sort(), ...files.sort()];
    return `${clean || '/'} (${entries.length} entries):\n${entries.slice(0, MAX_LIST_ENTRIES).join('\n')}${entries.length > MAX_LIST_ENTRIES ? `\n… ${entries.length - MAX_LIST_ENTRIES} more` : ''}`;
  }

  async gitLog(dir, { path: rel }) {
    const args = ['log', `-n${MAX_LOG_ENTRIES}`, '--date=short', '--format=%ad %s'];
    if (rel) {
      const r = await this.#resolve(dir, rel);
      if (r.error) return `error: ${r.error}`;
      args.push('--', r.rel);
    }
    try {
      const out = (await git(dir, args)).trim();
      return out ? `recent commits${rel ? ` touching ${rel}` : ''}:\n${clip(out, 1500)}` : 'no commits';
    } catch (e) { return `error: ${clip(String(e.stderr || e.message).trim(), 200)}`; }
  }

  // ---------------------------------------------------------------- repo map
  // the overview the model gets before its first tool call: the tracked file tree, then the
  // top-level symbols of each source file with the first sentence of its doc comment. these
  // repos are small (20-200 files), so the whole map fits a few thousand tokens; when it does
  // not, symbols are dropped from the largest files first and the tree stays complete. built
  // once per checkout and reused while nothing changed (HEAD and the index mtime)
  async map(dir) {
    const { list } = await this.tracked(dir);
    let head = '';
    try { head = (await git(dir, ['rev-parse', 'HEAD'])).trim(); } catch { /* fresh repo */ }
    let dirty = 0;
    try { dirty = fs.statSync(path.join(dir, '.git', 'index')).mtimeMs; } catch { /* ignore */ }
    const key = `${head}:${dirty}:${list.length}`;
    const cached = this.files.get(dir)?.map;
    if (cached && cached.key === key) return cached.text;

    const tree = list.map((p) => (isText(p) ? p : `${p} (binary)`));
    const symbolBlocks = [];
    for (const p of list) {
      if (!isText(p) || !/\.(cs|js|mjs|cjs|ts|tsx|jsx|py|ps1|sh|md)$/i.test(p)) continue;
      const abs = path.join(dir, p);
      let st; try { st = fs.statSync(abs); } catch { continue; }
      if (st.size > MAX_MAP_FILE_BYTES) continue;
      let text; try { text = fs.readFileSync(abs, 'utf8'); } catch { continue; }
      const syms = symbols(p, text);
      if (syms.length) symbolBlocks.push({ p, size: st.size, text: `${p}\n${syms.map((s) => `  ${s}`).join('\n')}` });
    }
    let readme = '';
    const readmePath = list.find((p) => /^readme\.md$/i.test(p));
    if (readmePath) {
      try {
        const lines = fs.readFileSync(path.join(dir, readmePath), 'utf8').split(/\r?\n/).map((l) => l.trim()).filter((l) => l && !l.startsWith('#') && !l.startsWith('[') && !l.startsWith('!'));
        readme = clip(lines.slice(0, 3).join(' '), 400);
      } catch { /* ignore */ }
    }
    let out = `${readme ? `about: ${readme}\n\n` : ''}files (${list.length}):\n${tree.join('\n')}\n\nsymbols:\n`;
    // largest files lose their symbols first when the budget is tight
    symbolBlocks.sort((a, b) => a.size - b.size);
    let used = out.length;
    const kept = [];
    let dropped = 0;
    for (const b of symbolBlocks) {
      if (used + b.text.length + 1 > MAP_CHARS) { dropped++; continue; }
      kept.push(b); used += b.text.length + 1;
    }
    kept.sort((a, b) => a.p.localeCompare(b.p));
    out += kept.map((b) => b.text).join('\n');
    if (dropped) out += `\n(symbols omitted for ${dropped} large file${dropped === 1 ? '' : 's'}; read_file shows them)`;
    const entry = this.files.get(dir);
    if (entry) entry.map = { key, text: out };
    return out;
  }
}

// ---------------------------------------------------------------- symbol extraction
// regex-level, per language: enough for a table of contents (types, functions, methods with
// their signature line) plus the doc comment's first sentence. not a parser: a missed or
// spurious symbol costs the model one read_file, nothing more
const CS_KEYWORDS = new Set(['if', 'for', 'foreach', 'while', 'switch', 'catch', 'using', 'return', 'new', 'lock', 'else', 'do', 'throw', 'typeof', 'nameof', 'sizeof', 'default', 'is', 'as', 'await', 'get', 'set', 'add', 'remove', 'when']);
const firstSentence = (s) => {
  const t = s.replace(/<[^>]+>/g, '').replace(/\s+/g, ' ').trim();
  const m = t.match(/^(.{20,}?[.!?])(\s|$)/);
  return clip(m ? m[1] : t, 160);
};

export function symbols(file, text) {
  const ext = extOf(file);
  const lines = text.split(/\r?\n/);
  const out = [];
  const sig = (l) => clip(l.trim().replace(/\s+/g, ' ').replace(/\s*\{$/, ''), 130);
  if (ext === 'cs') {
    let doc = [];
    for (let i = 0; i < lines.length; i++) {
      const l = lines[i];
      const t = l.trim();
      if (t.startsWith('///')) { doc.push(t.slice(3)); continue; }
      if (t.startsWith('[') || t === '' || t.startsWith('//')) continue; // attributes and blanks sit between the doc and its member
      const indent = l.length - l.trimStart().length;
      let m;
      if ((m = t.match(/^(?:(?:public|internal|private|protected|static|abstract|sealed|partial|readonly|unsafe|new)\s+)*(class|struct|enum|interface|record(?:\s+struct)?)\s+(\w+)/))) {
        out.push(`${m[1]} ${m[2]}${sigTail(t)}${doc.length ? ` — ${firstSentence(doc.join(' '))}` : ''}`);
      } else if (indent <= 8 && !/^new\s/.test(t) && (m = t.match(/^(?:(?:public|internal|private|protected|static|override|virtual|async|extern|unsafe|sealed|partial)\s+)+(?:[\w<>\[\],.?]+\s+)?(\w+)\s*\(([^)]*)\)/)) && !CS_KEYWORDS.has(m[1])) {
        // members: name and parameters only, private ones skipped; the type's summary line above
        // already says what the file is for, and a full signature list blew the map budget
        if (!/^private\s/.test(t)) out.push(`  ${m[1]}(${clip(m[2].replace(/\s+/g, ' ').trim(), 70)})`);
      }
      doc = [];
    }
  } else if (['js', 'mjs', 'cjs', 'ts', 'tsx', 'jsx'].includes(ext)) {
    const head = lines.slice(0, 12).filter((l) => /^\s*(\/\/|\*|\/\*)/.test(l)).map((l) => l.replace(/^\s*(\/\/|\/\*+|\*+\/?)\s?/, '').trim()).filter(Boolean);
    if (head.length) out.push(`// ${firstSentence(head.join(' '))}`);
    for (const l of lines) {
      let m;
      if ((m = l.match(/^(?:export\s+)?(?:default\s+)?(?:async\s+)?function\s*\*?\s*(\w+)\s*\(([^)]*)\)/))) out.push(`function ${m[1]}(${clip(m[2].trim(), 60)})`);
      else if ((m = l.match(/^(?:export\s+)?(?:default\s+)?class\s+(\w+)(?:\s+extends\s+([\w.]+))?/))) out.push(`class ${m[1]}${m[2] ? ` extends ${m[2]}` : ''}`);
      else if ((m = l.match(/^(?:export\s+)?(?:const|let|var)\s+(\w+)\s*=\s*(?:async\s*)?(?:\(([^)]*)\)|(\w+))\s*=>/))) out.push(`const ${m[1]} = (${clip((m[2] ?? m[3] ?? '').trim(), 60)}) =>`);
      else if ((m = l.match(/^(?:export\s+)?(?:const|let|var)\s+(\w+)\s*=\s*(?:new\s+\w+|\{|\[|require\(|await\s|\w)/))) { if (/^export/.test(l)) out.push(`const ${m[1]}`); }
      else if ((m = l.match(/^  (?:static\s+|async\s+|get\s+|set\s+)*(#?\w+)\s*\(([^)]*)\)\s*\{$/)) && !['if', 'for', 'while', 'switch', 'catch'].includes(m[1])) out.push(`  ${m[1]}(${clip(m[2].trim(), 60)})`);
    }
  } else if (ext === 'py') {
    for (const l of lines) { const m = l.match(/^(?:async\s+)?(def|class)\s+(\w+)\s*(\([^)]*\))?/); if (m) out.push(`${m[1]} ${m[2]}${clip(m[3] || '', 60)}`); }
  } else if (ext === 'ps1' || ext === 'sh') {
    for (const l of lines) { const m = l.match(/^\s*function\s+([\w-]+)|^([\w-]+)\s*\(\)\s*\{/); if (m) out.push(`function ${m[1] || m[2]}`); }
    const synopsis = text.match(/\.SYNOPSIS\s*\n\s*(.+)/); if (synopsis) out.unshift(`# ${clip(synopsis[1].trim(), 160)}`);
  } else if (ext === 'md') {
    for (const l of lines) { const m = l.match(/^(#{1,2})\s+(.+)/); if (m) out.push(`${m[1]} ${clip(m[2].trim(), 100)}`); if (out.length >= 12) break; }
  }
  return out;
}
// generic/base part of a c# type declaration, kept short
function sigTail(t) { const m = t.match(/^\S.*?\b(?:class|struct|enum|interface|record)\s+\w+(\s*(?::|<)[^{]*)?/); return m && m[1] ? clip(m[1].replace(/\s+/g, ' ').trimEnd(), 80) : ''; }
