import { mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const scanProject = vi.hoisted(() => vi.fn().mockResolvedValue(undefined));
const watchHandlers = vi.hoisted(() => new Map<string, (...args: unknown[]) => void>());
const watcherClose = vi.hoisted(() => vi.fn());

vi.mock('chokidar', () => ({
  watch: vi.fn(() => ({
    on: vi.fn((event: string, cb: (...args: unknown[]) => void) => {
      watchHandlers.set(event, cb);
      return { on: vi.fn(), close: watcherClose };
    }),
    close: watcherClose,
  })),
}));
vi.mock('srvx/node', () => ({
  NodeRequest: class {
    constructor(_opts: unknown) {}
  },
  sendNodeResponse: vi.fn().mockResolvedValue(undefined),
}));
vi.mock('env-runner/vite', () => ({
  createViteHotChannel: vi.fn(() => ({})),
}));
vi.mock('../src/context', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../src/context')>();
  return { ...actual, scanProject };
});
vi.mock('vite', async (importOriginal) => {
  const actual = await importOriginal<typeof import('vite')>();
  return {
    ...actual,
    DevEnvironment: class {
      name: string;
      config: unknown;
      constructor(name: string, config: unknown) {
        this.name = name;
        this.config = config;
      }
      async init() {}
    },
  };
});

import { configureViteDevServer, createFetchableDevEnvironment, FetchableDevEnvironment, watchRouteTypes } from '../src/dev';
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
    middlewares: [],
    routes: [
      { route: '/api/hello', method: 'GET', import: '', importClassName: 'HelloController', fullPath: '', path: '', params: [] },
    ],
    services: [],
    ...overrides,
  };
}

describe('FetchableDevEnvironment', () => {
  it('dispatches fetch requests into the worker and announces its entry on init', async () => {
    const fetch = vi.fn().mockResolvedValue(new Response('ok'));
    const init = vi.fn();
    const sendMessage = vi.fn();
    const devServer = { fetch, init, sendMessage, onMessage: vi.fn(), offMessage: vi.fn() };

    const env = createFetchableDevEnvironment(VERCUBE_ENV, {} as any, devServer, '/entry.mjs');
    await env.dispatchFetch(new Request('http://localhost/api/hello'));
    await env.init();

    expect(fetch).toHaveBeenCalledOnce();
    expect(init).toHaveBeenCalledOnce();
    expect(sendMessage).toHaveBeenCalledWith({
      type: 'custom',
      event: 'vercube:vite-env',
      data: { name: VERCUBE_ENV, entry: '/entry.mjs' },
    });
    expect(env).toBeInstanceOf(FetchableDevEnvironment);
  });
});

