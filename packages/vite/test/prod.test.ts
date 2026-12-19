import { existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { buildEnvironments, builtEntry, writeRouteTypes } from '../src/prod';
import { VERCUBE_ENV } from '../src/types';
import type { VercubePluginContext } from '../src/types';

function ctx(): VercubePluginContext {
  return {
    pluginConfig: {},
    root: '/abs',
    scanDirs: ['/abs/src'],
    serverEntry: '/abs/node_modules/.vercube/server-entry.mjs',
    dev: false,
    hasClient: false,
    controllers: [],
    routes: [],
    services: [],
  };
}

describe('buildEnvironments', () => {
  it('throws when the Vercube environment is missing', async () => {
    await expect(buildEnvironments(ctx(), { environments: {} } as any)).rejects.toThrow(
      `[vercube] Environment "${VERCUBE_ENV}" is not configured.`,
    );
  });

  it('builds other environments before the Vercube server environment', async () => {
    const build = vi.fn().mockResolvedValue(undefined);
    const clientEnv = {
      config: { consumer: 'client', build: { rollupOptions: { input: { main: 'index.html' } } } },
    };
    const serverEnv = { config: { consumer: 'server', build: { rollupOptions: { input: { index: 'entry.mjs' } } } } };
    const builder = {
      environments: { client: clientEnv, [VERCUBE_ENV]: serverEnv },
      build,
    };

    await buildEnvironments(ctx(), builder as any);

    expect(build).toHaveBeenCalledTimes(2);
    expect(build.mock.calls[0][0]).toBe(clientEnv);
    expect(build.mock.calls[1][0]).toBe(serverEnv);
  });

  it('inspects the entry the server build emitted, wherever it was written', () => {
    const output = {
      output: [
        { type: 'asset', fileName: 'a.css' },
        { type: 'chunk', isEntry: false, fileName: 'x-1.mjs' },
        { type: 'chunk', isEntry: true, fileName: 'server.mjs' },
      ],
    };

    expect(builtEntry(ctx(), '/abs/out', output)).toBe('/abs/out/server.mjs');
    expect(builtEntry(ctx(), 'build', [output])).toBe('/abs/build/server.mjs');
    expect(builtEntry(ctx(), undefined, undefined)).toBe('/abs/dist/index.mjs');
  });
});

describe('writeRouteTypes', () => {
  let root: string;

  const builder = (): any => ({ config: { logger: { warn: vi.fn(), info: vi.fn() } } });
  const ran = (): boolean => existsSync(join(root, 'ran'));
  const routeMap = (): string => join(root, '.vercube/routes.d.ts');

  /** Lists the given packages and writes a built entry that leaves a trace of having run. */
  function project(dependencies: Record<string, string>): string {
    const entry = join(root, 'dist/index.mjs');

    writeFileSync(join(root, 'package.json'), JSON.stringify({ dependencies }));
    mkdirSync(join(root, 'dist'), { recursive: true });
    // answers `VERCUBE_INSPECT` the way core does, with no routes
    writeFileSync(
      entry,
      [
        `import { writeFileSync } from 'node:fs';`,
        `writeFileSync(${JSON.stringify(join(root, 'ran'))}, '');`,
        `writeFileSync(process.env.VERCUBE_INSPECT_OUT, JSON.stringify({ routes: { data: [] } }));`,
        '',
      ].join('\n'),
    );

    return entry;
  }

  beforeEach(() => {
    root = join(tmpdir(), `vercube-vite-prod-${Date.now()}-${Math.random().toString(36).slice(2)}`);
    mkdirSync(root, { recursive: true });
  });

  afterEach(() => {
    rmSync(root, { recursive: true, force: true });
  });

  it('does not run the built server of a project that lists vercube', async () => {
    // it did, before: `vite build` executed the application of every project on
    // vercube (top-level code, `setup`, `@Init` hooks) to write the route map
    const entry = project({ vercube: '1.6.0' });

    await writeRouteTypes({ ...ctx(), root }, builder(), entry);

    expect(ran()).toBe(false);
    expect(existsSync(routeMap())).toBe(false);
  });

  it('runs it for a project that lists @vercube/client itself', async () => {
    const entry = project({ vercube: '1.6.0', '@vercube/client': '1.6.0' });

    await writeRouteTypes({ ...ctx(), root }, builder(), entry);

    expect(ran()).toBe(true);
    expect(readFileSync(routeMap(), 'utf8')).toContain(`import type { RouteDef } from '@vercube/client';`);
  });

  it('runs it for a project on vercube that sets the typegen option', async () => {
    const entry = project({ vercube: '1.6.0' });

    await writeRouteTypes({ ...ctx(), root, pluginConfig: { typegen: true } }, builder(), entry);

    expect(ran()).toBe(true);
    expect(readFileSync(routeMap(), 'utf8')).toContain(`import type { RouteDef } from 'vercube/client';`);
  });

  it('stays off with typegen: false, also for a project with the client', async () => {
    const entry = project({ '@vercube/client': '1.6.0' });

    await writeRouteTypes({ ...ctx(), root, pluginConfig: { typegen: false } }, builder(), entry);

    expect(ran()).toBe(false);
  });
});
