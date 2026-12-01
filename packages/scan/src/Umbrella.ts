import { readFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { dirname, resolve } from 'pathe';

/** The unscoped package that re-exports every `@vercube/<module>` as `vercube/<module>`. */
export const UMBRELLA_PACKAGE = 'vercube';

/** The package every application of the framework has, under one name or the other. */
const CORE_PACKAGE = '@vercube/core';

/** `@vercube/<module>` and what follows it. */
const SCOPED = /^@vercube\/([^/]+)(\/.*)?$/;

/**
 * Where a `package.json` lists what the package depends on. All four count:
 * each of them puts the package within reach of the project's own files.
 */
const DEPENDENCY_FIELDS = ['dependencies', 'devDependencies', 'peerDependencies', 'optionalDependencies'] as const;

/** A `package.json`, as far as the lookups below read it. */
type Manifest = Record<string, Record<string, unknown> | undefined>;

/**
 * @param file - Absolute path of a `package.json`
 * @returns Its content, `null` when it is missing or is not a JSON object
 */
function readManifest(file: string): Manifest | null {
  try {
    const manifest: unknown = JSON.parse(readFileSync(file, 'utf8'));

    return manifest && typeof manifest === 'object' ? (manifest as Manifest) : null;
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
  return DEPENDENCY_FIELDS.some((key) => manifest?.[key]?.[name] !== undefined);
}

/**
 * Finds the `package.json` that says how a project installs the framework: the
 * nearest one, from the root upwards, that lists `vercube` or `@vercube/core`.
 *
 * That is not always the one in the root. In a workspace the framework can be
 * a dependency of the workspace root while the application lives in
 * `apps/api`, with a `package.json` of its own that names neither. Node finds
 * the package from there all the same, by walking up to the `node_modules` of
 * the workspace root, so the `package.json` to read is the one next to it.
 *
 * A `package.json` on the way that is missing or does not parse is passed
 * over. When no directory up to the root of the file system lists the
 * framework, the project's own `package.json` is what there is to read.
 *
 * @param root - Project root
 * @returns The manifest to decide from, `null` when there is none to read
 */
function frameworkManifest(root: string): Manifest | null {
  for (let directory = resolve(root); ; directory = dirname(directory)) {
    const manifest = readManifest(resolve(directory, 'package.json'));

    if (lists(manifest, UMBRELLA_PACKAGE) || lists(manifest, CORE_PACKAGE)) {
      return manifest;
    }

    if (dirname(directory) === directory) {
      return readManifest(resolve(root, 'package.json'));
    }
  }
}

/**
 * Whether a project lists a package: in `dependencies`, `devDependencies`,
 * `peerDependencies` or `optionalDependencies` of the `package.json` that
 * brings the framework into it, which in a workspace can be one above the
 * project root (see {@link frameworkModuleNames}).
 *
 * @param root - Project root
 * @param name - The package
 * @returns True when it is listed
 */
export function dependsOn(root: string, name: string): boolean {
  return lists(frameworkManifest(root), name);
}

/**
 * The subpaths the `vercube` installed in a project exports, read from its
 * `package.json`. Resolved from the project root, the way Node resolves it for
 * the project's files, so a `vercube` installed above the root is found too.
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
 * What the project lists is read from the nearest `package.json`, from the
 * root upwards, that lists `vercube` or `@vercube/core`, and from that one
 * alone. In a workspace that declares `vercube` in its root, an application in
 * `apps/api` has a `package.json` that names neither, and it is still a
 * project on `vercube`: read from its own `package.json` only, the names would
 * stay scoped, and the built server would import a `@vercube/core` it cannot
 * resolve.
 *
 * Code written into a project (a generated entry, a route map) has to import
 * the framework through this, or it names a package the project cannot see.
 *
 * @param root - Project root
 * @returns The specifier to import for a given one
 */
export function frameworkModuleNames(root: string): (specifier: string) => string {
  const manifest = frameworkManifest(root);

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