describe('configureViteDevServer', () => {
  let middleware: (req: { url?: string }, res: Record<string, unknown>, next: (error?: unknown) => void) => Promise<void>;
  let upgradeHandler: (req: { headers: Record<string, string | string[] | undefined> }, socket: unknown, head: unknown) => void;
  let closeHandler: () => void;
  let dispatchFetch: ReturnType<typeof vi.fn>;
  let envRunnerClose: ReturnType<typeof vi.fn>;
  let envRunnerUpgrade: ReturnType<typeof vi.fn>;

  beforeEach(() => {
    vi.clearAllMocks();
    dispatchFetch = vi.fn().mockResolvedValue(new Response('ok', { status: 200 }));
    envRunnerClose = vi.fn();
    envRunnerUpgrade = vi.fn();

    const httpServer = {
      once: vi.fn((event: string, cb: () => void) => {
        if (event === 'close') closeHandler = cb;
      }),
      on: vi.fn((event: string, cb: typeof upgradeHandler) => {
        if (event === 'upgrade') upgradeHandler = cb;
      }),
    };

    const env = {
      dispatchFetch,
      moduleGraph: { invalidateAll: vi.fn() },
      hot: { send: vi.fn() },
    };

    watchHandlers.clear();
    watcherClose.mockClear();

    configureViteDevServer(ctx({ _envRunner: { close: envRunnerClose, upgrade: envRunnerUpgrade } as any }), {
      environments: { [VERCUBE_ENV]: env },
      middlewares: {
        use: vi.fn((fn) => {
          middleware = fn;
        }),
      },
      httpServer,
    } as any);
  });

  afterEach(() => {
    vi.useRealTimers();
  });

  it('forwards only matching API routes to the worker', async () => {
    const next = vi.fn();
    const res = { writableEnded: false, headersSent: false, writeHead: vi.fn(), end: vi.fn() };

    await middleware({ url: '/api/hello' }, res, next);
    expect(dispatchFetch).toHaveBeenCalledOnce();
    expect(next).not.toHaveBeenCalled();

    dispatchFetch.mockClear();
    await middleware({ url: '/' }, res, next);
    expect(dispatchFetch).not.toHaveBeenCalled();
    expect(next).toHaveBeenCalledOnce();
  });

  it('matches routes with params and trailing slashes', async () => {
    const next = vi.fn();
    const res = { writableEnded: false, headersSent: false, writeHead: vi.fn(), end: vi.fn() };
    const pluginCtx = ctx({
      routes: [
        {
          route: '/api/users/:id',
          method: 'GET',
          import: '',
          importClassName: 'UserController',
          fullPath: '',
          path: '',
          params: ['id'],
        },
      ],
    });

    await configureViteDevServer(pluginCtx, {
      environments: { [VERCUBE_ENV]: { dispatchFetch, moduleGraph: { invalidateAll: vi.fn() }, hot: { send: vi.fn() } } },
      middlewares: {
        use: vi.fn((fn) => {
          middleware = fn;
        }),
      },
      httpServer: { once: vi.fn(), on: vi.fn() },
    } as any);

    await middleware({ url: '/api/users/42/' }, res, next);
    expect(dispatchFetch).toHaveBeenCalledOnce();
  });

  it('passes middleware errors to next', async () => {
    dispatchFetch.mockRejectedValueOnce(new Error('boom'));
    const next = vi.fn();
    const res = { writableEnded: false, headersSent: false };

    await middleware({ url: '/api/hello' }, res, next);
    expect(next).toHaveBeenCalledWith(expect.any(Error));
  });

  it('forwards websocket upgrades except Vite HMR sockets', () => {
    const socket = {};
    const head = Buffer.from('');

    upgradeHandler({ headers: { 'sec-websocket-protocol': 'vite-hmr' } }, socket, head);
    expect(envRunnerUpgrade).not.toHaveBeenCalled();

    upgradeHandler({ headers: {} }, socket, head);
    expect(envRunnerUpgrade).toHaveBeenCalledWith({ node: { req: expect.any(Object), socket, head } });
  });

  it('re-scans on file add/remove and closes watchers with the HTTP server', async () => {
    vi.useFakeTimers();
    const reload = watchHandlers.get('all')!;

    reload('add', '/abs/src/NewController.ts');
    await vi.advanceTimersByTimeAsync(60);
    expect(scanProject).toHaveBeenCalled();

    closeHandler();
    expect(watcherClose).toHaveBeenCalled();
    expect(envRunnerClose).toHaveBeenCalled();
  });

  it('ignores file watch events that do not add or remove files', async () => {
    vi.useFakeTimers();
    const reload = watchHandlers.get('all')!;

    reload('change', '/abs/src/File.ts');
    await vi.advanceTimersByTimeAsync(60);

    expect(scanProject).not.toHaveBeenCalled();
  });

  it('coalesces rapid file watch events into a single rescan', async () => {
    vi.useFakeTimers();
    const reload = watchHandlers.get('all')!;

    reload('add', '/abs/src/A.ts');
    reload('add', '/abs/src/B.ts');
    await vi.advanceTimersByTimeAsync(60);

    expect(scanProject).toHaveBeenCalledOnce();
  });

  it('skips sendNodeResponse when the socket was already handled', async () => {
    const { sendNodeResponse } = await import('srvx/node');
    const next = vi.fn();

    await middleware({ url: '/api/hello' }, { writableEnded: true, headersSent: false }, next);
    await middleware({ url: '/api/hello' }, { writableEnded: false, headersSent: true }, next);

    expect(sendNodeResponse).not.toHaveBeenCalled();
  });

  it('deduplicates duplicate route paths when building the matcher', async () => {
    const next = vi.fn();
    const res = { writableEnded: false, headersSent: false, writeHead: vi.fn(), end: vi.fn() };
    const pluginCtx = ctx({
      routes: [
        {
          route: '/api/hello',
          method: 'GET',
          import: '',
          importClassName: 'HelloController',
          fullPath: '',
          path: '',
          params: [],
        },
        {
          route: '/api/hello',
          method: 'POST',
          import: '',
          importClassName: 'HelloController',
          fullPath: '',
          path: '',
          params: [],
        },
      ],
    });

    await configureViteDevServer(pluginCtx, {
      environments: { [VERCUBE_ENV]: { dispatchFetch, moduleGraph: { invalidateAll: vi.fn() }, hot: { send: vi.fn() } } },
      middlewares: {
        use: vi.fn((fn) => {
          middleware = fn;
        }),
      },
      httpServer: { once: vi.fn(), on: vi.fn() },
    } as any);

    await middleware({ url: '/api/hello' }, res, next);
    expect(dispatchFetch).toHaveBeenCalledOnce();
  });
});

