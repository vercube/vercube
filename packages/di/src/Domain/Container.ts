import { DiErrors } from '../Errors/Catalog';
import { IOC } from '../Types/IOCTypes';
import { destroyDecorators, initializeDecorators } from '../Utils/Utils';
import { ContainerEvents } from './ContainerEvents';
import { getIOCDevtoolsHook } from './DevtoolsHook';
import { IOCEngine } from './Engine';
import type { IDecoratedInstance } from '../Utils/Utils';

/**
 * This is new implementation of IOC Container. It mimics Inversify.js container a little bit but its
 * simpler and (probably) more performant on larger scales.
 */
export class Container {
  // this is the context of the container
  protected fContext: string | undefined;

  // determines if container is locked or not; this is BC feature that should be removed in the future
  protected fLocked: boolean = false;

  // default IOC params
  protected fDefaultParams: IOC.ContainerParams = {
    context: undefined,
    createLocked: false,
  };

  // this is map of services, every .bind(), .bindXXX() is registered in this map
  protected fServices: Map<IOC.ServiceKey, IOC.ServiceDef> = new Map();

  // this is map of new services added to container, as a temporary lookup table
  protected fNewQueue: Map<IOC.ServiceKey, IOC.ServiceDef> = new Map();

  // holds all "singleton" type service instances
  protected fSingletonInstances: Map<IOC.ServiceKey, IOC.Instance> = new Map();

  // how deps should be injected here, default to "LAZY"
  protected fInjectMethod: IOC.InjectMethod = IOC.InjectMethod.STATIC;

  // container event handler
  protected fContainerEvents: ContainerEvents = new ContainerEvents();

  // bumped whenever the container's observable state changes, so introspection
  // can cache a description and know exactly when it went stale
  protected fRevision: number = 0;

  // settles once dispose() has torn everything down, set by the first call
  protected fDisposing: Promise<void> | null = null;

  // set once the instances have been torn down; nothing new is constructed after that
  protected fDisposed: boolean = false;

  // work started by @Destroy() hooks, awaited by dispose(); each settles to the
  // error it failed with, or null, so nothing surfaces as an unhandled rejection
  protected fDisposals: Set<Promise<unknown>> = new Set();

  /**
   * Constructor for container.
   * @param params initial params for container
   * @param context the context of the container
   */
  constructor(params?: Partial<IOC.ContainerParams>) {
    this.fContext = params?.context ?? 'default';
    this.fLocked = params?.createLocked ?? false;
    this.fDefaultParams = Object.assign(this.fDefaultParams, params);
    this.fInjectMethod = params?.injectMethod ?? IOC.InjectMethod.STATIC;

    // container should always bind itself
    this.bindInstance(Container, this);

    getIOCDevtoolsHook()?.onContainerCreated?.(this);
  }

  /**
   * Returns array of all service keys. This basically returns keys from all .bindXXX calls.
   * @returns {Array} array of service keys
   */
  public get servicesKeys(): IOC.ServiceKey[] {
    return [...this.fServices.keys()];
  }

  /**
   * Returns a read-only view of all service definitions without instantiating them.
   * @returns {ReadonlyMap} map of service key to its definition
   */
  public get services(): ReadonlyMap<IOC.ServiceKey, Readonly<IOC.ServiceDef>> {
    return this.fServices;
  }

  /**
   * Checks whether a singleton instance for a given key has already been constructed.
   * @param key service key to check
   * @returns {boolean} true when a singleton instance already exists
   */
  public hasInstance(key: IOC.ServiceKey): boolean {
    return this.fSingletonInstances.has(key);
  }

  /**
   * Whether {@link Container.dispose} has torn the container down.
   * @returns {boolean} true once the container is disposed
   */
  public get disposed(): boolean {
    return this.fDisposed;
  }

  /**
   * Returns events handler.
   */
  public get events(): ContainerEvents {
    return this.fContainerEvents;
  }

  /**
   * Returns the context of the container.
   * @returns {string} the context of the container
   */
  public get context(): string | undefined {
    return this.fContext;
  }

  /**
   * Counter that changes whenever a binding is added, replaced or first
   * instantiated - that is, whenever a description of this container would
   * come out different.
   * @returns {number} the current revision
   */
  public get revision(): number {
    return this.fRevision;
  }

