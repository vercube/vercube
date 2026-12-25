import { CoreErrors } from '../../Errors/Catalog';
import { resolveRequestBody } from '../../Resolvers/Body';
import { getRequestCookie, getRequestCookies } from '../../Resolvers/Cookies';
import { getRequestHeader, getRequestHeaders } from '../../Resolvers/Headers';
import { resolveMultipartFormData } from '../../Resolvers/MultipartFormData';
import { resolveQueryParam, resolveQueryParamAll, resolveQueryParams } from '../../Resolvers/Query';
import { resolveRouterParam } from '../../Resolvers/RouterParam';
import type { MetadataTypes } from '../../Types/MetadataTypes';
import type { RouterTypes } from '../../Types/RouterTypes';
import type { ValidationTypes } from '../../Types/ValidationTypes';
import type { StandardSchemaV1 } from '@standard-schema/spec';

/**
 * Validates one resolved argument against its schema. Returns `undefined` when
 * nothing can validate, which leaves the value as it was resolved.
 */
export type ArgValidator = (
  schema: ValidationTypes.Schema,
  data: unknown,
) => ValidationTypes.Result | Promise<ValidationTypes.Result> | undefined;

/**
 * Argument types whose resolver may return a promise. Everything else is
 * resolved synchronously, which lets a route skip promises entirely.
 */
const ASYNC_ARG_TYPES: ReadonlySet<string> = new Set(['body', 'multipart-form-data', 'custom']);

/**
 * Argument types whose value is a credential. A validation issue of one of
 * them is reported by its place only: a validator may write the rejected input
 * into the message (Valibot, ArkType), into the segments of the path (Valibot)
 * or next to them, which would send the value back in the 400 response and
 * into the error log.
 */
const SECRET_ARG_TYPES: ReadonlySet<string> = new Set(['cookie', 'cookies']);

/**
 * Reduces validation issues to what is safe to report for a secret value.
 *
 * @param {ReadonlyArray<StandardSchemaV1.Issue>} issues - The issues the validator reported.
 * @returns {StandardSchemaV1.Issue[]} One issue for each, with a fixed message and the keys of its path.
 */
function withoutInput(issues: ReadonlyArray<StandardSchemaV1.Issue>): StandardSchemaV1.Issue[] {
  return issues.map((issue) => ({
    message: 'Invalid value',
    ...(issue.path ? { path: issue.path.map((segment) => (typeof segment === 'object' ? segment.key : segment)) } : {}),
  }));
}

/**
 * Whether a validator answered with something to wait for.
 *
 * @param {object | undefined} result - What it returned
 * @returns {boolean} True for a promise or any other thenable
 */
function isThenable(result: object | undefined): result is PromiseLike<ValidationTypes.Result> {
  return typeof (result as { then?: unknown } | undefined)?.then === 'function';
}

/**
 * Class responsible for resolving metadata for route handlers.
 */
export class MetadataResolver {
  /** Controller paths set for this application only, by controller class. */
  private fControllerPaths: Map<Function, string> = new Map();

  /**
   * Tells whether resolving an argument may require awaiting.
   *
   * @param {MetadataTypes.Arg} arg - The argument definition to inspect.
   * @returns {boolean} True when the argument has to be awaited.
   */
  public static isAsyncArg(arg: MetadataTypes.Arg): boolean {
    return ASYNC_ARG_TYPES.has(arg.type);
  }

  /**
   * Tells whether an argument is validated against a schema.
   *
   * @param {MetadataTypes.Arg} arg - The argument definition to inspect.
   * @returns {boolean} True when the argument carries a schema that is switched on.
   */
  public static isValidatedArg(arg: MetadataTypes.Arg): boolean {
    return arg.validate === true && arg.validationSchema !== undefined;
  }