describe('watchRouteTypes', () => {
  let root: string;

  /** The plugin context of a project that lists the given packages, and what the worker would be asked to report to. */
  function project(dependencies: Record<string, string>, typegen?: boolean) {
    const onMessage = vi.fn();

    writeFileSync(join(root, 'package.json'), JSON.stringify({ dependencies }));

    const context = ctx({ root, pluginConfig: { typegen }, _envRunner: { onMessage } as any });

    watchRouteTypes(context, { config: { logger: { warn: vi.fn(), info: vi.fn() } } } as any);

    return { onMessage };
  }

  beforeEach(() => {
    root = join(tmpdir(), `vercube-vite-dev-${Date.now()}-${Math.random().toString(36).slice(2)}`);
    mkdirSync(join(root, 'src'), { recursive: true });
    writeFileSync(join(root, 'src/HelloController.ts'), `@Controller('/api/hello') export class HelloController {}`);
  });

  afterEach(() => {
    rmSync(root, { recursive: true, force: true });
  });

  it('writes the route map of a project that lists vercube: in dev the application runs anyway', async () => {
    const { onMessage } = project({ vercube: '1.6.0' });

    expect(onMessage).toHaveBeenCalledTimes(1);

    onMessage.mock.calls[0][0]({
      type: 'vercube:routes',
      routes: [
        { id: 'GET /api/hello', method: 'GET', path: '/api/hello', controller: 'HelloController', handler: 'hello', args: [] },
      ],
      discovery: null,
    });

    await vi.waitFor(() =>
      expect(readFileSync(join(root, '.vercube/routes.d.ts'), 'utf8')).toContain(
        `import type { RouteDef } from 'vercube/client';`,
      ),
    );
  });

  it('listens for the routes of a project that lists @vercube/client', () => {
    expect(project({ '@vercube/core': '1.6.0', '@vercube/client': '1.6.0' }).onMessage).toHaveBeenCalledTimes(1);
  });

  it('stays off without the client, and with typegen: false', () => {
    expect(project({ '@vercube/core': '1.6.0' }).onMessage).not.toHaveBeenCalled();
    expect(project({ vercube: '1.6.0' }, false).onMessage).not.toHaveBeenCalled();
  });
});
