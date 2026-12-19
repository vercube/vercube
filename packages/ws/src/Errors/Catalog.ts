import { BadRequestError } from '@vercube/core';
import { defineErrorCatalog } from '@vercube/di';

/**
 * The errors of `@vercube/ws`.
 */
export const WsErrors = defineErrorCatalog('VERCUBE_WS', {
  SCHEMA_WITHOUT_VALIDATION_PROVIDER: {
    message: ({ event, namespace }: { event: string; namespace: string }) =>
      `Message handler for event "${event}" in namespace "${namespace}" has a validationSchema, but no ValidationProvider is registered.`,
    why: 'A `@Message()` handler declares a `validationSchema`, and the container has no `ValidationProvider` to check messages with. `createApp()` binds one, so the container was built by hand or the binding was removed. Every message of the event would be dropped, so the application fails at boot instead.',
    fix: 'Bind a provider before the controllers are registered: `container.bind(ValidationProvider, StandardSchemaValidationProvider)`, both from `@vercube/core`. Or remove `validationSchema` from the `@Message()` options.',
  },
  VALIDATION_PROVIDER_MISSING: {
    message: 'ValidationProvider is not registered',
    why: 'A message arrived for a handler that has a `validationSchema`, and the websocket service has no `ValidationProvider` to check it with. The message is not handled.',
    fix: 'Bind a provider in the container the websocket service is resolved from: `container.bind(ValidationProvider, StandardSchemaValidationProvider)`, both from `@vercube/core`.',
  },
  MESSAGE_INVALID: {
    // the parameter is only there to hand the issues to the error
    message: (_params: { issues: unknown }) => 'Websocket message validation error',
    why: 'The `data` of a websocket message does not match the `validationSchema` of the `@Message()` handler for its event. The peer receives an `error` frame with the issues.',
    fix: 'Send `data` that matches the schema of the event. The `issues` of the `error` frame name each field that failed.',
    create: (message, { issues }) => new BadRequestError(message, issues),
  },
  SERVICE_NOT_INITIALIZED: {
    message: 'WebsocketService is not initialized. Did you add the WebsocketPlugin?',
    why: 'The `crossws` hooks of the `WebsocketService` were read before the service was initialized. `WebsocketPlugin` initializes it when the application starts, so the plugin is missing or the hooks were read too early.',
    fix: 'Register the plugin with `app.addPlugin(WebsocketPlugin)` and read `hooks` after the application has initialized.',
  },
  REDIS_ADAPTER_NOT_INITIALIZED: {
    message: 'RedisWebsocketAdapter::not initialized',
    why: 'The Redis adapter was asked to publish, subscribe or unsubscribe before `init()` opened its connections, or after `close()` released them. `WebsocketPlugin` calls `init()` for the adapter it is given, so the adapter was used on its own or before the application started.',
    fix: 'Pass the adapter to the plugin with `app.addPlugin(WebsocketPlugin, { adapter: new RedisWebsocketAdapter() })`, or call `init()` before `publish()` and `subscribe()`.',
  },
  REDIS_ADAPTER_INSTANCE_ID_TOO_LONG: {
    message: 'RedisWebsocketAdapter::instance id is too long',
    why: 'A message is sent to Redis with a header that holds the id of the instance, and the length of that header is stored in 16 bits. The id does not fit.',
    fix: 'Use an instance id whose header is at most 65535 bytes. The id the websocket service generates is always short enough.',
  },
});
