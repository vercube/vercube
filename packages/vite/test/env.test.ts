import { mkdirSync, mkdtempSync, realpathSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import Module from 'node:module';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { resolve } from 'pathe';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const loadRunner = vi.hoisted(() => vi.fn().mockResolvedValue({ name: 'node-worker' }));
const runnerCallbacks = vi.hoisted(() => ({
  onClose: undefined as ((runner: unknown, cause?: unknown) => void) | undefined,
  onReady: undefined as (() => void) | undefined,
}));

vi.mock('../src/dev', () => ({
  createFetchableDevEnvironment: vi.fn(() => ({ name: 'vercube' })),
}));
vi.mock('env-runner', async (importOriginal) => {
  const actual = await importOriginal<typeof import('env-runner')>();
  return {
    ...actual,
    loadRunner,
    RunnerManager: class {
      reload = vi.fn().mockResolvedValue(undefined);
      sendMessage = vi.fn();
      onClose(cb: (runner: unknown, cause?: unknown) => void) {
        runnerCallbacks.onClose = cb;
      }
      onReady(cb: () => void) {
        runnerCallbacks.onReady = cb;
      }
    },
  };
});

import {
  createProdExternal,
  createVercubeEnvironment,
  createVercubeAliasEntries,
  createVercubeResolveAliases,
  DEFAULT_NO_EXTERNAL,
  DEV_NO_EXTERNAL,
  extractPackageName,
  getEnvRunner,
  initEnvRunner,
  reloadEnvRunner,
  isBareSpecifier,
  isFromBundledPackage,
  matchesNoExternal,
  resolveDevNoExternal,
  resolveNoExternalPatterns,
} from '../src/env';
import { VERCUBE_ENV } from '../src/types';
import type { VercubePluginContext } from '../src/types';

function ctx(overrides: Partial<VercubePluginContext> = {}): VercubePluginContext {
  return {
    pluginConfig: {},
    root: '/abs',
    scanDirs: ['/abs/src'],
    serverEntry: '/abs/node_modules/.vercube/server-entry.mjs',
    dev: true,
    hasClient: false,
    controllers: [],
    routes: [],
    services: [],
    ...overrides,
  };
}

describe('isBareSpecifier', () => {
  it('classifies bare npm imports as external', () => {
    expect(isBareSpecifier('@vercube/core')).toBe(true);
    expect(isBareSpecifier('vite')).toBe(true);
  });

  it('keeps relative, absolute and virtual ids bundled', () => {
    expect(isBareSpecifier('./entry.ts')).toBe(false);
    expect(isBareSpecifier('/abs/entry.ts')).toBe(false);
    expect(isBareSpecifier('\0virtual:entry')).toBe(false);
  });

  it('bundles Vite path aliases and transform helper runtimes', () => {
    expect(isBareSpecifier('@/api/config/ApiContainer')).toBe(false);
    expect(isBareSpecifier('@oxc-project/runtime/helpers/decorate')).toBe(false);
  });
});

describe('resolveNoExternalPatterns', () => {
  it('returns defaults when no extra patterns are configured', () => {
    expect(resolveNoExternalPatterns()).toBe(DEFAULT_NO_EXTERNAL);
    expect(resolveNoExternalPatterns([])).toBe(DEFAULT_NO_EXTERNAL);
    expect(resolveDevNoExternal()).toBe(DEV_NO_EXTERNAL);
  });

  it('appends plugin patterns after the built-in defaults', () => {
    const extra = [/^@org\//, '@my-org/shared'];
    expect(resolveNoExternalPatterns(extra)).toEqual([...DEFAULT_NO_EXTERNAL, ...extra]);
  });
});

describe('matchesNoExternal', () => {
  it('matches string and RegExp patterns', () => {
    const patterns = [/^@vercube\//, '@enp/common'];
    expect(matchesNoExternal('@vercube/core', patterns)).toBe(true);
    expect(matchesNoExternal('@enp/common', patterns)).toBe(true);
    expect(matchesNoExternal('@enp/common/foo', patterns)).toBe(true);
    expect(matchesNoExternal('zod', patterns)).toBe(false);
  });
});

describe('the default patterns and the unscoped package', () => {
  it('keep vercube and every vercube/<module> in the graph, like @vercube/*', () => {
    // Vite tests the package name, the production predicate the specifier
    for (const id of ['vercube', 'vercube/queue', 'vercube/queue/strategies/MemoryStrategy', '@vercube/core']) {
      expect(matchesNoExternal(id, DEFAULT_NO_EXTERNAL), id).toBe(true);
    }
  });

  it('do not take a package that only starts with the same letters', () => {
    for (const id of ['vercube-plugin-x', 'vercubed', 'my-vercube', '@acme/vercube']) {
      expect(matchesNoExternal(id, DEFAULT_NO_EXTERNAL), id).toBe(false);
    }
  });

  it('treat a file of vercube as part of the bundle, and bundle what it imports', () => {
    const external = createProdExternal();
    const importer = '/app/node_modules/vercube/dist/index.mjs';

    expect(isFromBundledPackage(importer, DEFAULT_NO_EXTERNAL)).toBe(true);
    expect(external('vercube')).toBe(false);
    expect(external('vercube/queue')).toBe(false);
    expect(external('@vercube/core', importer)).toBe(false);
  });

  it('are what the dev environment passes to resolve.noExternal', () => {
    const { resolve: resolved } = createVercubeEnvironment(ctx());
    const patterns = (resolved as { noExternal: (string | RegExp)[] }).noExternal;

    expect(patterns.some((pattern) => pattern instanceof RegExp && pattern.test('vercube'))).toBe(true);
  });
});

describe('extractPackageName', () => {
  it('parses scoped and unscoped package paths', () => {
    expect(extractPackageName('/app/node_modules/@vercube/core/dist/index.mjs')).toBe('@vercube/core');
    expect(extractPackageName('/app/node_modules/srvx/dist/index.mjs')).toBe('srvx');
    expect(extractPackageName('/app/src/api/Foo.ts')).toBeNull();
  });
});

describe('isFromBundledPackage', () => {
  it('detects imports originating from bundled packages', () => {
    const patterns = resolveNoExternalPatterns([/^@enp\//]);
    const importer = '/app/node_modules/@vercube/core/dist/index.mjs';

    expect(isFromBundledPackage(importer, patterns)).toBe(true);
    expect(isFromBundledPackage('/app/node_modules/zod/index.js', patterns)).toBe(false);
    expect(isFromBundledPackage('/app/src/api/Foo.ts', patterns)).toBe(false);
  });
});

describe('createProdExternal', () => {
  it('bundles framework, plugin packages, and their transitive dependencies', () => {
    const external = createProdExternal([/^@enp\//]);
    const vercubeImporter = '/app/node_modules/@vercube/core/dist/index.mjs';
    const enpImporter = '/app/node_modules/@enp/auth/dist/Plugins/Vercube.mjs';
    const appImporter = '/app/src/api/service/Foo.ts';

    expect(external('@vercube/core')).toBe(false);
    expect(external('@enp/auth/plugins/vercube')).toBe(false);
    expect(external('@/api/service/Foo')).toBe(false);
    expect(external('srvx', vercubeImporter)).toBe(false);
    expect(external('srvx')).toBe(false);
    expect(external('rou3')).toBe(false);
    expect(external('jose', enpImporter)).toBe(false);
    expect(external('zod', appImporter)).toBe(true);
    expect(external('mysql2/promise', appImporter)).toBe(true);
  });
});

describe('resolveDevNoExternal', () => {
  it('is an alias for resolveNoExternalPatterns', () => {
    const extra = [/^@org\//];
    expect(resolveDevNoExternal(extra)).toEqual(resolveNoExternalPatterns(extra));
  });
});

describe('createVercubeResolveAliases', () => {
  it('resolves installed @vercube packages from the app root', () => {
    const aliases = createVercubeResolveAliases(resolve(process.cwd(), '../..'));

    expect(aliases['@vercube/core']).toContain('packages/core');
    expect(aliases['@vercube/di']).toContain('packages/di');
  });

  describe('in an app that installs the framework as vercube', () => {
    let app: string;

    /** Writes a package into a node_modules directory. */
    const install = (modules: string, name: string): string => {
      const directory = join(modules, name);

      mkdirSync(join(directory, 'dist'), { recursive: true });
      writeFileSync(join(directory, 'package.json'), JSON.stringify({ name, type: 'module', main: './dist/index.mjs' }));
      writeFileSync(join(directory, 'dist/index.mjs'), 'export {};');

      return directory;
    };

    // The shim pnpm writes for a binary (vitest here, vite in an application)
    // puts its hoisted directory in NODE_PATH, where every workspace package is
    // linked. A `require` from anywhere finds them there, so the layout below
    // would not be what decides.
    const rereadNodePath = (): void => (Module as unknown as { _initPaths(): void })._initPaths();

    beforeEach(() => {
      vi.stubEnv('NODE_PATH', '');
      rereadNodePath();
      // realpath: the temporary directory of macOS is a symlink, and Node resolves to the real file
      app = realpathSync(mkdtempSync(join(tmpdir(), 'vercube-vite-aliases-')));
      writeFileSync(join(app, 'package.json'), JSON.stringify({ dependencies: { vercube: '1.6.0' } }));
    });

    afterEach(() => {
      vi.unstubAllEnvs();
      rereadNodePath();
      rmSync(app, { recursive: true, force: true });
    });

    it('resolves the scoped packages from where vercube is installed when the app cannot see them', () => {
      // the layout of pnpm: the app links vercube, and its dependencies sit next to the real package
      const store = join(app, 'node_modules/.pnpm/vercube@1.6.0/node_modules');
      const umbrella = install(store, 'vercube');
      const core = install(store, '@vercube/core');

      symlinkSync(umbrella, join(app, 'node_modules/vercube'), 'dir');

      const aliases = createVercubeResolveAliases(app);

      expect(aliases['@vercube/core']).toBe(join(core, 'dist/index.mjs'));
      // not installed anywhere: no key, the import falls through
      expect(Object.keys(aliases)).toEqual(['@vercube/core']);
    });

    it('prefers the copy the app sees itself', () => {
      const own = install(join(app, 'node_modules'), '@vercube/core');

      install(join(app, 'node_modules'), 'vercube');
      install(join(app, 'node_modules/vercube/node_modules'), '@vercube/core');

      expect(createVercubeResolveAliases(app)['@vercube/core']).toBe(join(own, 'dist/index.mjs'));
    });
  });
});

describe('createVercubeAliasEntries', () => {
  const root = resolve(process.cwd(), '../..');

  /**
   * How Vite resolves `resolve.alias`, copied from `@rollup/plugin-alias`: a
   * string `find` is a prefix match and the replacement is a `String.replace`.
   * Replicated here because the bug this guards against is invisible from the
   * outside - the specifier is silently rewritten into a path that does not
   * exist - and only shows up as a resolution failure in a consuming app.
   *
   * @param entries - The alias entries under test
   * @param importee - The specifier being imported
   * @returns The rewritten specifier, or undefined when no entry matched
   */
  function resolveAlias(entries: { find: RegExp; replacement: string }[], importee: string): string | undefined {
    const matched = entries.find((entry) => entry.find.test(importee));

    return matched ? importee.replace(matched.find, matched.replacement) : undefined;
  }

  it('pins each package root to a single resolved entry', () => {
    const entries = createVercubeAliasEntries(root);

    expect(resolveAlias(entries, '@vercube/core')).toContain('packages/core');
    expect(resolveAlias(entries, '@vercube/di')).toContain('packages/di');
  });

  it('leaves subpath exports alone', () => {
    const entries = createVercubeAliasEntries(root);

    // A prefix-matching alias would rewrite these to `dist/index.mjs/instrument`
    // and break every instrumented package.
    expect(resolveAlias(entries, '@vercube/telemetry/instrument')).toBeUndefined();
    expect(resolveAlias(entries, '@vercube/telemetry/sdk')).toBeUndefined();
    expect(resolveAlias(entries, '@vercube/logger/toolkit')).toBeUndefined();
  });

  it('does not alias a package that only shares a prefix', () => {
    const entries = createVercubeAliasEntries(root);

    expect(resolveAlias(entries, '@vercube/core-extras')).toBeUndefined();
  });
});

describe('createVercubeEnvironment', () => {
  it('externalizes bare deps in build and keeps the full graph in dev', () => {
    const devEnv = createVercubeEnvironment(ctx({ dev: true }));
    const prodEnv = createVercubeEnvironment(ctx({ dev: false }));

    expect(devEnv.resolve).toEqual({ noExternal: DEFAULT_NO_EXTERNAL });
    expect(prodEnv.resolve).toEqual({});
    expect(devEnv.build?.rollupOptions?.external).toBe(isBareSpecifier);
    expect(prodEnv.build?.rollupOptions?.external).toBe(isBareSpecifier);
  });

  it('merges plugin noExternal patterns in dev', () => {
    const extra = [/^@org\//];
    const devEnv = createVercubeEnvironment(
      ctx({
        dev: true,
        pluginConfig: { noExternal: extra },
      }),
    );

    expect(devEnv.resolve).toEqual({ noExternal: [...DEFAULT_NO_EXTERNAL, ...extra] });
  });

  it('registers fetchable environments and tracks their entries', async () => {
    const pluginCtx = ctx({
      _envRunner: { fetch: vi.fn(), init: vi.fn(), sendMessage: vi.fn() } as any,
    });
    const options = createVercubeEnvironment(pluginCtx);
    const env = await options.dev!.createEnvironment!('vercube', {} as any, {} as any);

    expect(env).toBeDefined();
    expect(pluginCtx._viteEnvs?.get('vercube')).toBe(pluginCtx.serverEntry);
  });
});

describe('initEnvRunner', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    delete process.env.VERCUBE_DEV_RUNNER;
  });

  it('loads the worker runner and is idempotent', async () => {
    const pluginCtx = ctx();
    const first = await initEnvRunner(pluginCtx);
    const second = await initEnvRunner(pluginCtx);

    expect(first).toBe(second);
    expect(pluginCtx._envRunner).toBe(first);
    expect(loadRunner).toHaveBeenCalledOnce();
  });

  it('retries worker reloads and replays environment registrations on ready', async () => {
    const errorSpy = vi.spyOn(console, 'error').mockImplementation(() => {});
    const pluginCtx = ctx({ _viteEnvs: new Map([['vercube', '/entry.mjs']]) });
    const manager = await initEnvRunner(pluginCtx);

    runnerCallbacks.onReady?.();
    expect(manager.sendMessage).toHaveBeenCalledWith({
      type: 'custom',
      event: 'vercube:vite-env',
      data: { name: 'vercube', entry: '/entry.mjs' },
    });

    runnerCallbacks.onClose?.({}, new Error('crash'));
    runnerCallbacks.onClose?.({}, new Error('crash'));
    runnerCallbacks.onClose?.({}, new Error('crash'));
    runnerCallbacks.onClose?.({}, new Error('crash'));
    expect(loadRunner.mock.calls.length).toBeGreaterThanOrEqual(4);
    expect(errorSpy).toHaveBeenCalledWith(expect.stringContaining('env runner failed after 3 retries'), expect.any(String));
    errorSpy.mockRestore();
  });

  it('allows re-initialization after a failed attempt', async () => {
    const pluginCtx = ctx();
    loadRunner.mockRejectedValueOnce(new Error('boom'));

    await expect(initEnvRunner(pluginCtx)).rejects.toThrow('boom');
    expect(pluginCtx._envRunner).toBeUndefined();

    const manager = await initEnvRunner(pluginCtx);
    expect(manager).toBeDefined();
    expect(pluginCtx._envRunner).toBe(manager);
  });
});

describe('reloadEnvRunner', () => {
  it('initializes the runner when it is missing', async () => {
    const pluginCtx = ctx();
    await reloadEnvRunner(pluginCtx);
    expect(pluginCtx._envRunner).toBeDefined();
  });

  it('reloads an already initialized runner', async () => {
    const pluginCtx = ctx();
    await initEnvRunner(pluginCtx);
    const reload = vi.mocked(pluginCtx._envRunner!.reload);
    const callsBefore = reload.mock.calls.length;

    await reloadEnvRunner(pluginCtx);

    expect(reload.mock.calls.length).toBe(callsBefore + 1);
  });
});

describe('getEnvRunner', () => {
  it('throws when the runner has not been initialized', () => {
    expect(() => getEnvRunner(ctx())).toThrow('[vercube] Env runner not initialized');
  });

  it('returns the initialized runner manager', () => {
    const runner = { close: () => {} } as NonNullable<VercubePluginContext['_envRunner']>;
    expect(getEnvRunner(ctx({ _envRunner: runner }))).toBe(runner);
  });
});

describe('VERCUBE_ENV', () => {
  it('uses the dedicated environment name', () => {
    expect(VERCUBE_ENV).toBe('vercube');
  });
});
