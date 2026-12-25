import { initializeMetadata, initializeMetadataMethod, setMetadataAction } from '../../Utils/Utils';
import type { MetadataTypes } from '../../Types/MetadataTypes';

/**
 * Sets a header on the response of a route. It may stand above or below the
 * decorator that registers the route.
 *
 * @param {string} key - The header key.
 * @param {string} value - The header value.
 * @returns {Function} The decorator function.
 */
export function SetHeader(key: string, value: string): Function {
  // Written when the decorator is applied, not when the controller is created:
  // by then a `@Get()` below this one has read the metadata and registered the
  // route.
  return function internalDecorator(target: object, propertyName: string): void {
    const prototype = target as MetadataTypes.Metadata;

    initializeMetadata(prototype);
    const method = initializeMetadataMethod(prototype, propertyName);

    setMetadataAction(method, {
      static: true,
      handler: (req: Request, res: Response) => {
        res.headers.delete(key);
        res.headers.append(key, value);
        return res;
      },
    });

    // declarative copy, for tools such as the OpenAPI generator
    method.meta.headers = {
      ...(method.meta.headers as Record<string, string> | undefined),
      [key]: value,
    };
  };
}