  /**
   * Turns an argument list into one resolver per argument, bound at
   * registration time.
   *
   * What this removes from the request path is the part that never changes: the
   * dispatch on `arg.type` and the optional chaining that reads the parameter
   * name out of the metadata. Both were being redone on every request for an
   * answer fixed when the route was registered. Each returned closure also
   * calls exactly one resolver, so the call site stays monomorphic instead of
   * seeing every argument type in turn.
   *
   * An argument with a schema is validated by its resolver, which is where the
   * value is at hand: the handler receives what the schema parsed (coercions,
   * defaults, stripped keys), and a schema that answers synchronously keeps the
   * resolver synchronous.
   *
   * @param {MetadataTypes.Arg[]} args - The arguments to compile, sorted by index.
   * @param {ArgValidator} [validator] - Validates arguments that carry a schema; without one they are not validated.
   * @returns {RouterTypes.ArgResolver[]} One resolver per argument, in handler parameter order.
   */
  public static compileArgs(args: MetadataTypes.Arg[], validator?: ArgValidator): RouterTypes.ArgResolver[] {
    return args.map((arg) => {
      const resolver = MetadataResolver.compileArg(arg);

      return validator && MetadataResolver.isValidatedArg(arg)
        ? MetadataResolver.compileValidation(arg, resolver, validator)
        : resolver;
    });
  }

  /**
   * Wraps a resolver so the value it resolves is validated against the
   * argument's schema.
   *
   * @param {MetadataTypes.Arg} arg - The argument definition.
   * @param {RouterTypes.ArgResolver} resolver - The resolver of the raw value.
   * @param {ArgValidator} validator - Validates the value against the schema.
   * @returns {RouterTypes.ArgResolver} A resolver of the parsed value.
   */
  private static compileValidation(
    arg: MetadataTypes.Arg,
    resolver: RouterTypes.ArgResolver,
    validator: ArgValidator,
  ): RouterTypes.ArgResolver {
    const schema = arg.validationSchema as ValidationTypes.Schema;
    const type = arg.type;
    const secret = SECRET_ARG_TYPES.has(arg.type);

    const unwrap = (result: ValidationTypes.Result | undefined, value: unknown): unknown => {
      if (result === undefined) {
        return value;
      }

      if (result.issues?.length) {
        throw CoreErrors.VALIDATION_FAILED({ type, issues: secret ? withoutInput(result.issues) : result.issues });
      }

      return 'value' in result ? result.value : value;
    };

    const validate = (value: unknown): unknown => {
      const result = validator(schema, value);

      // wrapped, as the pipeline only waits for native promises
      return isThenable(result) ? Promise.resolve(result).then((settled) => unwrap(settled, value)) : unwrap(result, value);
    };

    return (event) => {
      const value = resolver(event);

      return value instanceof Promise ? value.then(validate) : validate(value);
    };
  }

  /**
   * Compiles a single argument into its resolver.
   *
   * @param {MetadataTypes.Arg} arg - The argument definition.
   * @returns {RouterTypes.ArgResolver} The resolver for that argument.
   */
  private static compileArg(arg: MetadataTypes.Arg): RouterTypes.ArgResolver {
    switch (arg.type) {
      case 'param': {
        const name = arg.data?.name ?? '';
        return (event) => resolveRouterParam(name, event);
      }
      case 'body': {
        return (event) => resolveRequestBody(event);
      }
      case 'multipart-form-data': {
        return (event) => resolveMultipartFormData(event);
      }
      case 'query-param': {
        const name = arg.data?.name ?? '';

        if (arg.data?.array) {
          return (event) => resolveQueryParamAll(name, event);
        }

        return (event) => resolveQueryParam(name, event);
      }
      case 'query-params': {
        const arrays: ReadonlySet<string> = new Set((arg.data?.arrays as string[] | undefined) ?? []);
        return (event) => resolveQueryParams(event, arrays);
      }
      case 'header': {
        const name = arg.data?.name ?? '';
        return (event) => getRequestHeader(name, event);
      }
      case 'headers': {
        return (event) => getRequestHeaders(event);
      }
      case 'cookie': {
        const name = arg.data?.name ?? '';
        return (event) => getRequestCookie(name, event);
      }
      case 'cookies': {
        return (event) => getRequestCookies(event);
      }
      case 'request': {
        return (event) => event.request;
      }
      case 'response': {
        return (event) => event.response;
      }
      case 'custom': {
        const resolver = arg.resolver;
        return (event) => resolver?.(event);
      }
      default: {
        // Thrown when the route is registered rather than when it is called, so
        // an unknown argument type fails at boot instead of on a request.
        throw CoreErrors.ARGUMENT_TYPE_UNKNOWN({ type: arg.type });
      }
    }
  }