  /**
   * Binds particular key to container in singleton scope. Multiple queries/injects of this
   * service will always return the same instance.
   *
   * @param key key of service, preferably class or abstract class
   * @param value implementation
   */
  public bind<T>(key: IOC.ServiceKey<T>, value?: IOC.ServiceValue<T>): void {
    const newDef = {
      serviceKey: key,
      serviceValue: value ?? key,
      type: IOC.ServiceFactoryType.CLASS_SINGLETON,
    };

    if (typeof key === 'symbol' && !value) {
      throw DiErrors.SYMBOL_WITHOUT_IMPLEMENTATION();
    }

    const existingServiceDef = this.fServices.get(key);
    if (existingServiceDef) {
      this.internalDispose(existingServiceDef);
      this.fServices.delete(key);
    }

    this.fServices.set(key, newDef);
    this.fRevision++;
    this.fNewQueue.set(key, newDef);
  }

  /**
   * Binds particular key to container in transient scope. Every query/@Inject of this service
   * will have totally brand-new instance of class.
   * @param key key of service, preferably class or abstract class
   * @param value implementation
   */
  public bindTransient<T>(key: IOC.ServiceKey<T>, value?: IOC.ServiceValue<T>): void {
    const newDef = {
      serviceKey: key,
      serviceValue: value ?? key,
      type: IOC.ServiceFactoryType.CLASS,
    };

    const existingServiceDef = this.fServices.get(key);
    if (existingServiceDef) {
      this.internalDispose(existingServiceDef);
    }

    this.fServices.set(key, newDef);
    this.fRevision++;
    this.fNewQueue.set(key, newDef);
  }

  /**
   * Binds particular key class to an existing class instance. If you use this method,
   * class wont be instantiated automatically. The common use case is to
   * share single class instance between two or more containers.
   *
   * @param key key of service, preferably class or abstract class
   * @param value instance of class to be used as resolution
   */
  public bindInstance<T>(key: IOC.ServiceKey<T>, value: T): void {
    const newDef = {
      serviceKey: key,
      serviceValue: value,
      type: IOC.ServiceFactoryType.INSTANCE,
    };

    const existingServiceDef = this.fServices.get(key);
    if (existingServiceDef) {
      this.internalDispose(existingServiceDef);
    }

    this.fServices.set(key, newDef);
    this.fRevision++;
    this.fNewQueue.set(key, newDef);
  }

  /**
   * Binds mocked instance to a particular service ID. Its designed to be used in unit tests, where you can quickly
   * replace real IOC implementation with a partial stub. Please note, you are responsible to provide enough data
   * for test to pass, TypeScript wont check it.
   *
   * Example:
   *
   * container.bind(HttpServer, {
   *   listen: jest.fn(),
   * });
   *
   * @param key service to be replaced
   * @param mockInstance mock instance
   */
  public bindMock<T>(key: IOC.ServiceKey<T>, mockInstance: Partial<T>): void {
    const newDef = {
      serviceKey: key,
      serviceValue: mockInstance,
      type: IOC.ServiceFactoryType.INSTANCE,
    };

    const existingServiceDef = this.fServices.get(key);
    if (existingServiceDef) {
      this.internalDispose(existingServiceDef);
    }

    this.fServices.set(key, newDef);
    this.fRevision++;
    this.fNewQueue.set(key, newDef);
  }

  /**
   * Returns implementation for a particular key class. This is the same as @Inject,
   * but triggered programitically.
   * @param key key used in .bind() function to bind key class to implementation class
   * @returns service for identifier
   */
  public get<T>(key: IOC.ServiceKey<T>): T {
    return this.internalGet(key);
  }

  /**
   * Returns implementation for a particular key class. This is the same as @Inject,
   * but triggered programitically.
   * @param key key used in .bind() function to bind key class to implementation class
   * @returns service for identifier
   */
  public getOptional<T>(key: IOC.ServiceKey<T>): T | null {
    return this.internalGetOptional(key);
  }

  /**
   * Uses the container provider to register multiple things in IOC container at once.
   * @param provider provider that will register new services into IOC container
   */
  public use(provider: IOC.ProviderFunc): void {
    provider(this);
  }

  /**
   * Expands container during runtime, adding new services to it.
   * @param providers functor that is used to expand the container
   * @param flush whether container should be flushed now or not
   */
  public expand(providers: IOC.ProviderFunc | IOC.ProviderFunc[], flush: boolean = true): void {
    const preLockState = this.fLocked;
    const allProviders = Array.isArray(providers) ? providers : [providers];

    try {
      this.fLocked = false;

      for (const provider of allProviders) {
        this.use(provider);
      }

      // call internal container event
      const newKeys = [...this.fNewQueue.keys()].filter((k) => !this.fSingletonInstances.has(k));

      this.fContainerEvents.callOnExpanded(newKeys);

      // initialize all new services
      if (flush) {
        this.flushQueue();
      }
    } finally {
      this.fLocked = preLockState;
    }
  }

