import { SchemaBodyResolver } from '../Resolvers/SchemaBodyResolver';
import { SchemaDefaultsResolver } from '../Resolvers/SchemaDefaultsResolver';
import { SchemaCookieResolver, SchemaHeaderResolver, SchemaQueryParamResolver } from '../Resolvers/SchemaNamedArgsResolver';
import { SchemaPathParamsResolver } from '../Resolvers/SchemaPathParamsResolver';
import { SchemaQueryParamsResolver } from '../Resolvers/SchemaQueryParamsResolver';
import { toOpenApiPaths } from './OpenApiPath';
import type { RouteContext } from '../Resolvers/SchemaDefaultsResolver';
import type { SchemaWarn } from './StandardSchema';
import type { RouteConfig } from '@asteasolutions/zod-to-openapi';
import type { DeepPartial, MetadataTypes } from '@vercube/core';

/**
 * Options accepted by `@Schema`: everything in a route config except what
 * the route decorator already defines. `responses` defaults to what
 * `@Status`, `@Redirect`, `@SetHeader` and `@Sse` declare.
 */
export type SchemaRouteOptions = Omit<RouteConfig, 'method' | 'path' | 'responses'> & {
  responses?: RouteConfig['responses'];
};

/**
 * Builds the OpenAPI route configs for a controller method: one, or for a route
 * with an optional parameter one per path it is documented as. The first has
 * every parameter; the others get its `operationId` with a number, as the id
 * is unique in a document.
 *
 * @param metadata - The metadata of the method.
 * @param options - Options passed to `@Schema`.
 * @param warn - Reports a validation schema that cannot be documented.
 * @param controllerPath - Path the controller is served at in this application, when it is known.
 * @param context - What the registry knows about the route, used for derived defaults.
 * @returns The route configs, none when the method has no route decorator.
 */
export function createRouteConfigs(
  metadata: MetadataTypes.Method | undefined,
  options: SchemaRouteOptions,
  warn?: SchemaWarn,
  controllerPath?: string,
  context?: RouteContext,
): RouteConfig[] {
  // OpenAPI 3.0 path items have no `connect` operation
  if (!metadata?.method || !metadata.url || metadata.method.toUpperCase() === 'CONNECT') {
    return [];
  }

  // The metadata only knows the path `@Controller()` declares; an application
  // may serve the controller elsewhere with `setControllerPath()`.
  const url =
    controllerPath !== undefined && metadata.path !== undefined
      ? `${controllerPath.replace(/\/$/, '')}/${metadata.path.replace(/^\//, '')}`
      : metadata.url;

  return toOpenApiPaths(url).map((openApiPath, index) => {
    const schema: DeepPartial<RouteConfig> = {
      method: metadata.method!.toLowerCase() as any,
      path: openApiPath.path,
      ...(options as any),
      // `responses` is required by OpenAPI, derived from the route when `@Schema` has none
      responses: options?.responses ?? { 200: { description: 'OK' } },
    };
    // the paths share their schemas, so what cannot be documented is reported once
    const report = index === 0 ? warn : undefined;

    if (context) {
      SchemaDefaultsResolver(metadata, (options ?? {}) as Partial<RouteConfig>, schema, context);
    }

    if (index > 0 && schema.operationId) {
      schema.operationId = `${schema.operationId}_${index + 1}`;
    }

    SchemaPathParamsResolver(openApiPath, metadata, schema);
    SchemaBodyResolver(metadata, schema, report);
    SchemaQueryParamsResolver(metadata, schema, report);
    SchemaQueryParamResolver(metadata, schema, report);
    SchemaHeaderResolver(metadata, schema, report);
    SchemaCookieResolver(metadata, schema, report);

    return schema as RouteConfig;
  });
}
