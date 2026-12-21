// Lists the packages whose installed version differs from package-lock.json. install.ps1 runs it
// to decide whether an existing install needs `npm install` (after a dependency update, say).
// Reads the installed package.json files, so packages changed by hand are noticed too.
//   node tools/outdated-packages.mjs [folder]    exit 0 = current, 3 = outdated (one per line)
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

/**
 * Compares node_modules with package-lock.json.
 *
 * @param {string} dir - the folder holding package-lock.json and node_modules
 * @returns {string[]} one "name installed -> locked" line per difference; empty when current
 * @throws {Error} when package-lock.json is missing or is not valid JSON
 * @remarks A missing optional package is not a difference: npm skips other platforms' builds.
 * @example
 * outdatedPackages('C:/hud/companion'); // ['ws 8.21.3 -> 8.23.0']
 */
export function outdatedPackages(dir) {
  const { packages } = JSON.parse(fs.readFileSync(path.join(dir, 'package-lock.json'), 'utf8'));
  const out = [];
  for (const [where, locked] of Object.entries(packages)) {
    if (!where) continue; // the root project itself
    let installed = 'missing';
    try { installed = JSON.parse(fs.readFileSync(path.join(dir, where, 'package.json'), 'utf8')).version; } catch { /* missing or unreadable: reinstall */ }
    if (installed === locked.version || (installed === 'missing' && locked.optional)) continue;
    out.push(`${where.replace(/^node_modules\//, '')} ${installed} -> ${locked.version}`);
  }
  return out;
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const outdated = outdatedPackages(process.argv[2] || path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..'));
  for (const line of outdated) console.log(line);
  process.exitCode = outdated.length ? 3 : 0;
}
