import { initializeMetadata, initializeMetadataMethod } from '../../Utils/Utils';
import type { ConfigTypes } from '../../Types/ConfigTypes';
import type { MetadataTypes } from '../../Types/MetadataTypes';

/** Metadata key of the choice, in the `meta` of a method and in `__metadata.__meta` of a class. */
const KEY = 'cors';

/**
 * Decides about CORS for one route or one controller, where the `cors`
 * setting decides for the application.
 *
 * `@Cors(false)` sends the responses without CORS headers and leaves a
 * preflight to the application. `@Cors({ ... })` lays its options over those
 * of the `cors` setting, so a route only names what differs. `@Cors()` on its
 * own turns CORS on for a route of an application that has it off, with the
 * defaults: every origin, no credentials.
 *
 * On a method it replaces what the controller declares.
 *
 * @example
 * ```ts
 * @Controller('/widgets')
 * @Cors({ origin: 'https://partner.example.com' })
 * export class WidgetController {
 *   @Get('/')
 *   public list(): Widget[] { ... }
 *
 *   @Post('/internal')
 *   @Cors(false)
 *   public internal(): void { ... }
 * }
 * ```
 *
 * @param {ConfigTypes.CorsOptions | false} [options] - False to opt out, or the options that differ from the application's
 * @returns {Function} A decorator for a method or a class
 */
export function Cors(options: ConfigTypes.CorsOptions | false = {}): Function {
  // one object per decorator application: the policy built from it is cached by identity
  const value = options === false ? false : { ...options };

  return function internalDecorator(target: Function | object, propertyName?: string): void {
    const prototype = (propertyName ? target : (target as Function).prototype) as MetadataTypes.Metadata;
    const ctx = initializeMetadata(prototype);

    if (propertyName) {
      initializeMetadataMethod(prototype, propertyName).meta[KEY] = value;
      return;
    }

    ctx.__meta = { ...ctx.__meta, [KEY]: value };
  };
}

/**
 * What a route declares about CORS: its own choice, or its controller's.
 *
 * @param {unknown} prototype - Controller prototype
 * @param {string} propertyName - Handler method name
 * @returns {ConfigTypes.CorsOptions | false | undefined} False when the route opted out, its options when it set any
 */
export function getRouteCors(prototype: unknown, propertyName: string): ConfigTypes.CorsOptions | false | undefined {
  const ctx = (prototype as Partial<MetadataTypes.Metadata> | undefined)?.__metadata;
  const value = ctx?.__methods?.[propertyName]?.meta?.[KEY] ?? ctx?.__meta?.[KEY];

  if (value === false) {
    return false;
  }

  return typeof value === 'object' && value !== null ? (value as ConfigTypes.CorsOptions) : undefined;
}