  /**
   * Creates instance of particular class using, respecting all @Injects inside created class.
   * @param classType type of class to instantiate
   * @param method (optional) inject method
   * @returns new class instance with dependencies
   */
  public resolve<T>(classType: IOC.Newable<T>, method: IOC.InjectMethod = IOC.InjectMethod.LAZY): T {
    const newInstance = new classType();
    this.internalProcessInjects(newInstance, method);
    return newInstance;
  }

  /**
   * Returns all IOC services registered in container.
   * @returns array with all registered services
   */
  public getAllServices(): IOC.Instance[] {
    return this.servicesKeys.map((k) => this.get(k));
  }

  /**
   * Unlocks the container, allowing things to be retrieved and used.
   */
  public unlock(): void {
    this.fLocked = false;
  }

  /**
   * Locks the container, disabling to add new services here.
   */
  public lock(): void {
    this.fLocked = true;
  }

  /**
   * Flushes new services queue, registering them into container.
   */
  public flushQueue(): void {
    // Note:
    // For performance reasons we use simple loops here & continue operator,
    // we need maximum performance here...

    // avoid taking any actions if queue is empty
    if (this.fNewQueue.size === 0) {
      return;
    }

    // auto-initialize all singletons to make sure @Listen() decorator will work on those types.
    // Each entry leaves the queue as soon as it is done, so when a service throws, a later
    // flush only does the work that is left instead of initializing decorators twice.
    const entries = [...this.fNewQueue.entries()];
    for (const [key, def] of entries) {
      // already handled by a nested flush, or rebound since the snapshot
      if (this.fNewQueue.get(key) !== def) {
        continue;
      }

      if (def.type !== IOC.ServiceFactoryType.CLASS_SINGLETON) {
        this.fNewQueue.delete(key);
        continue;
      }

      const instance = this.internalResolve(def);
      // dequeue before the decorators run, so a decorator that flushes again does not revisit it
      this.fNewQueue.delete(key);
      initializeDecorators(instance, this);
    }
  }

  /**
   * Registers async work started while a service is torn down, so
   * {@link Container.dispose} can wait for it. `@Destroy()` methods returning a
   * promise are tracked automatically.
   *
   * @param promise work to wait for
   */
  public trackDisposal(promise: Promise<unknown>): void {
    const tracked: Promise<unknown> = promise.then(
      () => {
        this.fDisposals.delete(tracked);
        return null;
      },
      (error: unknown) => error ?? DiErrors.DISPOSAL_REJECTED(),
    );

    this.fDisposals.add(tracked);
  }

  /**
   * Tears the container down: runs the `@Destroy()` hooks and decorator
   * cleanups of every instance it holds, last registered first, then waits for
   * the work those hooks tracked.
   *
   * Afterwards the container still hands out what it already holds, because
   * the work a hook started may read an injected dependency long after the
   * hook returned, but it refuses to construct anything new.
   *
   * Safe to call more than once: later calls return the first one.
   *
   * @returns {Promise<void>} resolves once every tracked disposal has settled
   * @throws {AggregateError} when a hook threw or a tracked disposal rejected, after everything has settled
   */
  public dispose(): Promise<void> {
    this.fDisposing ??= this.internalDisposeAll();
    return this.fDisposing;
  }

  /* eslint-disable @typescript-eslint/no-unused-vars */
  /**
   * Internally retrieve dependency from container.
   * @param key key to get
   * @param parent parent (for debugging purposes)
   * @returns queried instance
   */
  protected internalGet<T>(key: IOC.ServiceKey<T>, parent?: IOC.Instance): T {
    const serviceDef = this.fServices.get(key);
    if (!serviceDef) {
      const owner = parent?.constructor?.name;
      throw DiErrors.UNRESOLVED({ key: this.getKeyDescription(key), owner });
    }

    return this.internalResolve(serviceDef) as T;
  }
  /* eslint-enable @typescript-eslint/no-unused-vars */

  /**
   * Internally retrieve dependency from container.
   * @param key key to get
   * @param parent parent
   * @returns queried instance
   */
  protected internalGetOptional<T>(key: IOC.ServiceKey<T>): T | null {
    const serviceDef = this.fServices.get(key);
    if (!serviceDef) {
      return null;
    }

    // A disposed container constructs nothing, so an optional dependency that
    // was never created is simply absent: a cleanup hook reading one must not
    // fail the whole disposal.
    if (
      this.fDisposed &&
      serviceDef.type !== IOC.ServiceFactoryType.INSTANCE &&
      !this.fSingletonInstances.has(serviceDef.serviceKey)
    ) {
      return null;
    }

    return this.internalResolve(serviceDef) as T;
  }

