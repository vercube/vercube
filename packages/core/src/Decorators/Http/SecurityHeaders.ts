import { initializeMetadata, initializeMetadataMethod } from '../../Utils/Utils';
import type { ConfigTypes } from '../../Types/ConfigTypes';
import type { MetadataTypes } from '../../Types/MetadataTypes';

/** Metadata key of the choice, in the `meta` of a method and in `__metadata.__meta` of a class. */
const KEY = 'securityHeaders';

/**
 * Decides about the security headers of one route or one controller, where
 * the `securityHeaders` setting decides for the application.
 *
 * `@SecurityHeaders(false)` sends the responses without them.
 * `@SecurityHeaders({ ... })` lays its options over those of the setting, so a
 * route only names what differs. `@SecurityHeaders()` on its own turns the
 * defaults on for a route of an application that has the setting off, except
 * `Strict-Transport-Security`: it covers the whole host, so such a route has
 * to name it.
 *
 * On a method it replaces what the controller declares.
 *
 * @example
 * ```ts
 * @Controller('/embed')
 * export class EmbedController {
 *   // shown in a frame on the pages of customers
 *   @Get('/widget')
 *   @SecurityHeaders({ frameOptions: false, contentSecurityPolicy: { 'frame-ancestors': ['https://*.example.com'] } })
 *   public widget(): Response { ... }
 * }
 * ```
 *
 * @param {ConfigTypes.SecurityHeadersOptions | false} [options] - False to opt out, or the options that differ from the application's
 * @returns {Function} A decorator for a method or a class
 */
export function SecurityHeaders(options: ConfigTypes.SecurityHeadersOptions | false = {}): Function {
  // one object per decorator application: the headers built from it are cached by identity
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
 * What a route declares about its security headers: its own choice, or its
 * controller's.
 *
 * @param {unknown} prototype - Controller prototype
 * @param {string} propertyName - Handler method name
 * @returns {ConfigTypes.SecurityHeadersOptions | false | undefined} False when the route opted out, its options when it set any
 */
export function getRouteSecurityHeaders(
  prototype: unknown,
  propertyName: string,
): ConfigTypes.SecurityHeadersOptions | false | undefined {
  const ctx = (prototype as Partial<MetadataTypes.Metadata> | undefined)?.__metadata;
  const value = ctx?.__methods?.[propertyName]?.meta?.[KEY] ?? ctx?.__meta?.[KEY];

  if (value === false) {
    return false;
  }

  return typeof value === 'object' && value !== null ? (value as ConfigTypes.SecurityHeadersOptions) : undefined;
}
