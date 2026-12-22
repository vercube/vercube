// Common modules
export * from './Common/App';
export * from './Common/CreateApp';
export * from './Common/ServeStatic';

// Config
export * from './Config/Config';
export type { LoadVercubeConfigOptions } from './Config/Loader';
export { loadVercubeConfig, provideConfig } from './Config/Loader';

// Http decorators
export * from './Decorators/Http/Body';
export * from './Decorators/Http/Connect';
export * from './Decorators/Http/Controller';
export * from './Decorators/Http/Cookie';
export * from './Decorators/Http/Delete';
export * from './Decorators/Http/Get';
export * from './Decorators/Http/Head';
export * from './Decorators/Http/Header';
export * from './Decorators/Http/Headers';
export * from './Decorators/Http/Options';
export * from './Decorators/Http/Param';
export * from './Decorators/Http/Patch';
export * from './Decorators/Http/Post';
export * from './Decorators/Http/Put';
export * from './Decorators/Http/QueryParam';
export * from './Decorators/Http/QueryParams';
export * from './Decorators/Http/Request';
export * from './Decorators/Http/Response';
export * from './Decorators/Http/Trace';
export * from './Decorators/Http/SetHeader';
export * from './Decorators/Http/Status';
export * from './Decorators/Http/Redirect';
export * from './Decorators/Http/Middleware';
export * from './Decorators/Http/MultipartFormData';
export * from './Decorators/Http/Sse';
export * from './Decorators/Http/Stream';
export * from './Decorators/Http/Compression';
export * from './Decorators/Http/Cors';
export * from './Decorators/Http/SecurityHeaders';
export * from './Decorators/Http/Throws';

// Hooks
export * from './Decorators/Hooks/Listen';
export * from './Services/Hooks/HooksService';
export * from './Hooks/Router/RouterAfterInitHook';
export * from './Hooks/Router/RouterBeforeInitHook';

// Plugins
export * from './Services/Plugins/BasePlugin';
export * from './Services/Plugins/PluginsRegistry';
export * from './Types/Plugin';
export {
  applyVercubePluginHooks,
  defineVercubePlugin,
  invokeVercubePluginDevHooks,
  isBasePluginClass,
  normalizeVercubePluginInputs,
  vercubePluginFromClass,
  withPluginOptions,
} from './Plugins/VercubePlugin';

// Middlewares
export * from './Services/Middleware/BaseMiddleware';
export * from './Services/Middleware/GlobalMiddlewareRegistry';
export * from './Middleware/EvlogMiddleware';

// HttpServer
export * from './Services/HttpServer/HttpServer';

// Services
export * from './Services/Metadata/MetadataResolver';
export * from './Services/ErrorHandler/ErrorHandlerProvider';
export * from './Services/Router/Router';
export * from './Services/Config/RuntimeConfig';
export * from './Services/Validation/ValidationProvider';
export * from './Services/Validation/StandardSchemaValidationProvider';
export * from './Services/Router/RequestContext';
export * from './Services/Introspection/IntrospectionRegistry';
export * from './Services/Introspection/Providers/ConfigProvider';
export * from './Services/Introspection/Providers/ContainerProvider';
export * from './Services/Introspection/Providers/DiscoveryProvider';
export * from './Services/Introspection/Providers/HealthProvider';
export * from './Services/Introspection/Providers/PluginsProvider';
export * from './Services/Introspection/Providers/RoutesProvider';
export * from './Services/Telemetry/TelemetryRegistry';
export * from './Services/Telemetry/TelemetryOptions';
export * from './Services/Shutdown/ShutdownRegistry';
export * from './Services/Startup/StartupRegistry';
export * from './Services/Lifecycle/AppLifecycle';
export * from './Services/Health/HealthRegistry';
export * from './Services/Health/HealthController';
export * from './Services/Health/HealthRoutes';

// Errors
export { defineErrorCatalog, describeError, getErrorGuidance } from '@vercube/di';
export type {
  ErrorCatalog,
  ErrorCatalogDescription,
  ErrorCatalogEntry,
  ErrorFactory,
  ErrorFactoryOverrides,
  ErrorGuidance,
} from '@vercube/di';
export * from './Errors/Catalog';
export * from './Errors/HttpError';
export * from './Errors/RouteErrors';
export * from './Errors/Http/BadRequestError';
export * from './Errors/Http/ForbiddenError';
export * from './Errors/Http/InternalServerError';
export * from './Errors/Http/MethodNotAllowedError';
export * from './Errors/Http/NotAcceptableError';
export * from './Errors/Http/PayloadTooLargeError';
export * from './Errors/Http/UnsupportedMediaTypeError';
export * from './Errors/Http/NotFoundError';
export * from './Errors/Http/UnauthorizedError';
export * from './Errors/Http/TooManyRequestsError';
export * from './Errors/Http/ServiceUnavailableError';

// Types
export * from './Types/CommonTypes';
export * from './Types/HooksTypes';
export * from './Types/HttpTypes';
export * from './Types/MetadataTypes';
export * from './Types/ConfigTypes';
export * from './Types/RouterTypes';
export * from './Types/IntrospectionTypes';
export * from './Types/TelemetryTypes';
export * from './Types/ValidationTypes';
export * from './Types/HttpCodes';
export * from './Types/HealthTypes';

// Utils
export * from './Utils/Utils';
export { resolveSlots } from './Utils/MiddlewareUtils';
export * from './Utils/RequestIP';
export * from './Utils/Listen';
export * from './Utils/Health';
export * from './Utils/Security';
export * from './Utils/Flatten';
export * from './Utils/Url';
export * from './Utils/Sse';
export { createStream, streamFile } from './Utils/Stream';
export type { StreamFileOptions, StreamOptions, StreamSource } from './Utils/Stream';
export * from './Utils/Cookies';
