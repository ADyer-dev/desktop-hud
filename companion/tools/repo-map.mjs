// Prints what the drafting model sees of a repo checkout (src/repos.js): the discovered path,
// the repo map with its size, and one sample of each read-only tool. For eyeballing the map
// budget and the symbol extraction on a real repo.
//
//   node tools/repo-map.mjs <owner/repo> [--roots <dir;dir>] [--search <pattern>] [--read <path>]
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { LocalRepos } from '../src/repos.js';
import { DEFAULTS, loadConfig } from '../src/config.js';

const args = process.argv.slice(2);
const repo = args[0];
if (!repo) { console.error('usage: node tools/repo-map.mjs <owner/repo> [--roots a;b] [--search pat] [--read path]'); process.exit(2); }
const opt = (k, d) => { const i = args.indexOf(k); return i >= 0 ? args[i + 1] : d; };
const cfg = loadConfig();
const roots = opt('--roots', '') ? opt('--roots').split(';') : (cfg.github.repoRoots?.length ? cfg.github.repoRoots : DEFAULTS.github.repoRoots);
const repos = new LocalRepos(roots, console.log);
await repos.refresh(true);
console.log('checkouts found:', [...repos.paths.keys()].join(', ') || '(none)');
const dir = await repos.pathOf(repo);
if (!dir) { console.error(`no checkout for ${repo} under ${roots.join(';')}`); process.exit(1); }
console.log('dir:', dir);
const map = await repos.map(dir);
console.log(`\n--- map (${map.length} chars, ~${Math.round(map.length / 4)} tokens) ---\n${map}`);
console.log('\n--- search ---\n' + await repos.search(dir, { pattern: opt('--search', 'TODO|FIXME') }));
console.log('\n--- list_dir ---\n' + await repos.listDir(dir, { path: 'src' }));
console.log('\n--- git_log ---\n' + await repos.gitLog(dir, {}));
if (opt('--read')) console.log('\n--- read_file ---\n' + await repos.readFile(dir, { path: opt('--read'), start: 1, end: 40 }));
console.log('\n--- jail ---\n' + await repos.readFile(dir, { path: '../../desktop-hud/companion/config.json' }) + '\n' + await repos.readFile(dir, { path: 'local.props' }));
