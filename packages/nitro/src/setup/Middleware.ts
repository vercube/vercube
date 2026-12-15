import { resolveImportSource } from '@vercube/scan';
import { ignorePatterns, scanFiles } from '../_internal/scan';
import { MIDDLEWARE_IMPORT_SOURCE, transformMiddleware, type MiddlewareInfo } from '../build/Middleware';
import type { Nitro } from 'nitro/types';

/**
 * Gets the transformed middleware from the middleware directory.
 */
export async function getTransformedMiddlewares(nitro: Nitro): Promise<MiddlewareInfo[]> {
  return (await scanMiddlewares(nitro)).map((middleware) => ({
    ...middleware,
    import: resolveImportSource(middleware.import, MIDDLEWARE_IMPORT_SOURCE, middleware.fullPath),
  }));
}

/**
 * Scans the middleware directory for classes extending `BaseMiddleware` and
 * excludes their files from Nitro's native middleware handling.
 */
export async function scanMiddlewares(nitro: Nitro): Promise<MiddlewareInfo[]> {
  const files = await scanFiles(nitro, 'middleware');
  const middlewares = await Promise.all(files.map((file) => transformMiddleware(file))).then((r) => r.flat());

  // Only the files of middleware classes, so Nitro does not register them as
  // H3 middleware. A plain Nitro middleware in the same directory stays with Nitro.
  nitro.options.ignore = [...new Set([...(nitro.options.ignore ?? []), ...ignorePatterns(nitro, middlewares)])];

  return middlewares;
}
