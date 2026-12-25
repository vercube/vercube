#!/usr/bin/env node
// The collision check of the root entry of the `vercube` umbrella package (#1488).
//
// Lists every name that more than one of the packages merged into the root
// entry exports. `export *` from two modules that export the same name does not
// throw: the name is silently left out (unless both sides are the same
// binding), so a collision has to be found before it ships.
//
// Values come from the runtime exports of the built packages, types from the
// export lists of their built declarations (TypeScript 7 has no JavaScript API
// to ask). A collision is "same binding" when the values are identical objects
// or when the declarations re-export the name from the same place. The others
// are real, and each has to be resolved by an explicit re-export listed in
// ROOT_EXPLICIT (exports.mjs), which the generator writes into the root entry.
//
// Exits 1 on a real collision that is not resolved, on an entry of
// ROOT_EXPLICIT that resolves nothing any more, and on a declaration file the
// check cannot read completely. The test suite runs it.
//
//   pnpm build
//   node scripts/umbrella/collisions.mjs
//   node scripts/umbrella/collisions.mjs core di           # another set, report only
//   node scripts/umbrella/collisions.mjs --json

import { existsSync, readFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import { ROOT, ROOT_EXPLICIT } from './exports.mjs';

const repo = resolve(import.meta.dirname, '../..');
const args = process.argv.slice(2);
const json = args.includes('--json');
const names = args.filter((arg) => !arg.startsWith('--'));
// the explicit list belongs to the root entry: another set is only reported
const isRoot = names.length === 0;
const dirs = isRoot ? ROOT.map((name) => name.replace('@vercube/', '')) : names;

/**
 * The root entry of a workspace package: its name, runtime file and declaration file.
 */
function rootEntry(dir) {
  const pkg = JSON.parse(readFileSync(join(repo, 'packages', dir, 'package.json'), 'utf8'));
  const target = pkg.exports?.['.'];
  const runtime = typeof target === 'string' ? target : (target?.import ?? target?.default);
  const types = typeof target === 'string' ? target.replace(/\.mjs$/, '.d.mts') : target?.types;

  const files = { runtime: join(repo, 'packages', dir, runtime), types: join(repo, 'packages', dir, types) };

  for (const file of Object.values(files)) {
    if (!existsSync(file)) {
      throw new Error(`${file} is missing, run \`pnpm build\` first`);
    }
  }

  return { name: pkg.name, ...files };
}

/**
 * Splits `A, type B, C as D` into `{ local, exported, typeOnly }`.
 */
function parseSpecifiers(list, typeOnly) {
  return list
    .split(',')
    .map((part) => part.trim())
    .filter(Boolean)
    .map((part) => {
      const isType = typeOnly || part.startsWith('type ');
      const [local, exported = local] = part.replace(/^type\s+/, '').split(/\s+as\s+/);

      return { local, exported, typeOnly: isType };
    });
}

/**
 * The names a declaration file exports, each with where it comes from:
 * `<module>#<name>` for a re-export, `<package>#<name>` for a local declaration.
 */
function readDeclarations(file, packageName) {
  const source = readFileSync(file, 'utf8');
  const imported = new Map();
  const exported = new Map();
  const unresolved = [];

  for (const match of source.matchAll(/^import\s+(type\s+)?\{([^}]*)\}\s+from\s+["']([^"']+)["'];?/gm)) {
    for (const spec of parseSpecifiers(match[2], false)) {
      imported.set(spec.exported, `${match[3]}#${spec.local}`);
    }
  }

  for (const match of source.matchAll(/^import\s+(?:type\s+)?(?:\*\s+as\s+)?([\w$]+)\s+from\s+["']([^"']+)["'];?/gm)) {
    imported.set(match[1], `${match[2]}#*`);
  }

  // top-level declarations only: nested ones (inside a namespace) are indented
  const declaration =
    /^export\s+(?:declare\s+)?(?:abstract\s+)?(class|function|const|let|var|enum|namespace|type|interface)\s+([\w$]+)/gm;

  for (const match of source.matchAll(declaration)) {
    exported.set(match[2], { origin: `${packageName}#${match[2]}`, kind: match[1] });
  }

  for (const match of source.matchAll(/^export\s+(type\s+)?\{([^}]*)\}(?:\s+from\s+["']([^"']+)["'])?;?/gm)) {
    for (const spec of parseSpecifiers(match[2], Boolean(match[1]))) {
      const origin = match[3] ? `${match[3]}#${spec.local}` : (imported.get(spec.local) ?? `${packageName}#${spec.local}`);

      exported.set(spec.exported, { origin, kind: spec.typeOnly ? 'type' : 're-export' });
    }
  }

  for (const match of source.matchAll(/^export\s+\*\s+from\s+["']([^"']+)["'];?/gm)) {
    unresolved.push(match[1]);
  }

  return { exported, unresolved };
}

