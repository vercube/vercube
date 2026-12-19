import { existsSync, readFileSync } from 'node:fs';
import { join } from 'pathe';

/** The unscoped package that brings the modules of the framework as its dependencies. */
export const UMBRELLA = 'vercube';

/** The package every Vercube application has, under its own name or through `vercube`. */
export const CORE = '@vercube/core';

/**
 * Where a `package.json` lists what the package depends on. All four count,
 * the same four `@vercube/scan` reads for the build. The build also looks at
 * the `package.json` of a workspace root above the application, which a recipe
 * does not: it changes the application's own `package.json`, so that is the
 * one that has to list the framework.
 */
const DEPENDENCY_FIELDS = ['dependencies', 'devDependencies', 'peerDependencies', 'optionalDependencies'] as const;

/** A parsed `package.json`. */
export type Manifest = Record<string, unknown>;

/**
 * The range a `package.json` asks of a package, wherever it lists it.
 *
 * @param {Manifest} manifest - The parsed `package.json`
 * @param {string} name - The package
 * @returns {string | undefined} The range, `undefined` when the package is not listed
 */
export function listedRange(manifest: Manifest, name: string): string | undefined {
  for (const field of DEPENDENCY_FIELDS) {
    const range = (manifest[field] as Record<string, unknown> | undefined)?.[name];

    if (typeof range === 'string') {
      return range;
    }
  }

  return undefined;
}

/**
 * Whether a directory is a Vercube application: its `package.json` lists
 * `@vercube/core`, or `vercube`, which brings it.
 *
 * @param {string} dir - The directory
 * @returns {boolean} True when it is
 */
export function isVercubeApp(dir: string): boolean {
  const path = join(dir, 'package.json');

  if (!existsSync(path)) {
    return false;
  }

  const manifest = JSON.parse(readFileSync(path, 'utf8')) as Manifest;

  return [CORE, UMBRELLA].some((name) => listedRange(manifest, name) !== undefined);
}
