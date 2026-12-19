import { existsSync } from 'node:fs';
import { createRouteTypesWriter, INSPECT_TIMEOUT, inspectEntry, resolveTypegenOutput } from '@vercube/scan';
import { resolve } from 'pathe';
import { ViteErrors } from './Errors/Catalog';
import { VERCUBE_ENV } from './types';
import type { VercubePluginContext } from './types';
import type { ViteBuilder } from 'vite';

/**
 * Production build orchestration for the `buildApp` hook.
 *
 * Builds every other configured environment first (for example a frontend
 * client added by another Vite plugin), then the Vercube server environment:
 * its generated entry is bundled to `dist/index.mjs`, exporting `fetch` and
 * starting a listener when run directly (`node dist/index.mjs`).
 *
 * @param ctx - The shared plugin context.
 * @param builder - Vite's builder, providing access to the configured environments.
 */
export async function buildEnvironments(ctx: VercubePluginContext, builder: ViteBuilder): Promise<void> {
  const server = builder.environments[VERCUBE_ENV];
  if (!server) {
    throw ViteErrors.ENVIRONMENT_NOT_CONFIGURED({ name: VERCUBE_ENV });
  }

  // Build other environments (e.g. a frontend client) before the server. The
  // default `client` environment builds from `index.html`, which Vite resolves
  // implicitly, so it is built whenever an `index.html` is present even though
  // its `rollupOptions.input` is not set explicitly.
  for (const [name, env] of Object.entries(builder.environments)) {
    if (name === VERCUBE_ENV) {
      continue;
    }
    const hasInput = !!env.config.build?.rollupOptions?.input;
    const isClientWithHtml = env.config.consumer === 'client' && existsSync(resolve(ctx.root, 'index.html'));
    if (hasInput || isClientWithHtml) {
      await builder.build(env);
    }
  }

  const output = await builder.build(server);
  await writeRouteTypes(ctx, builder, builtEntry(ctx, server.config.build.outDir, output));
}

/**
 * The file the server build emitted for its entry, wherever the build config
 * put it.
 *
 * @param ctx - The shared plugin context
 * @param outDir - The server environment's output directory
 * @param output - What `builder.build` returned
 * @returns Absolute path of the entry chunk
 */
export function builtEntry(ctx: VercubePluginContext, outDir: string | undefined, output: unknown): string {
  const outputs = (Array.isArray(output) ? output : [output]) as {
    output?: { type: string; isEntry?: boolean; fileName: string }[];
  }[];
  const entry = outputs.flatMap((result) => result?.output ?? []).find((chunk) => chunk.type === 'chunk' && chunk.isEntry);

  return resolve(ctx.root, outDir ?? 'dist', entry?.fileName ?? 'index.mjs');
}

/**
 * Writes the `@vercube/client` route map from the server just built: its entry
 * is run with introspection on, which stops it before it binds a port, even
 * when the build would not listen (a serverless target, `VERCUBE_LISTEN=0`). A
 * failure is reported but does not fail the build.
 *
 * Running the entry executes the application: its top-level code, `setup`,
 * `@Init` hooks. So unless the `typegen` option is set, this only happens for
 * a project that lists `@vercube/client` itself. A project that lists
 * `vercube` has the client too, but did not ask for its code to run during a
 * build; its route map is written in dev.
 */
export async function writeRouteTypes(ctx: VercubePluginContext, builder: ViteBuilder, entry: string): Promise<void> {
  const outFile = resolveTypegenOutput(ctx.root, ctx.pluginConfig.typegen, 'build');
  if (!outFile) {
    return;
  }

  const logger = builder.config.logger;
  try {
    const sections = await inspectEntry(entry, ['routes', 'discovery'], ctx.root, INSPECT_TIMEOUT);
    const write = createRouteTypesWriter({
      root: ctx.root,
      outFile,
      logger: {
        warn: (message) => logger.warn(`[vercube] ${message}`),
        success: (message) => logger.info(`[vercube] ${message}`),
      },
    });
    // an empty map would replace a good one and break every typed call
    if (!Array.isArray(sections.routes?.data)) {
      throw ViteErrors.ROUTES_NOT_REPORTED();
    }
    await write(sections.routes.data as Parameters<typeof write>[0], sections.discovery?.data as Parameters<typeof write>[1]);
  } catch (error) {
    logger.warn(`[vercube] Route types not written: ${(error as Error).message}`);
  }
}
