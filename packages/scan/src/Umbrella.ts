import { readFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { resolve } from 'pathe';

/** The unscoped package that re-exports every `@vercube/<module>` as `vercube/<module>`. */
export const UMBRELLA_PACKAGE = 'vercube';

/** `@vercube/<module>` and what follows it. */
const SCOPED = /^@vercube\/([^/]+)(\/.*)?$/;

/** A `package.json`, as far as the lookups below read it. */
type Manifest = Record<string, Record<string, unknown> | undefined>;

/**
 * @param file - Absolute path of a `package.json`
 * @returns Its content, `null` when it is missing or is not JSON
 */
function readManifest(file: string): Manifest | null {
  try {
    return JSON.parse(readFileSync(file, 'utf8')) as Manifest;
  } catch {
    return null;
  }
}

/**
 * @param manifest - A `package.json`
 * @param name - A package name
 * @returns True when the manifest lists it as a dependency of any kind
 */
function lists(manifest: Manifest | null, name: string): boolean {
  return ['dependencies', 'devDependencies', 'peerDependencies'].some((key) => manifest?.[key]?.[name] !== undefined);
}

/**
 * Whether a project lists a package in its `package.json`, as a dependency, a
 * development dependency or a peer.
 *
 * @param root - Project root
 * @param name - The package
 * @returns True when it is listed
 */
export function dependsOn(root: string, name: string): boolean {
  return lists(readManifest(resolve(root, 'package.json')), name);
}

/**
 * The subpaths the `vercube` installed in a project exports, read from its
 * `package.json`.
 *
 * @param root - Project root
 * @returns The keys of its `exports`, `null` when the package is not installed
 */
function umbrellaExports(root: string): Set<string> | null {
  try {
    const file = createRequire(resolve(root, 'package.json')).resolve(`${UMBRELLA_PACKAGE}/package.json`);
    const exports = readManifest(file)?.exports;

    return exports ? new Set(Object.keys(exports)) : null;
  } catch {
    return null;
  }
}

/**
 * Returns the name a project knows a module of the framework by.
 *
 * A project that installs the framework as `vercube` has the `@vercube/*`
 * packages in `node_modules` only as dependencies of that package. Under a
 * strict layout (pnpm) an import of `@vercube/core` from the project's own
 * files does not resolve there, and `vercube/core` is the same module. So for
 * such a project `@vercube/<module>` becomes `vercube/<module>`, with the rest
 * of the subpath kept, unless the project also lists the scoped package itself.
 *
 * Everything else is returned as it came: another package, a relative path, a
 * scoped package `vercube` does not mirror (`@vercube/devkit`), and every name
 * in a project that does not depend on `vercube`.
 *
 * Code written into a project (a generated entry, a route map) has to import
 * the framework through this, or it names a package the project cannot see.
 *
 * @param root - Project root
 * @returns The specifier to import for a given one
 */
export function frameworkModuleNames(root: string): (specifier: string) => string {
  const manifest = readManifest(resolve(root, 'package.json'));

  if (!lists(manifest, UMBRELLA_PACKAGE)) {
    return (specifier) => specifier;
  }

  // not installed yet: the mapping rule alone decides
  const mirrored = umbrellaExports(root);

  return (specifier) => {
    const [, name, tail = ''] = SCOPED.exec(specifier) ?? [];

    if (!name || lists(manifest, `@vercube/${name}`) || mirrored?.has(`./${name}${tail}`) === false) {
      return specifier;
    }

    return `${UMBRELLA_PACKAGE}/${name}${tail}`;
  };
}
