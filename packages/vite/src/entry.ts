import { mkdirSync, renameSync, writeFileSync } from 'node:fs';
import { dirname, join, relative } from 'pathe';
import type { VercubePluginContext } from './types';

/**
 * Generates the source of the server entry module.
 *
 * The module creates a Vercube app (with the plugin's `appConfig`, if any),
 * binds every auto-discovered controller and service into its DI container,
 * runs the optional setup file, flushes the container queue (which registers
 * routes via decorator initialization), and exports the app's `fetch` handler.
 * Imports and binds are deduplicated by class name.
 *
 * The entry is written to a real file rather than served as a `\0`-virtual
 * module: Vite resolves bare imports from virtual modules inconsistently with
 * those from project files, which would load framework packages twice and break
 * Vercube's class-reference DI tokens. A real on-disk module resolves its
 * imports the same way the controllers do, keeping a single instance of each.
 *
 * For the same reason core is imported by a bare specifier the project itself
 * can resolve ({@link VercubePluginContext.coreModule}), never by a path the
 * plugin resolved: `@vercube/core` where the project depends on it, and
 * `vercube/core` where it installs the framework as `vercube`, in which case a
 * strict layout (pnpm) leaves `@vercube/core` out of the project's reach. The
 * entry then reaches core by the route the controllers take, through the
 * project's own `node_modules`.
 *
 * @param ctx - The plugin context holding discovered controllers/services.
 * @returns The generated module source.
 */
export function generateServerEntry(ctx: VercubePluginContext): string {
  const discovered = [...ctx.controllers, ...ctx.services];

  // Deduplicate import statements and bindings by class name.
  const imports = new Map<string, string>();
  for (const entry of discovered) {
    if (!imports.has(entry.importClassName)) {
      imports.set(entry.importClassName, entry.import);
    }
  }

  const core = ctx.coreModule ?? '@vercube/core';
  const lines: string[] = [
    ctx.hasClient
      ? `import { createApp, HttpServer, serveStaticFiles, shouldListen } from '${core}';`
      : `import { createApp } from '${core}';`,
  ];

  if (ctx.hasClient) {
    lines.push(`import { fileURLToPath } from 'node:url';`);
  }
  if (ctx.setupFile) {
    lines.push(`import __vercubeSetup__ from ${JSON.stringify(ctx.setupFile)};`);
  }

  lines.push(...imports.values(), '');

  // The setup hook runs before the app initializes - early enough to register
  // plugins (`app.addPlugin`), mount storage, or bind interface→implementation
  // tokens that auto-discovery can't infer. It also wires the production static
  // server (see below). Auto-discovered controllers/services are bound
  // afterwards; flushing the queue then registers their routes via decorators.
  const setupBody: string[] = [];
  if (ctx.setupFile) {
    setupBody.push('  await __vercubeSetup__(app);');
  }
  if (ctx.hasClient) {
    // Plugins must be registered before `app.init()` wires the srvx server.
    setupBody.push(
      '  if (shouldListen()) {',
      "    const dir = fileURLToPath(new URL('./public', import.meta.url));",
      '    app.container.get(HttpServer).addPlugin(serveStaticFiles(dir));',
      '  }',
    );
  }

  const cfg = ctx.pluginConfig.appConfig ? `cfg: ${JSON.stringify(ctx.pluginConfig.appConfig)}` : undefined;
  if (setupBody.length > 0) {
    lines.push(`const app = await createApp({ ${cfg ? `${cfg}, ` : ''}setup: async (app) => {`, ...setupBody, '} });', '');
  } else if (cfg) {
    lines.push(`const app = await createApp({ ${cfg} });`, '');
  } else {
    lines.push('const app = await createApp();', '');
  }

  lines.push(...[...imports.keys()].map((name) => `app.container.bind(${name});`), '');

  lines.push('app.container.flushQueue();', '');
  // `node dist/index.mjs` (or PM2, which imports the file) starts listening. In
  // dev the worker imports this module with `VERCUBE_LISTEN=0`, so `listen()`
  // binds nothing and only the exported `fetch` is used.
  if (ctx.hasClient) {
    lines.push(
      'if (shouldListen()) {',
      "  const dir = fileURLToPath(new URL('./public', import.meta.url));",
      '  app.container.get(HttpServer).enableSpaFallback(dir);',
      '  await app.listen();',
      '}',
      '',
    );
  } else {
    lines.push('await app.listen();', '');
  }
  lines.push('export const fetch = app.fetch.bind(app);', '');
  // Read by the dev worker to report routes for the `@vercube/client` route map.
  lines.push('export const inspect = (id) => app.inspect(id);', '');
  // WebSocket upgrades in dev: the worker forwards raw Node upgrade events here.
  // `@vercube/ws` installs the handler on `globalThis` when its plugin is used;
  // otherwise this is a no-op.
  lines.push('export const handleUpgrade = (req, socket, head) => globalThis.__vercube_ws_upgrade__?.(req, socket, head);', '');

  return lines.join('\n');
}

/**
 * Writes the generated server entry to {@link VercubePluginContext.serverEntry},
 * creating the parent directory if needed.
 *
 * @param ctx - The plugin context.
 */
export function writeServerEntry(ctx: VercubePluginContext): void {
  mkdirSync(dirname(ctx.serverEntry), { recursive: true });
  writeFileAtomic(ctx.serverEntry, generateServerEntry(ctx));
  writeDiscoveryManifest(ctx);
}

/**
 * Writes a file through a temporary sibling that is renamed into place, so a
 * reader never observes it truncated. The worker can re-import the entry while a
 * rescan is rewriting it, when files are edited in quick succession.
 *
 * @param path - The destination path.
 * @param content - The file content.
 */
function writeFileAtomic(path: string, content: string): void {
  const tmp = `${path}.${process.pid}.tmp`;
  writeFileSync(tmp, content, 'utf8');
  renameSync(tmp, path);
}

/**
 * Writes what the scanner found as JSON, next to the generated server entry.
 *
 * The server entry is executable code keyed only by class name: it discards the
 * file each class came from, the routes read out of the source and the HTTP
 * methods. That information exists at build time and is exactly what a runtime
 * inspector cannot recover, so it is persisted here and picked up by core's
 * `discovery` introspection section.
 *
 * @param ctx - The plugin context holding the discovery result.
 */
export function writeDiscoveryManifest(ctx: VercubePluginContext): void {
  // `path` on a scanned entry is relative to the scan directory (`src/server`),
  // the manifest promises paths relative to the project root
  const fromRoot = (entry: { path: string; fullPath: string }): string =>
    entry.fullPath ? relative(ctx.root, entry.fullPath) : entry.path;
  const manifest = {
    root: ctx.root,
    generatedAt: new Date().toISOString(),
    controllers: ctx.controllers.map((entry) => ({ name: entry.importClassName, path: fromRoot(entry) })),
    services: ctx.services.map((entry) => ({ name: entry.importClassName, path: fromRoot(entry) })),
    middlewares: (ctx.middlewares ?? []).map((entry) => ({ name: entry.importClassName, path: fromRoot(entry) })),
    routes: ctx.routes.map((route) => ({
      method: route.method,
      path: route.route,
      controller: route.importClassName,
      file: fromRoot(route),
    })),
  };

  writeFileAtomic(join(dirname(ctx.serverEntry), 'discovery.json'), `${JSON.stringify(manifest, null, 2)}\n`);
}