  /**
   * Resolves handler arguments through a plan built by
   * {@link MetadataResolver.compileArgs}.
   *
   * Only valid for plans where {@link MetadataResolver.isAsyncArg} is false for
   * every argument.
   *
   * @param {RouterTypes.ArgResolver[]} plan - The compiled resolvers, in handler parameter order.
   * @param {RouterTypes.RouterEvent} event - The event to resolve arguments for.
   * @returns {unknown[]} The resolved values in handler parameter order.
   */
  public resolveCompiledArgValues(plan: RouterTypes.ArgResolver[], event: RouterTypes.RouterEvent): unknown[] {
    const values: unknown[] = [];

    for (let i = 0; i < plan.length; i++) {
      values.push(plan[i](event));
    }

    return values;
  }

  /**
   * Resolves a plan whose resolvers are synchronous unless a schema validates
   * asynchronously, which only shows once it has run. Nothing is awaited, and
   * no promise is created, as long as every value comes back settled.
   *
   * @param {RouterTypes.ArgResolver[]} plan - The compiled resolvers, in handler parameter order.
   * @param {RouterTypes.RouterEvent} event - The event to resolve arguments for.
   * @returns {unknown[] | Promise<unknown[]>} The resolved values in handler parameter order.
   */
  public resolveCompiledArgValuesMaybeAsync(
    plan: RouterTypes.ArgResolver[],
    event: RouterTypes.RouterEvent,
  ): unknown[] | Promise<unknown[]> {
    const values: unknown[] = [];

    for (let i = 0; i < plan.length; i++) {
      const value = plan[i](event);

      if (value instanceof Promise) {
        return this.resolveRemainingArgValues(plan, event, values, i, value);
      }

      values.push(value);
    }

    return values;
  }

  /**
   * Finishes a plan one of whose resolvers turned out to be asynchronous,
   * argument by argument: a later resolver only runs once the earlier ones
   * settled, so the first failure is the one reported and no promise is left
   * without a handler.
   *
   * @param {RouterTypes.ArgResolver[]} plan - The compiled resolvers, in handler parameter order.
   * @param {RouterTypes.RouterEvent} event - The event to resolve arguments for.
   * @param {unknown[]} values - The values resolved so far.
   * @param {number} index - The index of the resolver that returned a promise.
   * @param {Promise<unknown>} pending - The promise it returned.
   * @returns {Promise<unknown[]>} The resolved values in handler parameter order.
   */
  private async resolveRemainingArgValues(
    plan: RouterTypes.ArgResolver[],
    event: RouterTypes.RouterEvent,
    values: unknown[],
    index: number,
    pending: Promise<unknown>,
  ): Promise<unknown[]> {
    values.push(await pending);

    for (let i = index + 1; i < plan.length; i++) {
      const value = plan[i](event);

      values.push(value instanceof Promise ? await value : value);
    }

    return values;
  }

  /**
   * Asynchronous counterpart of
   * {@link MetadataResolver.resolveCompiledArgValues}.
   *
   * A plan whose only asynchronous argument is the first one - the common case,
   * a single `@Body()` - is chained rather than awaited, which keeps one async
   * function frame and its microtask off the request path.
   *
   * @param {RouterTypes.ArgResolver[]} plan - The compiled resolvers, in handler parameter order.
   * @param {RouterTypes.RouterEvent} event - The event to resolve arguments for.
   * @returns {Promise<unknown[]>} The resolved values in handler parameter order.
   */
  public resolveCompiledArgValuesAsync(plan: RouterTypes.ArgResolver[], event: RouterTypes.RouterEvent): Promise<unknown[]> {
    if (plan.length === 1) {
      // A resolver that throws synchronously - `@Body()` on a request whose
      // body was already consumed, for one - has to come back as a rejection
      // rather than escape past the caller's `.then`. try/catch keeps that
      // contract without the microtask an `async` frame would add.
      let resolved: unknown;

      try {
        resolved = plan[0](event);
      } catch (error) {
        return Promise.reject(error);
      }

      return resolved instanceof Promise ? resolved.then(toSingleValue) : Promise.resolve([resolved]);
    }

    return this.resolveCompiledArgValuesSlow(plan, event);
  }

