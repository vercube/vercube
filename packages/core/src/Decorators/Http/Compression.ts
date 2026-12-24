import { initializeMetadata, initializeMetadataMethod } from '../../Utils/Utils';
import type { MetadataTypes } from '../../Types/MetadataTypes';
import type { RouterTypes } from '../../Types/RouterTypes';

/**
 * Decides how the response of one route is compressed, where the
 * `compression` setting decides for the application.
 *
 * `@Compression(false)` sends the response of the route as it is, for a body
 * that must reach the client byte for byte or is not worth the CPU.
 * `@Compression({ streams: true })` compresses the stream a route answers
 * with, which is otherwise left alone.
 *
 * The decorator does not turn compression on: without `compression` in the
 * configuration nothing is compressed. It may stand above or below the one
 * that registers the route.
 *
 * @example
 * ```ts
 * @Get('/export')
 * @Stream({ type: 'application/x-ndjson' })
 * @Compression({ streams: true })
 * public async *export(): AsyncGenerator<Order> {
 *   yield* this.orders.cursor();
 * }
 *
 * @Get('/signed')
 * @Compression(false)
 * public signed(): string {
 *   return this.payload;
 * }
 * ```
 *
 * @param {RouterTypes.RouteCompression | false} [options] - False to opt out, or the route's options.
 * @returns {Function} - The decorator function.
 */
export function Compression(options: RouterTypes.RouteCompression | false = {}): Function {
  const value = options === false ? false : { ...options };

  // Written when the decorator is applied, not when the controller is created:
  // by then a `@Get()` below this one has read the metadata and registered the
  // route.
  return function internalDecorator(target: object, propertyName: string): void {
    const prototype = target as MetadataTypes.Metadata;

    initializeMetadata(prototype);
    initializeMetadataMethod(prototype, propertyName).meta.compression = value;
  };
}
