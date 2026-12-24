import { readFile } from 'node:fs/promises';
import { builtinModules } from 'node:module';
import { defu } from 'defu';
import { resolve } from 'pathe';
import UnpluginIsolatedDecl from 'unplugin-isolated-decl/rolldown';
import type { ConfigTypes } from '@vercube/core';
import type { RolldownOptions } from 'rolldown';

/**
 * Generates a Rolldown configuration based on the provided build options.
 *
 * Builds a base config from `ctx` (entry, output, tsconfig, plugins, defines, etc.) and then
 * deep-merges it with `ctx.rolldownConfig` using `defu`, so user-supplied options take precedence
 * over the defaults. The `input`, `output`, and `onwarn` fields are always controlled internally
 * and cannot be overridden via `rolldownConfig`.
 *
 * @param ctx - Build configuration options. When omitted, sensible defaults are used
 *              (entry: `src/index.ts`, output: `dist`, tsconfig: `tsconfig.json`, dts: `true`).
 * @returns A promise that resolves to the merged Rolldown configuration.
 */
export async function getRolldownConfig(ctx?: ConfigTypes.BuildOptions): Promise<RolldownOptions> {
  const root = ctx?.root ?? process.cwd();
  // read, not imported: `import('C:/app/package.json')` is a URL of the scheme `c:`, and a `#` in a path starts a fragment
  const pkg = JSON.parse(await readFile(resolve(root, 'package.json'), 'utf8'));
  const input = ctx?.entry ?? 'src/index.ts';
  const output = ctx?.output?.dir ?? 'dist';
  const tsconfig = ctx?.tsconfig ?? 'tsconfig.json';
  const dts = ctx?.dts ?? true;
  const customPlugins = ctx?.plugins ?? [];

  const defaultPlugins = [];

  if (dts) {
    defaultPlugins.push(
      UnpluginIsolatedDecl({
        transformer: 'oxc',
        patchCjsDefaultExport: true,
      }),
    );
  }

  const baseOptions: RolldownOptions = {
    // Define the input options
    input: typeof input === 'string' ? { index: input } : input,

    tsconfig: resolve(root, tsconfig),

    external: [
      ...builtinModules,
      ...builtinModules.map((m) => `node:${m}`),
      // a dependency and its subpaths: \`@vercube/storage/drivers/MemoryStorage\`
      // bundled while \`@vercube/storage\` stays external would give the app two
      // copies of the storage classes, and two copies of a DI token
      ...dependencyPatterns([
        ...Object.keys(pkg.dependencies || {}),
        ...Object.keys(pkg.optionalDependencies || {}),
        ...Object.keys(pkg.peerDependencies || {}),
        '@vercube/cli',
      ]),
    ],

    transform: {
      define: {
        ...ctx?.define,
      },
    },

    // Define the output options
    output: {
      dir: resolve(root, output),
      entryFileNames: '[name].mjs',
      format: 'esm',
      exports: 'auto',
      externalLiveBindings: false,
      sourcemap: true,
    },

    onwarn: (warning, warn) => {
      if (!warning.code || !['CIRCULAR_DEPENDENCY'].includes(warning.code)) {
        warn(warning);
      }
    },

    plugins: [...defaultPlugins, ...customPlugins],
  };

  return defu(ctx?.rolldownConfig ?? {}, baseOptions);
}

/**
 * Matches each package and every subpath export of it.
 *
 * @param names - Package names
 * @returns One pattern per package
 */
export function dependencyPatterns(names: string[]): RegExp[] {
  return names.map((name) => new RegExp(`^${name.replaceAll(/[$()*+.?[\\\]^{|}]/g, String.raw`\$&`)}(?:/|$)`));
}