  /**
   * Internally resolves service def, turning it into class instance with deps injected.
   * @param serviceDef service def to resolve
   * @returns class instance
   */
  protected internalResolve(serviceDef: IOC.ServiceDef): IOC.Instance {
    // depending on inject type, make proper actions
    switch (serviceDef.type) {
      case IOC.ServiceFactoryType.INSTANCE: {
        return serviceDef.serviceValue;
      }

      case IOC.ServiceFactoryType.CLASS_SINGLETON: {
        if (!this.fSingletonInstances.has(serviceDef.serviceKey)) {
          return this.internalConstruct(serviceDef, true);
        }

        return this.fSingletonInstances.get(serviceDef.serviceKey);
      }

      case IOC.ServiceFactoryType.CLASS: {
        return this.internalConstruct(serviceDef, false);
      }

      default: {
        throw DiErrors.INVALID_FACTORY_TYPE({ type: serviceDef.type });
      }
    }
  }

  /**
   * Constructs a new instance for a service def and injects its dependencies.
   * @param serviceDef service def to construct
   * @param singleton whether resulting instance should be cached as a singleton
   * @returns newly created class instance
   */
  protected internalConstruct(serviceDef: IOC.ServiceDef, singleton: boolean): IOC.Instance {
    if (this.fDisposed) {
      throw DiErrors.DISPOSED({ key: this.getKeyDescription(serviceDef.serviceKey) });
    }

    const onResolved = getIOCDevtoolsHook()?.onResolved;
    const start = onResolved ? performance.now() : 0;

    const constructor = serviceDef.serviceValue as IOC.Newable<unknown>;
    const instance = new constructor();

    // cache before inject so circular deps resolve to this instance
    if (singleton) {
      this.fSingletonInstances.set(serviceDef.serviceKey, instance);
      this.fRevision++;
    }

    try {
      this.internalProcessInjects(instance, this.fInjectMethod);
    } catch (error) {
      // drop the half-injected instance so the next get() retries construction
      if (singleton) {
        this.fSingletonInstances.delete(serviceDef.serviceKey);
      }

      throw error;
    }

    if (onResolved) {
      onResolved({
        key: serviceDef.serviceKey,
        name: this.getKeyDescription(serviceDef.serviceKey),
        type: serviceDef.type,
        context: this.fContext,
        start,
        end: performance.now(),
      });
    }

    return instance;
  }

  /**
   * Internally inject deps for particular class..
   * @param instance instance to inject
   * @param method method for injecting dependencies, either lazy or static
   */
  protected internalProcessInjects(instance: IOC.Instance, method: IOC.InjectMethod): void {
    // for lazy method its simple, just inject everything and we're good to go
    if (method === IOC.InjectMethod.LAZY) {
      IOCEngine.injectDeps(this, instance, IOC.InjectMethod.LAZY);
      return;
    }

    // for "static" inject type its more complicated, because we often have A->B->C->D->A dependency,
    // its means we cannot make simple recursive instantiation of injects.
    //
    // instead we must do it in two passes - first, create all class instances walking through @Inject
    // dependencies but WITHOUT actually injecting anything - this is a "planning" phase.
    //
    // after we have empty instances, second pass will iterate through them and fill it with dependencies
    // in "filling" phase.
    //

    // holds current queue to process, we will iterate over deps until we clean the queue
    const processQueue: IOC.Instance[] = [];

    // holds unique set of service keys that we walked through, to prevent walking through same service multiple times
    const elementSet: Set<IOC.ServiceKey> = new Set();

    // array of elements that should be processed in 2nd , "filling" phase
    const toProcessElements: IOC.Instance[] = [];

    // what the "planning" phase resolved for each element, by property name. the "filling" phase injects these
    // very instances: asking the container again would create a transient service twice and drop the first one
    const resolved: Map<IOC.Instance, Map<string, IOC.Instance>> = new Map();

    // at the start, our queue & fill should start with instance we want to create...
    processQueue.push(instance);
    toProcessElements.push(instance);

    // process queue until there is nothing left to process
    while (processQueue.length > 0) {
      // get last element from queue, we are getting last element to prevent array reallocation (its faster)
      const element = processQueue.pop();

      // get all @Injects for this element
      const deps = IOCEngine.getDeps(element);

      // process them...
      for (const inj of deps) {
        // an element that came out of the container fully injected (its own construction went through this
        // method) needs nothing: resolving its deps again would only create transient services nobody gets
        // (a class field that is only declared is an own property too, with no value yet)
        const injected = Object.getOwnPropertyDescriptor(element, inj.propertyName);
        if (injected && (injected.get || injected.value !== undefined)) {
          continue;
        }

        // if we did not processed this service yet, process it...
        if (!elementSet.has(inj.dependency)) {
          // should dep be optional?
          const isOptional = inj.type === IOC.DependencyType.OPTIONAL;

          // an optional dep is injected as a getter that asks the container on access, so nothing resolved
          // here is kept: a transient one would be created only to be dropped
          if (isOptional && this.fServices.get(inj.dependency)?.type === IOC.ServiceFactoryType.CLASS) {
            continue;
          }

          // create empty instance & save it
          const childInstance = isOptional ? this.internalGetOptional(inj.dependency) : this.internalGet(inj.dependency, element);

          elementSet.add(inj.dependency);

          // add it to "filling" phase list
          if (!isOptional) {
            processQueue.push(childInstance);
            toProcessElements.push(childInstance);

            let known = resolved.get(element);
            if (!known) {
              known = new Map();
              resolved.set(element, known);
            }
            known.set(inj.propertyName, childInstance);
          }
        }
      }
    }

    // this is "filling" phase, basically now @Inject everyting we have collected within "planning" phase
    for (const el of toProcessElements) {
      IOCEngine.injectDeps(this, el, IOC.InjectMethod.STATIC, resolved.get(el));
    }
  }

