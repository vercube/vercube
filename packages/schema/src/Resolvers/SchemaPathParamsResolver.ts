import { z } from 'zod';
import { isOpenApiZod, toOpenApiSchema } from '../Utils/StandardSchema';
import type { OpenApiPath } from '../Utils/OpenApiPath';
import type { RouteConfig } from '@asteasolutions/zod-to-openapi';
import type { DeepPartial, MetadataTypes } from '@vercube/core';

/**
 * Declares path parameters for the given route schema.
 *
 * OpenAPI requires every `{name}` in the path to have a matching `in: path`
 * parameter. A parameter read by `@Param({ name, validationSchema })` is
 * documented with that schema, converted through its JSON Schema converter
 * when it is not classic zod. Anything else is documented as a
 * string, which is what the router passes to `@Param`. A `request.params`
 * schema set explicitly in `@Schema` takes precedence, without the parameters
 * this path goes without.
 *
 * @param openApiPath - The path being documented.
 * @param metadata - The metadata of the method.
 * @param schema - The schema to resolve the path params for.
 * @returns void
 */
export function SchemaPathParamsResolver(
  openApiPath: Pick<OpenApiPath, 'params' | 'absent' | 'patterns'>,
  metadata: MetadataTypes.Method,
  schema: DeepPartial<RouteConfig>,
): void {
  const { params, absent, patterns } = openApiPath;
  const explicit = schema.request?.params as z.ZodObject | undefined;

  if (explicit) {
    // `/pages/:id?` is documented as `/pages` too, which has no `id`
    if (absent.length > 0 && explicit.shape) {
      const present = Object.entries(explicit.shape).filter(([name]) => !absent.includes(name));

      schema.request = { ...schema.request, params: z.object(Object.fromEntries(present)) as any };
    }

    return;
  }

  if (params.length === 0) {
    return;
  }

  const validated = new Map<unknown, z.ZodType>();

  for (const arg of metadata.args) {
    if (arg.type !== 'param' || !arg.validationSchema) {
      continue;
    }

    const documented = isOpenApiZod(arg.validationSchema) ? arg.validationSchema : toOpenApiSchema(arg.validationSchema);

    if (documented) {
      // a path param is required in OpenAPI, even when the schema is optional
      // or has a default, which zod-to-openapi documents as optional
      validated.set(arg.data?.name, documented.openapi({ param: { required: true } }));
    }
  }

  schema.request = {
    ...schema.request,
    params: z.object(
      Object.fromEntries(
        params.map((name) => {
          const documented =
            validated.get(name) ??
            // `:id(\d+)` only matches what its expression does
            z.string().openapi({ param: { required: true }, ...(patterns[name] ? { pattern: patterns[name] } : {}) });

          return [name, documented];
        }),
      ),
    ) as any,
  };
}
