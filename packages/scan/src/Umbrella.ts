import { existsSync, readFileSync, realpathSync } from 'node:fs';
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
 * Whether a directory is where a workspace or a repository starts: nothing
 * above it belongs to the project.
 *
 * @param directory - Absolute path
 * @param manifest - Its `package.json`, when it has one
 * @returns True for the root of a pnpm, npm or yarn workspace and for the root of a repository
 */
function isBoundary(directory: string, manifest: Manifest | null): boolean {
  return (
    manifest?.workspaces !== undefined ||
    existsSync(resolve(directory, 'pnpm-workspace.yaml')) ||
    existsSync(resolve(directory, '.git'))
  );
}

/**
 * @param directory - Absolute path
 * @returns Where it really is, or the path itself when it cannot be resolved
 */
function realPath(directory: string): string {
  try {
    return realpathSync(directory);
  } catch {
    return directory;
  }
}

/**
 * Finds the `package.json` above a project that brings the framework into it:
 * the nearest one, above the root, that lists `vercube` or `@vercube/core`.
 *
 * In a workspace the framework can be a dependency of the workspace root while
 * the application lives in `apps/api`, with a `package.json` of its own that
 * names neither. Node finds the package from there all the same, by walking up
 * to the `node_modules` of the workspace root.
 *
 * The walk ends at the root of the workspace or of the repository. A
 * `package.json` further up, in a home directory for one, is not part of the
 * project, and what it lists is not within reach of a strict layout. A
 * project in neither a workspace nor a repository has no such mark, and for
 * it the walk goes on to the root of the file system.
 *
 * @param root - Project root
 * @returns The manifest, `null` when no directory up to that boundary lists the framework
 */
function inheritedManifest(root: string): Manifest | null {
  // the real path: the directories above a symlink are not the ones Node walks for the files in it
  let directory = realPath(resolve(root));

  // the project root can itself be the boundary: then there is nothing above to read
  if (isBoundary(directory, readManifest(resolve(directory, 'package.json')))) {
    return null;
  }

  while (dirname(directory) !== directory) {
    directory = dirname(directory);

    const manifest = readManifest(resolve(directory, 'package.json'));

    if (lists(manifest, UMBRELLA_PACKAGE) || lists(manifest, CORE_PACKAGE)) {
      return manifest;
    }

    if (isBoundary(directory, manifest)) {
      return null;
    }
  }

  return null;
}

/**
 * Whether a project lists a package in its own `package.json`: in
 * `dependencies`, `devDependencies`, `peerDependencies` or
 * `optionalDependencies`. What a directory above lists does not count here:
 * this is what the project asked for itself.
 *
 * @param root - Project root
 * @param name - The package
 * @returns True when it is listed
 */
export function listsItself(root: string, name: string): boolean {
  return lists(readManifest(resolve(root, 'package.json')), name);
}

/**
 * Whether a package is within reach of a project: listed in its own
 * `package.json`, or in the one above it that brings the framework into a
 * workspace (see {@link inheritedManifest}).
 *
 * @param root - Project root
 * @param name - The package
 * @returns True when one of the two lists it
 */
export function dependsOn(root: string, name: string): boolean {
  return listsItself(root, name) || lists(inheritedManifest(root), name);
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
 * What the project lists is its own `package.json` together with the one
 * above it that brings the framework into a workspace. In a workspace that
 * declares `vercube` in its root, an application in `apps/api` has a
 * `package.json` that names neither, and it is still a project on `vercube`:
 * read from its own `package.json` only, the names would stay scoped, and the
 * built server would import a `@vercube/core` it cannot resolve. A scoped
 * package either of the two lists keeps its scoped name, except in a project
 * that lists `vercube` itself: there only its own listings count.
 *
 * Code written into a project (a generated entry, a route map) has to import
 * the framework through this, or it names a package the project cannot see.
 *
 * @param root - Project root
 * @returns The specifier to import for a given one
 */
export function frameworkModuleNames(root: string): (specifier: string) => string {
  // one root for all three lookups: reached through a link, `vercube` would be
  // looked for above the link, where it is not installed
  const project = realPath(resolve(root));
  const own = readManifest(resolve(project, 'package.json'));
  const inherited = inheritedManifest(project);

  if (!lists(own, UMBRELLA_PACKAGE) && !lists(inherited, UMBRELLA_PACKAGE)) {
    return (specifier) => specifier;
  }

  // A project that lists `vercube` itself goes by its own scoped listings
  // alone. A `@vercube/core` listed by the workspace root above it may be at
  // another version than the one `vercube` pins: naming that one in generated
  // code, next to application files that import `vercube`, is two cores.
  const listed = lists(own, UMBRELLA_PACKAGE)
    ? (name: string): boolean => lists(own, name)
    : (name: string): boolean => lists(own, name) || lists(inherited, name);

  // not installed yet: the mapping rule alone decides
  const mirrored = umbrellaExports(project);

  return (specifier) => {
    const [, name, tail = ''] = SCOPED.exec(specifier) ?? [];

    if (!name || listed(`@vercube/${name}`) || mirrored?.has(`./${name}${tail}`) === false) {
      return specifier;
    }

    return `${UMBRELLA_PACKAGE}/${name}${tail}`;
  };
}
