import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { Controller, createApp, Get, loadVercubeConfig, provideConfig, RuntimeConfig } from '../../src';
import type { ConfigTypes } from '../../src';

@Controller('/provided')
class ProvidedController {
  @Get('/')
  public index(): { ok: boolean } {
    return { ok: true };
  }
}

describe('provideConfig()', () => {
  afterEach(() => {
    provideConfig(undefined);
  });

  it('stands in for the config file, under the overrides and over the defaults', async () => {
    provideConfig({ logLevel: 'error', server: { port: 4321 }, runtime: { region: 'weur' } as never });

    const config = await loadVercubeConfig({ server: { host: '0.0.0.0' } });

    expect(config.logLevel).toBe('error');
    expect(config.server).toMatchObject({ port: 4321, host: '0.0.0.0', runtime: 'node' });
    expect(config.runtime).toEqual({ region: 'weur' });
  });

  it('lets the overrides win', async () => {
    provideConfig({ logLevel: 'error' });

    expect((await loadVercubeConfig({ logLevel: 'warn' })).logLevel).toBe('warn');
  });

  it('is what createApp() uses without options', async () => {
    provideConfig({ requestLogging: false, logLevel: 'error', runtime: { region: 'weur' } as never });

    const app = await createApp({ setup: (instance) => instance.container.bind(ProvidedController) });

    expect(app.container.get(RuntimeConfig).runtimeConfig).toEqual({ region: 'weur' });
    expect((await app.fetch(new Request('http://localhost/provided'))).status).toBe(200);
  });

  it('is ignored when the caller turns the config file off', async () => {
    provideConfig({ server: { port: 4321 } });

    expect((await loadVercubeConfig({}, { configFile: false })).server?.port).toBe(3000);
  });

  it('is ignored when the caller names the directory to read the file from', async () => {
    const cwd = mkdtempSync(join(tmpdir(), 'vercube-provided-'));

    try {
      provideConfig({ server: { port: 4321 } });

      // an empty directory: the defaults, not what was provided
      expect((await loadVercubeConfig({}, { cwd })).server?.port).toBe(3000);
    } finally {
      rmSync(cwd, { recursive: true, force: true });
    }
  });

  it('gets the mode from the NODE_ENV of the moment, set after the framework was imported', async () => {
    const root = mkdtempSync(join(tmpdir(), 'vercube-mode-'));

    try {
      for (const options of [undefined, { configFile: false }, { cwd: root }] as const) {
        provideConfig(options === undefined ? { logLevel: 'error' } : undefined);

        vi.stubEnv('NODE_ENV', 'production');
        expect(await loadVercubeConfig({}, options)).toMatchObject({ production: true, dev: false });

        vi.stubEnv('NODE_ENV', undefined);
        expect(await loadVercubeConfig({}, options)).toMatchObject({ production: false, dev: true });
      }
    } finally {
      vi.unstubAllEnvs();
      rmSync(root, { recursive: true, force: true });
    }
  });

  it('gets the mode from the NODE_ENV of the `.env` file, unless something else decides', async () => {
    const root = mkdtempSync(join(tmpdir(), 'vercube-dotenv-'));
    const load = async (overrides: ConfigTypes.Config = {}): Promise<{ production?: boolean; dev?: boolean }> => {
      const { production, dev } = await loadVercubeConfig(overrides, { cwd: root });

      return { production, dev };
    };

    try {
      writeFileSync(join(root, '.env'), 'NODE_ENV=production');

      // The environment of the process wins over the file. First, as c12 lets
      // a file replace what it once took from a file.
      vi.stubEnv('NODE_ENV', 'development');
      expect(await load()).toEqual({ production: false, dev: true });

      vi.stubEnv('NODE_ENV', undefined);
      expect(await load()).toEqual({ production: true, dev: false });
      expect(await load({ production: false, dev: true })).toEqual({ production: false, dev: true });

      // the configuration names another file, which is read last
      vi.stubEnv('NODE_ENV', undefined);
      rmSync(join(root, '.env'));
      writeFileSync(join(root, '.env.live'), 'NODE_ENV=production');
      writeFileSync(
        join(root, 'vercube.config.mjs'),
        `export default { c12: { dotenv: { cwd: ${JSON.stringify(root)}, fileName: '.env.live' } } };`,
      );
      expect(await load()).toEqual({ production: true, dev: false });

      // what the configuration says wins over both
      vi.stubEnv('NODE_ENV', undefined);
      writeFileSync(join(root, '.env'), 'NODE_ENV=production');
      writeFileSync(join(root, 'vercube.config.mjs'), 'export default { production: false, dev: true };');
      expect(await load()).toEqual({ production: false, dev: true });
    } finally {
      vi.unstubAllEnvs();
      rmSync(root, { recursive: true, force: true });
    }
  });

  it('is no longer used once it is cleared', async () => {
    provideConfig({ runtime: { region: 'weur' } as never });
    provideConfig(undefined);

    const app = await createApp({ cfg: { requestLogging: false, logLevel: 'error' }, configFile: { cwd: tmpdir() } });

    expect(app.container.get(RuntimeConfig).runtimeConfig).toEqual({});
  });
});