  /**
   * Awaits a plan argument by argument. Split out so the single-argument case
   * above stays free of an async function frame.
   *
   * @param {RouterTypes.ArgResolver[]} plan - The compiled resolvers, in handler parameter order.
   * @param {RouterTypes.RouterEvent} event - The event to resolve arguments for.
   * @returns {Promise<unknown[]>} The resolved values in handler parameter order.
   */
  private async resolveCompiledArgValuesSlow(
    plan: RouterTypes.ArgResolver[],
    event: RouterTypes.RouterEvent,
  ): Promise<unknown[]> {
    const values: unknown[] = [];

    for (let i = 0; i < plan.length; i++) {
      const resolved = plan[i](event);
      values.push(resolved instanceof Promise ? await resolved : resolved);
    }

    return values;
  }

  /**
   * Mounts a controller under another path in this application only, in place
   * of the one its `@Controller()` declares. Call it before the container is
   * initialised, which is when routes are registered.
   *
   * Writing the path into the controller's metadata instead would change it
   * for every application in the process, since the metadata lives on the
   * class.
   *
   * @param {Function} controller - The controller class.
   * @param {string} path - The path to mount it under.
   * @returns {void}
   */
  public setControllerPath(controller: Function, path: string): void {
    this.fControllerPaths.set(controller, path);
  }

  /**
   * Returns the path a controller is mounted under in this application: the
   * one set by {@link MetadataResolver.setControllerPath}, or else the one its
   * `@Controller()` declares.
   *
   * @param {Function} controller - The controller class.
   * @returns {string | undefined} The path, or undefined when the class is not a controller.
   */
  public getControllerPath(controller: Function): string | undefined {
    return (
      this.fControllerPaths.get(controller) ??
      (controller.prototype as { __metadata?: MetadataTypes.Ctx } | undefined)?.__metadata?.__controller?.path
    );
  }

  /**
   * Resolves the URL for a given instance and path.
   *
   * @param {MetadataTypes.ResolveUrlParams} params - The parameters for resolving the URL.
   * @return {string} The resolved URL.
   */
  public resolveUrl(params: MetadataTypes.ResolveUrlParams): string {
    const { instance, propertyName, path: rawPath } = params;
    const metadata = instance.__metadata as MetadataTypes.Ctx;
    const declared = metadata?.__controller?.path ?? '';
    const join = (base: string): string => `${base.replace(/\/$/, '')}/${rawPath.replace(/^\//, '')}`;

    // The metadata lives on the class and is shared by every application in the
    // process, so it only ever records the path `@Controller()` declares. A path
    // set for this application with `setControllerPath()` stays in this resolver.
    metadata.__methods[propertyName].url = join(declared);
    metadata.__methods[propertyName].path = rawPath;

    return join(this.fControllerPaths.get(instance.constructor) ?? declared);
  }

  public resolveMethod(ctx: MetadataTypes.Metadata, propertyName: string): MetadataTypes.Method {
    return ctx.__metadata.__methods[propertyName];
  }

  /**
   * Resolves arguments for a given event.
   *
   * @param {MetadataTypes.Arg[]} args - The arguments to resolve.
   * @param {RouterTypes.RouterEvent} event - The event to resolve arguments for.
   * @param {RouterTypes.ArgResolver[]} [compiled] - The plan compiled for `args` at registration, when they are sorted by index.
   * @return {unknown[]} The resolved arguments.
   * @public
   */
  public async resolveArgs(
    args: MetadataTypes.Arg[],
    event: RouterTypes.RouterEvent,
    compiled?: RouterTypes.ArgResolver[],
  ): Promise<MetadataTypes.Arg[]> {
    const list = sortArgs(args);
    // The plan of a prepared route validates as it resolves. Without one the
    // arguments are compiled here and resolved as they are.
    const plan = compiled !== undefined && list === args ? compiled : MetadataResolver.compileArgs(list);

    const resolvedArgs: MetadataTypes.Arg[] = [];
    for (let i = 0; i < list.length; i++) {
      let resolved: unknown = plan[i](event);
      if (resolved instanceof Promise) {
        resolved = await resolved;
      }
      resolvedArgs.push({ ...list[i], resolved });
    }
    return resolvedArgs;
  }

