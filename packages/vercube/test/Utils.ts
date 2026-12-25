import { spawnSync } from 'node:child_process';
import { readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

/** The umbrella package. */
export const PACKAGE = join(dirname(fileURLToPath(import.meta.url)), '..');

/** The workspace root. */
export const REPO = join(PACKAGE, '../..');

/** The scripts of the umbrella package. */
export const SCRIPTS = join(REPO, 'scripts/umbrella');

/** A child process may take a while on a loaded machine. */
export const TIMEOUT = 120_000;

/** One mirrored export, as scripts/umbrella/exports.mjs lists it. */
export interface MirroredEntry {
  /** `@vercube/queue/testing` */
  source: string;
  /** `./queue/testing` */
  subpath: string;
  /** `vercube/queue/testing` */
  specifier: string;
  /** `@vercube/queue` */
  package: string;
  hasDefault: boolean;
}

export interface NodeResult {
  status: number | null;
  stdout: string;
  stderr: string;
}

/**
 * Runs a script of the workspace root in a Node process.
 */
export function runScript(script: string, args: string[] = []): NodeResult {
  const { status, stdout, stderr } = spawnSync(process.execPath, [join(SCRIPTS, script), ...args], {
    cwd: REPO,
    encoding: 'utf8',
    timeout: TIMEOUT,
  });

  return { status, stdout, stderr };
}

/**
 * Runs module code in a plain Node process whose working directory is the
 * umbrella package, so `vercube/*` resolves the way it does for an application:
 * through the `exports` map to `dist`, by Node itself. Vitest would resolve and
 * transform the workspace packages on its own, which is not what ships.
 */
export function runNode(code: string): NodeResult {
  const { status, stdout, stderr } = spawnSync(process.execPath, ['--input-type=module'], {
    cwd: PACKAGE,
    input: code,
    encoding: 'utf8',
    timeout: TIMEOUT,
  });

  return { status, stdout, stderr };
}

/**
 * The value a child process reported with `report()` (see {@link REPORT}).
 * Throws with the output of the process when it failed or reported nothing.
 */
export function readReport<T>(result: NodeResult): T {
  const line = result.stdout.split('\n').findLast((candidate) => candidate.startsWith('__RESULT__'));

  if (result.status !== 0 || !line) {
    // bare-error: test helper, the output of the child process is the message
    throw new Error(`The Node process failed (status ${result.status})\n${result.stdout}\n${result.stderr}`);
  }

  return JSON.parse(line.slice('__RESULT__'.length)) as T;
}

/**
 * Prepended to the code of a child process: `report(value)` prints the value on
 * a line of its own (a module may log while it loads) and ends the process,
 * whatever handles the imported modules left open.
 */
export const REPORT = `
const report = (value) => {
  process.stdout.write('\\n__RESULT__' + JSON.stringify(value) + '\\n', () => process.exit(0));
};
`;

/**
 * The exports `vercube` mirrors, from the same list the generator uses.
 */
export function mirroredEntries(): MirroredEntry[] {
  const result = runScript('exports.mjs', ['--json']);
  const { entries } = JSON.parse(result.stdout) as { entries: Array<MirroredEntry & { status: string }> };

  return entries.filter((entry) => entry.status === 'mirrored');
}

/** The names of the workspace packages, by directory. */
const workspaceNames = new Map<string, string>();

/**
 * The package a loaded module belongs to: `bullmq`, `@vercube/queue`,
 * `node:fs`. Node reports real paths, so a workspace package shows up under
 * `packages/<dir>` and an installed one under its last `node_modules`.
 */
export function packageOf(url: string): string {
  if (!url.startsWith('file:')) {
    return url;
  }

  const path = fileURLToPath(url);
  const installed = path.split('/node_modules/').at(-1)!;

  if (installed !== path) {
    return installed
      .split('/')
      .slice(0, installed.startsWith('@') ? 2 : 1)
      .join('/');
  }

  const dir = path.slice(join(REPO, 'packages').length + 1).split('/')[0];

  if (!workspaceNames.has(dir)) {
    workspaceNames.set(
      dir,
      (JSON.parse(readFileSync(join(REPO, 'packages', dir, 'package.json'), 'utf8')) as { name: string }).name,
    );
  }

  return workspaceNames.get(dir)!;
}

/**
 * Every package and Node builtin that importing `specifier` loads, in a fresh
 * Node process.
 */
export function loadedBy(specifier: string): string[] {
  const result = runNode(`${REPORT}
    import { registerHooks } from 'node:module';

    const loaded = [];

    registerHooks({
      load(url, context, nextLoad) {
        loaded.push(url);

        return nextLoad(url, context);
      },
    });

    await import(${JSON.stringify(specifier)});
    report(loaded);
  `);

  return [...new Set(readReport<string[]>(result).map((url) => packageOf(url)))];
}
