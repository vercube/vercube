#!/usr/bin/env node
// The list of subpath exports the `vercube` umbrella package mirrors (#1488),
// derived from the `exports` fields of the workspace packages. Mapping rule:
// `@vercube/<name>` -> `vercube/<name>`, and a subpath keeps its tail
// (`@vercube/queue/testing` -> `vercube/queue/testing`).
//
// `export *` does not carry a default export, so an entry that has one is
// marked: its mirror needs `export { default } from` as well.
//
// An export that is also the package's binary (`@vercube/cli`) is not mirrored:
// importing it runs the command line and exports nothing. Its command is
// forwarded instead (FORWARDED below): `vercube` declares the same command.
//
// The root entry (`vercube`) is the merge of ROOT below and is not in the list
// as a mirror; the packages merged into it also keep their own subpath.
// Nothing is written here: generate.mjs turns the list into files.
//
//   node scripts/umbrella/exports.mjs
//   node scripts/umbrella/exports.mjs --json

import { existsSync, readdirSync, readFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

export const REPO = resolve(import.meta.dirname, '../..');

// the umbrella package itself: never mirrored into itself
export const UMBRELLA = 'vercube';

// merged into the root entry
export const ROOT = ['@vercube/core', '@vercube/di', '@vercube/logger'];

// Names that more than one package of ROOT exports as different bindings.
// `export *` silently leaves such a name out, so the root entry names the
// package that wins. collisions.mjs fails on a collision that is not listed.
export const ROOT_EXPLICIT = {
  // di's (the framework's own, also re-exported by core) against evlog's
  // (re-exported by logger, still reachable as `vercube/logger`)
  defineErrorCatalog: '@vercube/di',
};

// Not mirrored. A key is a package (all of its exports) or one export.
export const EXCLUDED = {
  'create-vercube': 'own binary, not a module',
  '@vercube/scan': 'internal build helper',
  '@vercube/devkit': 'build tooling for plugin authors, stays under its scoped name',
  '@vercube/cli/toolkit': 'build tooling for plugin authors, stays under its scoped name',
  '@vercube/cli/recipe': 'build tooling for plugin authors, stays under its scoped name',
};

// Dependencies of the umbrella that have no mirrored export, with the reason.
export const WITHOUT_ENTRY = {
  // its root export is its binary and its other exports are excluded above
  '@vercube/cli': 'provides the `vercube` command',
};

// Packages whose commands the umbrella forwards. For every command such a
// package declares in `bin`, `vercube` declares the same name, as a file of a
// few lines, `packages/vercube/bin/<command>.mjs`, that imports the package
// (which runs its command line) and says what to install when it is missing.
// The files are written by hand, since what they print is prose, and checked
// by generate.mjs: a command without its file, or a file that is not one of
// these commands, fails the build.
export const FORWARDED = ['@vercube/cli'];

/**
 * The commands `vercube` forwards: one per `bin` entry of every forwarded
 * package the workspace has.
 *
 * @param repo the workspace root (another one than this repository only in the tests)
 */
export function collectCommands(repo = REPO) {
  const commands = [];

  for (const dir of readdirSync(join(repo, 'packages')).toSorted()) {
    const manifest = join(repo, 'packages', dir, 'package.json');
    const pkg = existsSync(manifest) ? JSON.parse(readFileSync(manifest, 'utf8')) : null;

    if (!pkg || !FORWARDED.includes(pkg.name)) {
      continue;
    }

    // `"bin": "./file"` is one command, named after the package without its scope
    const bins = typeof pkg.bin === 'string' ? { [pkg.name.split('/').pop()]: pkg.bin } : (pkg.bin ?? {});

    for (const name of Object.keys(bins)) {
      commands.push({ name, package: pkg.name, file: `./bin/${name}.mjs` });
    }
  }

  return commands;
}

/**
 * The file an export points to at run time. Only the two shapes the workspace
 * uses are understood: a string, or flat conditions with `import` or `default`.
 * Anything else throws, so a new shape cannot be mirrored wrongly by accident.
 */
function runtimeTarget(source, target) {
  if (typeof target === 'string') {
    return target;
  }

  const file = target && typeof target === 'object' ? (target.import ?? target.default) : undefined;

  if (typeof file !== 'string') {
    throw new TypeError(`${source}: the umbrella generator does not understand this export target: ${JSON.stringify(target)}`);
  }

  return file;
}

/**
 * Whether a built module has a default export, in any of the forms a bundler
 * writes one: `export default`, `export { x as default }`, a re-exported
 * `export { default } from` and `export * as default from`. `export *` does
 * not carry a default export, so the generator has to add it by name.
 *
 * Read from the text, so the manifest can be generated without running the
 * packages, and only at the start of a line, where a bundler writes top-level
 * statements. That is a guess: code a module keeps in a template string can
 * start a line too. The parity test imports every entry and fails on a wrong one.
 *
 * @param code the built module
 */
export function hasDefaultExport(code) {
  if (/^export\s+default\b/m.test(code) || /^export\s*\*\s*as\s+default\b/m.test(code)) {
    return true;
  }

  // `export { a, b as default }` and `export { default } from`, but not
  // `export { default as b } from`, which exports the name `b`
  for (const [, names] of code.matchAll(/^export\s*\{([^}]*)\}/gm)) {
    if (names.split(',').some((name) => /^\s*default\s*$/.test(name) || /\bas\s+default\s*$/.test(name))) {
      return true;
    }
  }

  return false;
}