  /**
   * Resolves handler arguments to plain values, skipping the per-argument
   * metadata copies that {@link MetadataResolver.resolveArgs} produces.
   *
   * Only valid for argument lists where {@link MetadataResolver.isAsyncArg}
   * is false for every entry.
   *
   * @param {MetadataTypes.Arg[]} args - The arguments to resolve, sorted by index.
   * @param {RouterTypes.RouterEvent} event - The event to resolve arguments for.
   * @returns {unknown[]} The resolved values in handler parameter order.
   */
  public resolveArgValues(args: MetadataTypes.Arg[], event: RouterTypes.RouterEvent): unknown[] {
    return this.resolveCompiledArgValues(MetadataResolver.compileArgs(args), event);
  }

  /**
   * Asynchronous counterpart of {@link MetadataResolver.resolveArgValues}, used
   * when at least one argument resolver returns a promise.
   *
   * @param {MetadataTypes.Arg[]} args - The arguments to resolve, sorted by index.
   * @param {RouterTypes.RouterEvent} event - The event to resolve arguments for.
   * @returns {Promise<unknown[]>} The resolved values in handler parameter order.
   */
  public async resolveArgValuesAsync(args: MetadataTypes.Arg[], event: RouterTypes.RouterEvent): Promise<unknown[]> {
    // Kept `async` so a compiler or resolver failure still surfaces as a
    // rejection, as it did before. This wrapper is not on the request path, so
    // the frame it costs buys back the contract for free.
    return this.resolveCompiledArgValuesAsync(MetadataResolver.compileArgs(args), event);
  }

  /**
   * Resolves middleware functions for a given context and property name.
   *
   * @param {MetadataTypes.Ctx} ctx - The metadata context object
   * @param {string} propertyName - The name of the property to resolve middlewares for
   * @returns {MetadataTypes.Middleware[]} Array of middleware functions that apply globally or to the specific property
   * @public
   */
  public resolveMiddlewares(ctx: MetadataTypes.Metadata, propertyName: string): MetadataTypes.Middleware[] {
    const middlewares =
      ctx?.__metadata?.__middlewares?.filter((m) => m.target === '__global__' || m.target === propertyName) ?? [];

    // Class-level middlewares first, then method-level ones, each level in the
    // order it is written. Decorators apply bottom-up, so registration order is
    // reversed to get there - the same way at both levels.
    return [
      ...middlewares.filter((m) => m.target === '__global__').toReversed(),
      ...middlewares.filter((m) => m.target !== '__global__').toReversed(),
    ];
  }
}

/**
 * Wraps one resolved value into the argument list a handler is spread with.
 *
 * A named function rather than an inline arrow so the `.then` in
 * {@link MetadataResolver.resolveCompiledArgValuesAsync} does not allocate a
 * closure per request.
 *
 * @param {unknown} value - The resolved value.
 * @returns {unknown[]} A single-element argument list.
 */
function toSingleValue(value: unknown): unknown[] {
  return [value];
}

/**
 * Returns the arguments ordered by parameter index.
 *
 * Prepared routes already pass them sorted, so unsorted callers are supported
 * with a cheap O(n) check that allocates nothing in the common case.
 *
 * @param {MetadataTypes.Arg[]} args - Arguments to order.
 * @returns {MetadataTypes.Arg[]} The arguments sorted by `idx`.
 */
function sortArgs(args: MetadataTypes.Arg[]): MetadataTypes.Arg[] {
  if (args.length < 2) {
    return args;
  }

  for (let i = 1; i < args.length; i++) {
    if (args[i - 1].idx > args[i].idx) {
      return [...args].sort((a, b) => a.idx - b.idx);
    }
  }

  return args;
}