/**
 * Whether a name is a value everywhere, a type everywhere, or both.
 */
function kindOf(values, owners) {
  if (values === 0) {
    return 'type';
  }

  return values === owners ? 'value' : 'value in some, type in others';
}

const packages = [];

for (const dir of dirs) {
  const entry = rootEntry(dir);
  const runtime = await import(pathToFileURL(entry.runtime).href);
  const declarations = readDeclarations(entry.types, entry.name);

  packages.push({ ...entry, runtime, values: new Set(Object.keys(runtime)), ...declarations });
}

const allNames = new Set(packages.flatMap((pkg) => [...pkg.values, ...pkg.exported.keys()]));
const collisions = [];

for (const name of [...allNames].toSorted()) {
  const owners = packages.filter((pkg) => pkg.values.has(name) || pkg.exported.has(name));

  if (owners.length < 2) {
    continue;
  }

  const valueOwners = owners.filter((pkg) => pkg.values.has(name));
  const sameValue = valueOwners.length < 2 || valueOwners.every((pkg) => pkg.runtime[name] === valueOwners[0].runtime[name]);

  // the place a declaration comes from, followed through one re-export of another package of the set
  const origins = owners.map((pkg) => {
    const origin = pkg.exported.get(name)?.origin ?? `${pkg.name}#${name}`;
    const [from, local] = origin.split('#');
    const source = packages.find((other) => other.name === from && other !== pkg);

    return source?.exported.get(local)?.origin ?? origin;
  });
  const sameType = origins.every((origin) => origin === origins[0]);

  const sameBinding = sameValue && sameType;
  const winner = isRoot ? ROOT_EXPLICIT[name] : undefined;

  collisions.push({
    name,
    packages: owners.map((pkg) => pkg.name),
    kind: kindOf(valueOwners.length, owners.length),
    sameBinding,
    // the package the root entry re-exports the name from, when the collision is real and decided
    resolvedBy: !sameBinding && owners.some((pkg) => pkg.name === winner) ? winner : undefined,
    origins: [...new Set(origins)],
  });
}

const open = collisions.filter((collision) => !collision.sameBinding && !collision.resolvedBy);
const resolved = collisions.filter((collision) => collision.resolvedBy);
// an explicit re-export that no real collision asks for: the list has to stay the list of decisions
const stale = isRoot ? Object.keys(ROOT_EXPLICIT).filter((name) => !resolved.some((collision) => collision.name === name)) : [];

const unresolved = packages
  .filter((pkg) => pkg.unresolved.length > 0)
  .map((pkg) => ({ package: pkg.name, from: pkg.unresolved }));

if (json) {
  console.log(JSON.stringify({ packages: packages.map((pkg) => pkg.name), collisions, stale, unresolved }, null, 2));
} else {
  console.log(`Root entry candidates: ${packages.map((pkg) => pkg.name).join(', ')}\n`);

  for (const pkg of packages) {
    console.log(`  ${pkg.name}: ${pkg.values.size} values, ${pkg.exported.size} names in the declarations`);
  }

  for (const [title, list] of [
    ['Real collisions without an explicit re-export (`export *` drops or mistypes the name)', open],
    ['Real collisions resolved by an explicit re-export', resolved],
    ['Same binding exported by more than one package (harmless with `export *`)', collisions.filter((c) => c.sameBinding)],
  ]) {
    console.log(`\n${title}: ${list.length}`);

    for (const collision of list) {
      console.log(`  ${collision.name}  [${collision.kind}]  ${collision.packages.join(', ')}`);
      console.log(
        `      from ${collision.origins.join('  vs  ')}${collision.resolvedBy ? `, taken from ${collision.resolvedBy}` : ''}`,
      );
    }
  }

  for (const name of stale) {
    console.log(
      `\n! ${name} is in ROOT_EXPLICIT but is not a real collision any more: remove it from scripts/umbrella/exports.mjs`,
    );
  }

  for (const entry of unresolved) {
    console.log(`\n! ${entry.package} has \`export * from\` ${entry.from.join(', ')} in its declarations: names not followed`);
  }

  if (open.length > 0) {
    console.log('\nDecide which package wins each open name and add it to ROOT_EXPLICIT in scripts/umbrella/exports.mjs.');
  }
}

process.exitCode = open.length + stale.length + unresolved.length > 0 ? 1 : 0;