  /**
   * Disposes a module, clearing everything allocated to it.
   * @param def def that should be disposed
   */
  protected internalDispose(def: IOC.ServiceDef): void {
    switch (def.type) {
      case IOC.ServiceFactoryType.INSTANCE: {
        destroyDecorators(def.serviceValue as IDecoratedInstance, this);
        break;
      }

      case IOC.ServiceFactoryType.CLASS_SINGLETON: {
        const existingInstance = this.fSingletonInstances.get(def.serviceKey);
        // it might not exist yet because container is in initializing phase..
        if (existingInstance) {
          destroyDecorators(existingInstance, this);
          this.fSingletonInstances.delete(def.serviceKey);
        }
        break;
      }

      case IOC.ServiceFactoryType.CLASS: {
        // its not easily possible to drop raw instance
        break;
      }

      default: {
        throw DiErrors.INVALID_DEFINITION_TYPE({ type: def.type });
      }
    }
  }

  /**
   * Runs the decorator cleanups of every instance, last registered first, then
   * waits for the tracked disposals. Everything up to the first await runs
   * synchronously, so the container is torn down by the time
   * {@link Container.dispose} returns.
   * @returns {Promise<void>} resolves once every tracked disposal has settled
   */
  protected async internalDisposeAll(): Promise<void> {
    const errors: unknown[] = [];
    const defs = [...this.fServices.values()].reverse();

    // Before the hooks, not after: a hook constructing a service the loop has
    // already passed would leave that service without its own cleanup.
    // Existing instances stay reachable, only new ones are refused.
    this.fDisposed = true;

    for (const def of defs) {
      let instance: IOC.Instance | undefined;

      if (def.type === IOC.ServiceFactoryType.INSTANCE) {
        instance = def.serviceValue;
      } else if (def.type === IOC.ServiceFactoryType.CLASS_SINGLETON) {
        instance = this.fSingletonInstances.get(def.serviceKey);
      }

      // the container binds itself, and transient instances are not kept
      if (!instance || instance === this) {
        continue;
      }

      try {
        destroyDecorators(instance as IDecoratedInstance, this);
      } catch (error) {
        errors.push(error);
      }
    }

    this.fNewQueue.clear();
    this.fRevision++;

    // a disposal may track further work while it runs
    while (this.fDisposals.size > 0) {
      const pending = [...this.fDisposals];
      this.fDisposals.clear();

      for (const error of await Promise.all(pending)) {
        if (error !== null) {
          errors.push(error);
        }
      }
    }

    if (errors.length > 0) {
      throw DiErrors.DISPOSE_FAILED({ errors });
    }
  }

  /**
   * Describes particular key for better error messaging.
   * @param key service key
   * @returns string representation of service key
   */
  protected getKeyDescription(key: IOC.ServiceKey): string {
    if (typeof key === 'symbol') {
      return key.description ?? 'Symbol()';
    } else if (typeof key === 'string') {
      return key;
    } else if (typeof key === 'function') {
      return key.name || 'AnonymousClass';
    } else if (typeof key === 'object' && key !== null) {
      return key.constructor?.name ?? 'Unknown object';
    }

    return `Unknown (${typeof key})`;
  }
}