/**
 * Every export of every public workspace package, with what `vercube` does with it.
 *
 * @param repo the workspace root (another one than this repository only in the tests)
 */
export function collectExports(repo = REPO) {
  const entries = [];

  for (const dir of readdirSync(join(repo, 'packages')).toSorted()) {
    const manifest = join(repo, 'packages', dir, 'package.json');

    if (!existsSync(manifest)) {
      continue;
    }

    const pkg = JSON.parse(readFileSync(manifest, 'utf8'));

    if (pkg.name === UMBRELLA || pkg.private) {
      continue;
    }

    if (EXCLUDED[pkg.name]) {
      entries.push({ source: pkg.name, package: pkg.name, status: 'excluded', reason: EXCLUDED[pkg.name] });
      continue;
    }

    if (!pkg.name.startsWith('@vercube/')) {
      throw new TypeError(
        `${pkg.name}: not a @vercube/* package. Mirror it by hand or add it to EXCLUDED in ${import.meta.filename}`,
      );
    }

    // A package without an exports map would be left out without a word.
    if (pkg.exports === null || typeof pkg.exports !== 'object' || Array.isArray(pkg.exports)) {
      throw new TypeError(
        `${pkg.name}: the umbrella generator needs an "exports" object. Add one, or add the package to EXCLUDED in ${import.meta.filename}`,
      );
    }

    const bins = new Set(Object.values(typeof pkg.bin === 'string' ? { bin: pkg.bin } : (pkg.bin ?? {})).map((bin) => join(bin)));

    for (const [subpath, target] of Object.entries(pkg.exports)) {
      if (subpath === './package.json') {
        continue;
      }

      if (subpath.includes('*')) {
        throw new TypeError(`${pkg.name}: the umbrella generator does not understand the pattern export "${subpath}"`);
      }

      const tail = subpath === '.' ? '' : subpath.slice(1);
      const source = `${pkg.name}${tail}`;
      const file = runtimeTarget(source, target);

      // a stylesheet or a declaration file cannot be re-exported from a module
      if (!/\.m?js$/.test(file)) {
        throw new TypeError(`${source}: the umbrella generator only mirrors JavaScript modules, not "${file}"`);
      }

      const reason = bins.has(join(file)) ? 'the binary of the package, runs on import' : EXCLUDED[source];
      const runtime = join(repo, 'packages', dir, file);
      const code = existsSync(runtime) ? readFileSync(runtime, 'utf8') : null;

      entries.push({
        source,
        subpath: `./${pkg.name.replace('@vercube/', '')}${tail}`,
        specifier: source.replace('@vercube/', `${UMBRELLA}/`),
        package: pkg.name,
        // null when the package is not built
        hasDefault: code === null ? null : hasDefaultExport(code),
        status: reason ? 'excluded' : 'mirrored',
        reason,
      });
    }
  }

  return entries;
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  const entries = collectExports();

  if (process.argv.includes('--json')) {
    console.log(JSON.stringify({ root: ROOT, explicit: ROOT_EXPLICIT, entries }, null, 2));
  } else {
    const mirrored = entries.filter((entry) => entry.status === 'mirrored');
    const excluded = entries.filter((entry) => entry.status === 'excluded');
    const width = Math.max(...entries.map((entry) => (entry.specifier ?? entry.source).length));

    console.log(`${UMBRELLA}  <-  ${ROOT.join(' + ')}  (root entry, merged)\n`);
    console.log(`Mirrored subpaths: ${mirrored.length}`);

    for (const entry of mirrored) {
      console.log(`  ${entry.specifier.padEnd(width)}  <-  ${entry.source}${entry.hasDefault ? '  (+ default export)' : ''}`);
    }

    if (entries.some((entry) => entry.hasDefault === null)) {
      console.log('\n! some packages are not built: default exports were not detected, run `pnpm build` first');
    }

    console.log(`\nNot mirrored: ${excluded.length}`);

    for (const entry of excluded) {
      console.log(`  ${entry.source.padEnd(width)}  ${entry.reason}`);
    }

    const packages = new Set(mirrored.map((entry) => entry.package));

    console.log(`\n${mirrored.length} mirrored subpaths from ${packages.size} packages, plus the root entry and ./package.json.`);
  }
}
