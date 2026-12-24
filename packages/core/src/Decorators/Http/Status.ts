import { HTTPStatus } from '../../Types/HttpTypes';
import { initializeMetadata, initializeMetadataMethod, setMetadataAction } from '../../Utils/Utils';
import type { MetadataTypes } from '../../Types/MetadataTypes';

/**
 * Sets the status of the response of a route. It may stand above or below the
 * decorator that registers the route.
 *
 * @param {number} code - The status value.
 * @returns {Function} The decorator function.
 */
export function Status(code: HTTPStatus): Function {
  // Written when the decorator is applied, not when the controller is created:
  // by then a `@Get()` below this one has read the metadata and registered the
  // route.
  return function internalDecorator(target: object, propertyName: string): void {
    const prototype = target as MetadataTypes.Metadata;

    initializeMetadata(prototype);
    const method = initializeMetadataMethod(prototype, propertyName);

    setMetadataAction(method, {
      static: true,
      handler: () => ({
        status: code,
      }),
    });

    // declarative copy, for tools such as the OpenAPI generator
    method.meta.status = code;
  };
}
