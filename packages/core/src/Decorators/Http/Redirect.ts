import { HTTPStatus } from '../../Types/HttpTypes';
import { initializeMetadata, initializeMetadataMethod, setMetadataAction } from '../../Utils/Utils';
import type { MetadataTypes } from '../../Types/MetadataTypes';

/**
 * Redirects the client to another URL. It may stand above or below the
 * decorator that registers the route.
 *
 * @param {string} location - The location header value.
 * @param {number} [code=301] - The status code.
 * @returns {Function} The decorator function.
 */
export function Redirect(location: string, code: HTTPStatus = 301): Function {
  // Written when the decorator is applied, not when the controller is created:
  // by then a `@Get()` below this one has read the metadata and registered the
  // route.
  return function internalDecorator(target: object, propertyName: string): void {
    const prototype = target as MetadataTypes.Metadata;

    initializeMetadata(prototype);
    const method = initializeMetadataMethod(prototype, propertyName);

    // A ResponseInit rather than a Response, so the status and `Location` are
    // merged into the response built so far and headers set by middlewares and
    // `@SetHeader` survive.
    setMetadataAction(method, {
      static: true,
      handler: () => ({
        status: code,
        headers: { Location: location },
      }),
    });

    // declarative copy, for tools such as the OpenAPI generator
    method.meta.redirect = { location, code };
  };
}
