import { HealthRegistry, ValidationProvider } from '@vercube/core';
import { Container, Destroy, Init, Inject, InjectOptional } from '@vercube/di';
import { Logger } from '@vercube/logger';
import { countOutcome, injectTraceContext, traceProcess, tracePublish } from '../Common/Instrument';
import { QueueErrors } from '../Errors/Catalog';
import { QueueError } from '../Errors/QueueError';
import { asError } from '../Utils/Errors';
import {
  ATTEMPT_HEADER,
  ATTEMPTS_HEADER,
  delay,
  JOB_HEADER,
  KEY_HEADER,
  MAX_ATTEMPTS,
  PRIORITY_HEADER,
  BACKOFF_HEADER,
  readBackoffHeader,
  readNumericHeader,
  resolveBackoff,
  WILDCARD_JOB,
} from '../Utils/Job';
import { getConsumerOptions } from '../Utils/Metadata';
import { previewPayload, redactHeaders } from '../Utils/Redact';
import type { QueueTypes } from '../Types/QueueTypes';
import type { QueueStrategy } from './QueueStrategy';

/** Name a strategy is mounted under when none is given. */
const DEFAULT_STRATEGY = 'default';

/** Manager-wide settings before anything is configured. */
const DEFAULTS: Required<QueueTypes.Defaults> = {
  autoStart: true,
  concurrency: 1,
  onUnhandled: 'ignore',
  maxEvents: 50,
  capturePayloads: false,
  maxPayloadBytes: 4096,
};

/**
 * Central entry point of the queue module.
 *
 * The manager owns the mounted strategies, the handlers registered by the
 * decorators and everything that has to behave the same across transports:
 * routing a job to its handler, validating payloads, retries, timeouts,
 * lifecycle hooks and the counters the devtools read.
 *
 * @example
 * ```ts
 * container.bind(QueueManager);
 *
 * const queue = container.get(QueueManager);
 * await queue.mount({ strategy: MemoryStrategy });
 *
 * await queue.add({ queue: 'emails', job: 'welcome', payload: { userId: '1' } });
 * ```
 */
export class QueueManager {
  /** Container instance */
  @Inject(Container)
  protected gContainer!: Container;

  /** Logger instance */
  @InjectOptional(Logger)
  protected gLogger!: Logger | null;

  /** Validation provider, needed only by handlers declaring a schema */
  @InjectOptional(ValidationProvider)
  protected gValidation!: ValidationProvider | null;

  /** The application's health checks, absent outside an application */
  @InjectOptional(HealthRegistry)
  protected gHealth!: HealthRegistry | null;

  /** How mounts register their health check, null while they register none */
  protected fHealth: { critical: boolean; timeout?: number } | null = null;

  /** Removes the health check of each mount that registered one */
  protected fHealthChecks: Map<string, () => void> = new Map();

  /** Set by `close()`, so a late job or health probe does not connect a closed strategy again */
  protected fClosed: boolean = false;

  /** Mounted strategies, indexed by mount name */
  protected fStrategies: Map<string, QueueTypes.MountedStrategy<any>> = new Map();

  /** Registered handlers, indexed by strategy, queue and job name */
  protected fRegistrations: Map<string, QueueTypes.Registration> = new Map();

  /** Registered lifecycle hooks */
  protected fHooks: { completed: QueueTypes.HookRegistration[]; failed: QueueTypes.HookRegistration[] } = {
    completed: [],
    failed: [],
  };

  /** Running consumers, indexed by strategy and queue */
  protected fConsumers: Map<string, { handle: QueueTypes.ConsumerHandle; concurrency: number }> = new Map();

  /** Per-queue counters, indexed by strategy and queue */
  protected fMetrics: Map<string, QueueTypes.QueueMetrics> = new Map();

  /** Recently processed jobs, newest first */
  protected fEvents: QueueTypes.JobEvent[] = [];

  /** Manager-wide settings */
  protected fDefaults: Required<QueueTypes.Defaults> = { ...DEFAULTS };

  /** Whether consumers should be running */
  protected fStarted: boolean = false;

  /** Serializes start, stop and mount work so consumers are never started twice */
  protected fTail: Promise<void> = Promise.resolve();

  /** Retries waiting for their backoff to elapse */
  protected fPendingRetries: Set<Promise<void>> = new Set();

  /** Listeners following the jobs this manager processes */
  protected fListeners: Set<QueueTypes.JobListener> = new Set();

  /**
   * Whether consumers have been started.
   *
   * @returns {boolean} True once {@link QueueManager.start} ran
   */
  public get started(): boolean {
    return this.fStarted;
  }

  /**
   * Currently configured settings.
   *
   * @returns {Required<QueueTypes.Defaults>} A copy of the active settings
   */
  public get defaults(): Required<QueueTypes.Defaults> {
    return { ...this.fDefaults };
  }

  /**
   * Sets manager-wide settings. Calling it repeatedly merges into the existing
   * ones, and settings passed per job or per handler always win.
   *
   * @param {QueueTypes.Defaults} defaults - Settings to apply
   * @returns {void}
   */
  public configure(defaults: QueueTypes.Defaults): void {
    for (const [key, value] of Object.entries(defaults)) {
      if (value !== undefined) {
        (this.fDefaults as Record<string, unknown>)[key] = value;
      }
    }
  }

  /**
   * Mounts a strategy under a name. Every other call refers to it by that name,
   * so a single application can talk to several brokers at once.
   *
   * The strategy is resolved through the container, connects on first use, and
   * starts consuming right away when the manager is already running.
   *
   * @template T - Strategy being mounted
   * @param {QueueTypes.Mount<T>} params - Mount name, strategy class and its init options
   * @returns {Promise<void>} Resolves once the strategy is mounted
   */
  public async mount<T extends QueueStrategy<unknown>>({ name, strategy, initOptions }: QueueTypes.Mount<T>): Promise<void> {
    const mountName = name ?? DEFAULT_STRATEGY;

    // A mount replacing another one under the same name: the old strategy is
    // stopped and closed first, or its consumers would keep running on a leaked
    // connection and the new one would never start consuming those queues.
    if (this.fStrategies.has(mountName)) {
      await this.unmount(mountName);
    }

    this.fClosed = false;
    this.fStrategies.set(mountName, {
      name: mountName,
      strategy: this.gContainer.resolve(strategy) as QueueStrategy<unknown>,
      initOptions,
    });

    this.registerHealthCheck(mountName);

    if (this.fStarted) {
      await this.enqueue(() => this.startMount(mountName));
    }
  }

  /**
   * Stops and closes a mounted strategy, and forgets it.
   * Handlers registered for it stay registered, so mounting it again resumes them.
   *
   * @param {string} [name] - Mount name, defaults to `default`
   * @returns {Promise<void>} Resolves once the strategy is closed
   */
  public async unmount(name: string = DEFAULT_STRATEGY): Promise<void> {
    const mount = this.fStrategies.get(name);

    if (!mount) {
      return;
    }

    this.fStrategies.delete(name);
    this.fHealthChecks.get(name)?.();
    this.fHealthChecks.delete(name);

    await this.enqueue(async () => {
      await this.stopConsumers(name);
      await this.closeStrategy(mount);
    });
  }

  /**
   * Returns a mounted strategy, for the rare case a transport-specific API is needed.
   *
   * @param {string} [name] - Mount name, defaults to `default`
   * @returns {QueueStrategy<unknown> | undefined} The strategy, or undefined when nothing is mounted under that name
   */
  public getStrategy(name: string = DEFAULT_STRATEGY): QueueStrategy<unknown> | undefined {
    return this.fStrategies.get(name)?.strategy;
  }

  /**
   * Registers a readiness check, `queue:<mount>`, for every mount whose
   * strategy talks to a broker, now and for later mounts; `null` removes them.
   * An unmounted strategy takes its check with it.
   *
   * @param {{ critical: boolean; timeout?: number } | null} settings - How to register them
   * @returns {void}
   */
  public enableHealthChecks(settings: { critical: boolean; timeout?: number } | null): void {
    this.fHealth = settings;

    for (const name of this.fStrategies.keys()) {
      this.registerHealthCheck(name);
    }
  }

  /**
   * Checks that the broker behind a mount answers, connecting it first when
   * nothing has used it yet. Resolves without a round trip for a transport
   * that has no broker.
   *
   * @param {string} [name] - Mount name, defaults to `default`
   * @returns {Promise<void>} Resolves once the broker answered
   * @throws {QueueError} When nothing is mounted under the name, or the broker cannot be reached
   */
  public async ping(name: string = DEFAULT_STRATEGY): Promise<void> {
    const mount = this.fStrategies.get(name);

    if (!mount || this.fClosed) {
      throw this.fClosed
        ? QueueErrors.MANAGER_CLOSED({ operation: 'ping' })
        : QueueErrors.STRATEGY_NOT_MOUNTED({ name, operation: 'ping' });
    }

    await this.ensureReady(mount);

    // unmounted or closed meanwhile: the strategy belongs to nobody now
    if (this.fStrategies.get(name) !== mount || this.fClosed) {
      throw QueueErrors.STRATEGY_CLOSED({ name, operation: 'ping' });
    }

    await mount.strategy.ping?.();
  }

  /**
   * Adds a single job to a queue.
   *
   * @template TQueue - Queue the job is added to
   * @template TJob - Name of the job
   * @param {QueueTypes.AddRequest<TQueue, TJob>} request - Queue, job name, payload and per-job options
   * @returns {Promise<QueueTypes.JobRef>} Reference to the published job
   * @throws {QueueError} When no strategy is mounted under the requested name, the manager is closed, or the job
   *   cannot be published
   */
  public async add<TQueue extends QueueTypes.QueueName, TJob extends QueueTypes.JobName<TQueue>>(
    request: QueueTypes.AddRequest<TQueue, TJob>,
  ): Promise<QueueTypes.JobRef> {
    const mount = await this.resolveMount(request.strategy, 'add');
    const queue = request.queue as string;
    const job = request.job as string;

    const options = this.resolveJobOptions(mount, queue, job, request.options, 'add');

    return tracePublish({ strategy: mount.name, queue, job }, 1, async () => {
      try {
        const ref = await mount.strategy.publish(this.createPublishRequest(queue, job, request.payload, options));

        this.metricsFor(mount.name, queue).published++;

        return ref;
      } catch (error) {
        throw error instanceof QueueError
          ? error
          : QueueErrors.PUBLISH_FAILED({ cause: error, metadata: { strategy: mount.name, queue, job } });
      }
    });
  }

  /**
   * Adds many jobs of the same kind to a queue, using the transport's batch API
   * when it has one.
   *
   * @template TQueue - Queue the jobs are added to
   * @template TJob - Name of the jobs
   * @param {QueueTypes.AddManyRequest<TQueue, TJob>} request - Queue, job name, payloads and per-job options
   * @returns {Promise<QueueTypes.JobRef[]>} References to the published jobs, in the same order
   * @throws {QueueError} When no strategy is mounted under the requested name, the manager is closed, or the jobs
   *   cannot be published
   */
  public async addMany<TQueue extends QueueTypes.QueueName, TJob extends QueueTypes.JobName<TQueue>>(
    request: QueueTypes.AddManyRequest<TQueue, TJob>,
  ): Promise<QueueTypes.JobRef[]> {
    if (request.payloads.length === 0) {
      return [];
    }

    const mount = await this.resolveMount(request.strategy, 'addMany');
    const queue = request.queue as string;
    const job = request.job as string;

    const options = this.resolveJobOptions(mount, queue, job, request.options, 'addMany');

    return tracePublish({ strategy: mount.name, queue, job }, request.payloads.length, async () => {
      try {
        const refs = await mount.strategy.publishMany(
          request.payloads.map((payload) => this.createPublishRequest(queue, job, payload, options)),
        );

        this.metricsFor(mount.name, queue).published += refs.length;

        return refs;
      } catch (error) {
        throw error instanceof QueueError
          ? error
          : QueueErrors.PUBLISH_MANY_FAILED({ cause: error, metadata: { strategy: mount.name, queue, job } });
      }
    });
  }

  /**
   * Registers a handler for a single job, or for every job the queue has no
   * other handler for when registered under `*`. The decorators call this, and so
   * can application code building its consumers dynamically.
   *
   * When the manager is already running, the queue starts being consumed right away.
   *
   * @param {QueueTypes.Registration} registration - Queue, job name, handler and its options
   * @returns {void}
   * @throws {QueueError} When a handler for the same job is already registered
   */
  public registerConsumer(registration: QueueTypes.Registration): void {
    const key = this.consumerKey(registration.strategy, registration.queue, registration.job);
    const existing = this.fRegistrations.get(key);

    if (existing) {
      throw QueueErrors.HANDLER_DUPLICATE({
        job: registration.job,
        queue: registration.queue,
        operation: 'register',
        metadata: { registered: existing.source, duplicate: registration.source },
      });
    }

    this.fRegistrations.set(key, registration);
    this.metricsFor(registration.strategy, registration.queue);

    if (this.fStarted) {
      void this.enqueue(() => this.startQueue(registration.strategy, registration.queue));
    }
  }

  /**
   * Registers a lifecycle hook for a queue.
   *
   * @param {'completed' | 'failed'} event - Event to listen for
   * @param {QueueTypes.HookRegistration} registration - Queue, optional job filter and the hook itself
   * @returns {void}
   */
  public registerHook(event: 'completed' | 'failed', registration: QueueTypes.HookRegistration): void {
    this.fHooks[event].push(registration);
  }

  /**
   * Removes a registered handler. The queue stops being consumed once its last
   * handler is gone.
   *
   * @param {Pick<QueueTypes.Registration, 'strategy' | 'queue' | 'job'>} registration - Handler to remove
   * @returns {void}
   */
  public unregisterConsumer(registration: Pick<QueueTypes.Registration, 'strategy' | 'queue' | 'job'>): void {
    const removed = this.fRegistrations.delete(this.consumerKey(registration.strategy, registration.queue, registration.job));

    if (!removed) {
      return;
    }

    const remaining = [...this.fRegistrations.values()].some(
      (entry) => entry.strategy === registration.strategy && entry.queue === registration.queue,
    );

    if (!remaining) {
      void this.enqueue(() => this.stopQueue(registration.strategy, registration.queue));
    }
  }

  /**
   * Removes a registered lifecycle hook.
   *
   * @param {'completed' | 'failed'} event - Event the hook listens for
   * @param {QueueTypes.HookRegistration} registration - The very registration that was registered
   * @returns {void}
   */
  public unregisterHook(event: 'completed' | 'failed', registration: QueueTypes.HookRegistration): void {
    this.fHooks[event] = this.fHooks[event].filter((entry) => entry !== registration);
  }

  /**
   * Connects every mounted strategy and starts consuming every queue that has
   * a handler. Safe to call more than once, queues already running are left alone.
   *
   * @returns {Promise<void>} Resolves once every consumer is running
   */
  public async start(): Promise<void> {
    this.fStarted = true;
    this.fClosed = false;
    this.warnTransientConsumers();

    return this.enqueue(async () => {
      const mounted = [...this.fStrategies.keys()];

      for (const name of mounted) {
        await this.startMount(name);
      }
    });
  }

  /**
   * Warns about `@Consumer()` classes bound as transient. Their `@Job()`
   * handlers only register when the container creates the instance, which the
   * flush does for singletons alone, so their jobs would arrive unhandled.
   *
   * @returns {void}
   */
  protected warnTransientConsumers(): void {
    for (const definition of this.gContainer.services.values()) {
      const value: unknown = definition.serviceValue;

      if (definition.type !== 'CLASS' || typeof value !== 'function' || !getConsumerOptions(value.prototype ?? null)) {
        continue;
      }

      this.gLogger?.warn(
        `Vercube/QueueManager::Consumer "${value.name}" is bound as transient, so its @Job() handlers never register. Bind it with container.bind().`,
      );
    }
  }

  /**
   * Stops every consumer while keeping the connections open, so the application
   * can still publish. In-flight jobs are awaited.
   *
   * @returns {Promise<void>} Resolves once every consumer is stopped
   */
  public async stop(): Promise<void> {
    this.fStarted = false;

    return this.enqueue(async () => {
      const mounted = [...this.fStrategies.keys()];

      for (const name of mounted) {
        await this.stopConsumers(name);
      }
    });
  }

  /**
   * Stops every consumer and closes every connection.
   *
   * @returns {Promise<void>} Resolves once everything is closed
   */
  public async close(): Promise<void> {
    this.fStarted = false;
    this.fClosed = true;

    return this.enqueue(async () => {
      for (const [name, mount] of this.fStrategies) {
        await this.stopConsumers(name);
        await this.closeStrategy(mount);
      }
    });
  }

  /**
   * Waits for the work the manager scheduled in the background: starting or
   * stopping consumers, and retries waiting for their backoff to elapse.
   *
   * @returns {Promise<void>} Resolves once nothing is pending
   */
  public async drain(): Promise<void> {
    await this.fTail;

    while (this.fPendingRetries.size > 0) {
      await Promise.all(this.fPendingRetries);
    }
  }

  /**
   * Reads live counters of a queue straight from the transport.
   *
   * @param {object} params - Queue to read and the strategy to read it from
   * @param {string} params.queue - Queue to read
   * @param {string} [params.strategy] - Mount name, defaults to `default`
   * @returns {Promise<QueueTypes.QueueStats>} The counters the transport reports, empty when it reports none
   */
  public async stats({ queue, strategy }: { queue: string; strategy?: string }): Promise<QueueTypes.QueueStats> {
    const mount = this.fStrategies.get(strategy ?? DEFAULT_STRATEGY);

    if (!mount?.strategy.stats) {
      return {};
    }

    try {
      return await mount.strategy.stats(queue);
    } catch (error) {
      this.gLogger?.warn('Vercube/QueueManager::stats', error);

      return {};
    }
  }

  /**
   * Follows every job this manager finishes, as it finishes it.
   *
   * The listener is called with the same event that goes into the inspection
   * buffer, right after the job settled, so a listener sees a queue live instead
   * of polling it. A listener that throws is reported and kept.
   *
   * @param {QueueTypes.JobListener} listener - Called once per processed job
   * @returns {() => void} Removes the listener again
   */
  public subscribe(listener: QueueTypes.JobListener): () => void {
    this.fListeners.add(listener);

    return () => {
      this.fListeners.delete(listener);
    };
  }

  /**
   * Shows what a queue is holding, without consuming any of it.
   *
   * Only transports that can be read without side effects support this, which
   * they report as the `peek` capability. Everything else returns nothing rather
   * than perturbing the queue: taking delivery of a message to look at it would
   * change delivery counts and compete with the running consumer.
   *
   * @param {object} params - Queue to look at and how much of it to read
   * @param {string} params.queue - Queue to look at
   * @param {string} [params.strategy] - Mount name, defaults to `default`
   * @param {number} [params.limit] - How many messages to read, defaults to 20
   * @param {QueueTypes.PeekState[]} [params.states] - States to read, defaults to waiting, delayed and failed
   * @returns {Promise<QueueTypes.PeekedJob[]>} The messages found, with their payloads rendered
   * @throws {QueueError} When the transport fails to answer
   */
  public async peek({
    queue,
    strategy,
    limit = 20,
    states = ['waiting', 'delayed', 'failed'],
  }: {
    queue: string;
    strategy?: string;
    limit?: number;
    states?: QueueTypes.PeekState[];
  }): Promise<QueueTypes.PeekedJob[]> {
    const mount = this.fStrategies.get(strategy ?? DEFAULT_STRATEGY);

    if (!mount?.strategy.peek) {
      return [];
    }

    const messages = await mount.strategy.peek({ queue, limit: Math.max(1, limit), states });

    return messages.map(({ payload, headers, ...message }) => ({
      ...message,
      payload: previewPayload(payload, this.fDefaults.maxPayloadBytes),
      headers: redactHeaders(headers),
    }));
  }

  /**
   * Describes what the module currently holds: mounted strategies, registered
   * handlers, per-queue counters and the last processed jobs. Used by the devtools.
   *
   * @returns {QueueTypes.Snapshot} The current state of the queue module
   */
  public inspect(): QueueTypes.Snapshot {
    const strategies: QueueTypes.StrategyInfo[] = [...this.fStrategies.values()].map((mount) => ({
      name: mount.name,
      transport: mount.strategy.transport,
      driver: mount.strategy.constructor?.name ?? 'unknown',
      status: this.statusOf(mount),
      capabilities: mount.strategy.capabilities,
      error: mount.error?.message,
    }));

    const consumers: QueueTypes.ConsumerInfo[] = [...this.fRegistrations.values()].map((registration) => ({
      strategy: registration.strategy,
      queue: registration.queue,
      job: registration.job,
      source: registration.source,
      attempts: registration.options.attempts ?? 1,
      timeout: registration.options.timeout,
      validated: Boolean(registration.options.schema),
      running: this.fConsumers.has(this.queueKey(registration.strategy, registration.queue)),
    }));

    return {
      started: this.fStarted,
      strategies,
      consumers,
      metrics: [...this.fMetrics.values()].map((metrics) => ({ ...metrics })),
      events: this.fEvents.map((event) => ({ ...event })),
    };
  }

  /**
   * Processes a single job: routes it to its handler, validates the payload,
   * enforces the timeout, runs the lifecycle hooks and applies the retry policy.
   *
   * The handler registered for the job name wins, and a handler registered under
   * `*` picks up whatever is left.
   *
   * Rejecting tells the strategy the job failed for good, so it can dead-letter it.
   *
   * @param {string} strategy - Mount name the job came from
   * @param {string} queue - Queue the job came from
   * @param {QueueTypes.IncomingJob} incoming - The job as received from the transport
   * @returns {Promise<void>} Resolves when the job may be acknowledged
   * @throws {Error} When the job failed and the transport has to deal with it
   */
  protected process(strategy: string, queue: string, incoming: QueueTypes.IncomingJob): Promise<void> {
    return traceProcess({ strategy, queue, job: incoming.job, attempt: incoming.attempt }, incoming.headers, () =>
      this.processJob(strategy, queue, incoming),
    );
  }

  /**
   * Does the work {@link QueueManager.process} traces.
   *
   * @param {string} strategy - Mount name the job came from
   * @param {string} queue - Queue the job came from
   * @param {QueueTypes.IncomingJob} incoming - The job as received from the transport
   * @returns {Promise<void>} Resolves when the job may be acknowledged
   * @throws {Error} When the job failed and the transport has to deal with it
   */
  protected async processJob(strategy: string, queue: string, incoming: QueueTypes.IncomingJob): Promise<void> {
    const metrics = this.metricsFor(strategy, queue);
    const registration =
      this.fRegistrations.get(this.consumerKey(strategy, queue, incoming.job)) ??
      this.fRegistrations.get(this.consumerKey(strategy, queue, WILDCARD_JOB));

    if (!registration) {
      metrics.unhandled++;
      this.record(
        {
          strategy,
          queue,
          job: incoming.job,
          id: incoming.id,
          attempt: incoming.attempt,
          status: 'unhandled',
          duration: 0,
          error: {
            name: 'QueueError',
            message: `No handler is registered for job "${incoming.job}"`,
            operation: 'process',
            retryable: false,
          },
        },
        incoming.payload,
        incoming.headers,
      );
      this.gLogger?.warn(`Vercube/QueueManager::No handler for job "${incoming.job}" on queue "${queue}"`);
      countOutcome({ queue, job: incoming.job }, 'unhandled');

      if (this.fDefaults.onUnhandled === 'fail') {
        throw QueueErrors.HANDLER_MISSING({ job: incoming.job, operation: 'process', metadata: { strategy, queue } });
      }

      return;
    }

    // The budget may come off the wire, so it is capped: a producer must not be
    // able to turn one poison message into an unbounded republish loop.
    const attempts = Math.min(
      incoming.attempts ?? readNumericHeader(incoming.headers[ATTEMPTS_HEADER], registration.options.attempts ?? 1, MAX_ATTEMPTS),
      MAX_ATTEMPTS,
    );
    const context = this.createContext(strategy, queue, incoming, attempts);
    const started = performance.now();

    metrics.active++;

    try {
      context.payload = await this.validate(registration, incoming.payload, context.job);

      await this.runHandler(registration, context);

      metrics.processed++;
      countOutcome({ queue, job: context.job }, 'completed');
      this.record({
        strategy,
        queue,
        job: context.job,
        id: context.id,
        attempt: context.attempt,
        status: 'completed',
        duration: performance.now() - started,
        source: registration.source,
      });

      await this.runHooks('completed', registration, context);
    } catch (error) {
      await this.handleFailure(asError(error), registration, context, performance.now() - started, incoming.payload);
    } finally {
      metrics.active--;
    }
  }

  /**
   * Applies the failure policy of a job: hooks first, then either a retry the
   * manager schedules itself, or a rejection handing the job back to the transport.
   *
   * @param {Error} error - Error the attempt failed with
   * @param {QueueTypes.Registration} registration - Handler that failed
   * @param {QueueTypes.JobContext} context - Context of the failed attempt
   * @param {number} duration - How long the attempt took, in milliseconds
   * @param {unknown} payload - The payload as it arrived, before the schema transformed it
   * @returns {Promise<void>} Resolves once a retry has been scheduled
   * @throws {Error} The original error, when the transport has to deal with the failure
   */
  protected async handleFailure(
    error: Error,
    registration: QueueTypes.Registration,
    context: QueueTypes.JobContext,
    duration: number,
    payload: unknown = context.payload,
  ): Promise<void> {
    const metrics = this.metricsFor(registration.strategy, registration.queue);

    metrics.failed++;
    metrics.lastError = error.message;

    await this.runHooks('failed', registration, context, error);

    const mount = this.fStrategies.get(registration.strategy);
    const retryable = !(error instanceof QueueError) || error.retryable;
    const canRetry = retryable && context.attempt < context.attempts;

    // transports retrying on their own only need to learn that the attempt failed
    if (mount?.strategy.capabilities.retries || !canRetry) {
      countOutcome({ queue: registration.queue, job: context.job }, 'failed');
      this.record(
        {
          strategy: registration.strategy,
          queue: registration.queue,
          job: context.job,
          id: context.id,
          attempt: context.attempt,
          status: 'failed',
          duration,
          error: this.describeFailure(error),
          source: registration.source,
        },
        context.payload,
        context.headers,
      );

      throw error;
    }

    metrics.retried++;
    countOutcome({ queue: registration.queue, job: context.job }, 'retried');
    this.record(
      {
        strategy: registration.strategy,
        queue: registration.queue,
        job: context.job,
        id: context.id,
        attempt: context.attempt,
        status: 'retried',
        duration,
        error: this.describeFailure(error),
        source: registration.source,
      },
      context.payload,
      context.headers,
    );

    await this.scheduleRetry(registration, context, error, payload);
  }

  /**
   * Publishes the job again for its next attempt, waiting for the backoff first.
   *
   * The wait is handed to the transport when it can delay jobs, and kept on a
   * timer otherwise, so the handler slot is released immediately either way.
   *
   * @param {QueueTypes.Registration} registration - Handler that failed
   * @param {QueueTypes.JobContext} context - Context of the failed attempt
   * @param {Error} error - Error the attempt failed with, reported when the retry cannot be published
   * @param {unknown} payload - The payload as it arrived: the next attempt validates it again, so publishing the
   *   transformed one would transform it twice
   * @returns {Promise<void>} Resolves once the retry exists, or once it has been scheduled on a timer
   * @throws {Error} When the retry could be published right away and the transport refused it
   */
  protected scheduleRetry(
    registration: QueueTypes.Registration,
    context: QueueTypes.JobContext,
    error: Error,
    payload: unknown = context.payload,
  ): Promise<void> {
    // the backoff the job was published with wins over the handler's
    const wait = resolveBackoff(
      readBackoffHeader(context.headers[BACKOFF_HEADER]) ?? registration.options.backoff,
      context.attempt,
    );
    const native = this.fStrategies.get(registration.strategy)?.strategy.capabilities.delay ?? false;

    const headers: Record<string, string> = {
      ...context.headers,
      [ATTEMPT_HEADER]: String(context.attempt + 1),
      [ATTEMPTS_HEADER]: String(context.attempts),
    };

    // What the job was published with, read back off its own headers: a fresh
    // publish is all the transport sees, and a retry that changes partition or
    // drops its priority is not the same job any more.
    const priority = readNumericHeader(headers[PRIORITY_HEADER], 0);
    const options: QueueTypes.JobOptions = {
      ...(native ? { delay: wait } : {}),
      ...(headers[KEY_HEADER] === undefined ? {} : { key: headers[KEY_HEADER] }),
      ...(priority === 0 ? {} : { priority }),
    };

    // A strategy unmounted between the failure and the retry leaves nothing to
    // publish to. Optional chaining would make that look like a published retry,
    // so the attempt would be acknowledged and the job would quietly disappear.
    const publish = (): Promise<QueueTypes.JobRef> => {
      // Looked up when the retry is published rather than when the attempt
      // failed: an unmount during the backoff would otherwise leave this talking
      // to a strategy that has since been closed.
      const mount = this.fStrategies.get(registration.strategy);

      if (!mount) {
        return Promise.reject(
          QueueErrors.STRATEGY_UNMOUNTED_BEFORE_RETRY({
            strategy: registration.strategy,
            operation: 'publish',
            metadata: { queue: registration.queue, job: context.job },
          }),
        );
      }

      // the same goes for a manager closed during the backoff
      if (this.isClosed(mount)) {
        return Promise.reject(QueueErrors.MANAGER_CLOSED({ operation: 'publish' }));
      }

      return mount.strategy.publish({ queue: registration.queue, job: context.job, payload, headers, options });
    };

    // Nothing has to be waited for before the retry can be published, so it is
    // awaited: the transport has not acknowledged this attempt yet, and a
    // publish that fails now becomes its problem instead of a lost job.
    if (native || wait === 0) {
      return Promise.resolve(publish()).then(() => undefined);
    }

    // The backoff is on a timer instead, because holding the handler slot for it
    // would idle the consumer. The attempt is acknowledged before the retry
    // exists, so a failed publish loses the job and is reported as such.
    const pending = delay(wait)
      .then(publish)
      .then(
        () => undefined,
        (publishError: unknown) => {
          this.gLogger?.error('Vercube/QueueManager::Failed to schedule retry', publishError, error);
          this.record(
            {
              strategy: registration.strategy,
              queue: registration.queue,
              job: context.job,
              id: context.id,
              attempt: context.attempt,
              status: 'failed',
              duration: 0,
              error: this.describeFailure(publishError as Error),
              source: registration.source,
            },
            context.payload,
            context.headers,
          );
          countOutcome({ queue: registration.queue, job: context.job }, 'lost');
        },
      );

    this.fPendingRetries.add(pending);
    void pending.finally(() => this.fPendingRetries.delete(pending));

    return Promise.resolve();
  }

  /**
   * Runs a handler, failing the attempt when it outlives its timeout.
   * A timed out handler is not interrupted, it is only stopped being waited for.
   *
   * @param {QueueTypes.Registration} registration - Handler to run
   * @param {QueueTypes.JobContext} context - Context of the attempt
   * @returns {Promise<void>} Resolves once the handler returned
   * @throws {QueueError} When the handler outlives its timeout
   */
  protected async runHandler(registration: QueueTypes.Registration, context: QueueTypes.JobContext): Promise<void> {
    const run = Promise.resolve(registration.handler(context.payload, context));
    const timeout = registration.options.timeout;

    if (!timeout || timeout <= 0) {
      return run;
    }

    let timer: ReturnType<typeof setTimeout> | undefined;

    // The handler is not interrupted by the timeout, only stopped being waited
    // for. Nothing observes it after that, so its eventual rejection would crash
    // the process as an unhandled one.
    run.catch(() => undefined);

    try {
      await Promise.race([
        run,
        new Promise<never>((_, reject) => {
          timer = setTimeout(() => {
            reject(
              QueueErrors.JOB_TIMEOUT({
                job: registration.job,
                timeout,
                metadata: { queue: registration.queue, id: context.id },
              }),
            );
          }, timeout);
        }),
      ]);
    } finally {
      clearTimeout(timer);
    }
  }

  /**
   * Validates a payload against the handler's schema, when it declares one.
   *
   * @param {QueueTypes.Registration} registration - Handler the payload is meant for
   * @param {unknown} payload - Payload as received from the transport
   * @param {string} job - Name of the job being processed, which a wildcard handler does not know upfront
   * @returns {Promise<unknown>} The validated payload, as returned by the schema
   * @throws {QueueError} When the payload does not match the schema, or no validation provider is bound
   */
  protected async validate(registration: QueueTypes.Registration, payload: unknown, job: string): Promise<unknown> {
    const schema = registration.options.schema;

    if (!schema) {
      return payload;
    }

    if (!this.gValidation) {
      throw QueueErrors.VALIDATION_PROVIDER_MISSING({ operation: 'validate', metadata: { queue: registration.queue, job } });
    }

    const result = await this.gValidation.validate(schema, payload);

    if (result.issues) {
      throw QueueErrors.PAYLOAD_INVALID({
        job,
        operation: 'validate',
        metadata: { queue: registration.queue, issues: result.issues },
      });
    }

    return result.value;
  }

  /**
   * Runs the hooks registered for a queue. A hook filtered by job name runs for
   * that job only, unless the filter is `*`. A throwing hook is logged and never
   * changes the outcome of the job.
   *
   * @param {'completed' | 'failed'} event - Event being reported
   * @param {QueueTypes.Registration} registration - Handler the event belongs to
   * @param {QueueTypes.JobContext} context - Context of the attempt
   * @param {Error} [error] - Error of the attempt, for the `failed` event
   * @returns {Promise<void>} Resolves once every hook settled
   */
  protected async runHooks(
    event: 'completed' | 'failed',
    registration: QueueTypes.Registration,
    context: QueueTypes.JobContext,
    error?: Error,
  ): Promise<void> {
    for (const hook of this.fHooks[event]) {
      if (hook.strategy !== registration.strategy || hook.queue !== registration.queue) {
        continue;
      }

      if (hook.job && hook.job !== WILDCARD_JOB && hook.job !== context.job) {
        continue;
      }

      try {
        await (event === 'failed'
          ? (hook.hook as QueueTypes.FailedHook)(error!, context)
          : (hook.hook as QueueTypes.CompletedHook)(context));
      } catch (hookError) {
        this.gLogger?.error(`Vercube/QueueManager::Hook ${hook.source} threw`, hookError);
      }
    }
  }

  /**
   * Connects a mounted strategy and starts consuming every queue it has handlers for.
   * Failures are logged and leave the other mounts untouched.
   *
   * @param {string} name - Mount name
   * @returns {Promise<void>} Resolves once the mount is running
   */
  protected async startMount(name: string): Promise<void> {
    const mount = this.fStrategies.get(name);

    if (!mount) {
      return;
    }

    try {
      await this.ensureReady(mount);
    } catch {
      // ensureReady already stored and logged the failure
      return;
    }

    const queues = new Set(
      [...this.fRegistrations.values()].filter((entry) => entry.strategy === name).map((entry) => entry.queue),
    );

    for (const queue of queues) {
      await this.startQueue(name, queue);
    }
  }

  /**
   * Starts consuming a single queue, unless it is already being consumed.
   *
   * @param {string} strategy - Mount name
   * @param {string} queue - Queue to consume
   * @returns {Promise<void>} Resolves once the consumer is running
   */
  protected async startQueue(strategy: string, queue: string): Promise<void> {
    const key = this.queueKey(strategy, queue);
    const mount = this.fStrategies.get(strategy);

    if (!mount || !this.fStarted) {
      return;
    }

    const registrations = [...this.fRegistrations.values()].filter(
      (entry) => entry.strategy === strategy && entry.queue === queue,
    );

    if (registrations.length === 0) {
      return;
    }

    const concurrency = Math.max(this.fDefaults.concurrency, ...registrations.map((entry) => entry.concurrency ?? 0));
    const running = this.fConsumers.get(key);

    if (running) {
      // A handler registered after the queue started consuming may ask for more
      // than the transport was told. The highest request wins, so the consumer
      // is replaced; asking for no more than it already has changes nothing.
      if (running.concurrency >= concurrency) {
        return;
      }

      await this.stopQueue(strategy, queue);
    }

    try {
      await this.consumeQueue(mount, queue, concurrency);
    } catch (error) {
      this.gLogger?.error(`Vercube/QueueManager::Failed to consume queue "${queue}"`, error);

      if (!running) {
        return;
      }

      // A raise stopped a consumer that was working. Leaving the queue idle
      // because the replacement failed is worse than running it at the rate it
      // was already running at, so it goes back the way it was.
      try {
        await this.consumeQueue(mount, queue, running.concurrency);
      } catch (restoreError) {
        this.gLogger?.error(`Vercube/QueueManager::Failed to restore the consumer of "${queue}"`, restoreError);
      }
    }
  }

  /**
   * Starts consuming a queue at a given concurrency and records the handle.
   *
   * @param {QueueTypes.MountedStrategy} mount - Mount the queue lives on
   * @param {string} queue - Queue to consume
   * @param {number} concurrency - How many jobs the transport may hand over at once
   * @returns {Promise<void>} Resolves once the transport is delivering
   * @throws {Error} When the strategy cannot start consuming
   */
  private async consumeQueue(mount: QueueTypes.MountedStrategy, queue: string, concurrency: number): Promise<void> {
    await this.ensureReady(mount);

    const handle = await mount.strategy.consume({
      queue,
      concurrency,
      dispatch: (job) => this.process(mount.name, queue, job),
    });

    this.fConsumers.set(this.queueKey(mount.name, queue), { handle, concurrency });
  }

  /**
   * Stops every consumer of a mount.
   *
   * @param {string} strategy - Mount name
   * @returns {Promise<void>} Resolves once every consumer is stopped
   */
  protected async stopConsumers(strategy: string): Promise<void> {
    const running = [...this.fConsumers];

    for (const [key, consumer] of running) {
      if (key === this.queueKey(strategy, consumer.handle.queue)) {
        await this.stopQueue(strategy, consumer.handle.queue);
      }
    }
  }

  /**
   * Stops the consumer of a single queue, waiting for its in-flight jobs.
   *
   * @param {string} strategy - Mount name
   * @param {string} queue - Queue whose consumer is stopped
   * @returns {Promise<void>} Resolves once the consumer is stopped
   */
  protected async stopQueue(strategy: string, queue: string): Promise<void> {
    const key = this.queueKey(strategy, queue);
    const consumer = this.fConsumers.get(key);

    if (!consumer) {
      return;
    }

    try {
      await consumer.handle.stop();
    } catch (error) {
      this.gLogger?.error(`Vercube/QueueManager::Failed to stop consumer of "${queue}"`, error);
    }

    this.fConsumers.delete(key);
  }

  /**
   * Closes a strategy, keeping a failure from breaking a shutdown sequence.
   *
   * @param {QueueTypes.MountedStrategy} mount - Mount to close
   * @returns {Promise<void>} Resolves once the strategy is closed
   */
  protected async closeStrategy(mount: QueueTypes.MountedStrategy<any>): Promise<void> {
    if (!mount.ready) {
      return;
    }

    // Cleared first: a job published while the strategy closes is refused
    // instead of being handed to a connection that is going away.
    mount.ready = undefined;

    await this.closeQuietly(mount);
  }

  /**
   * Closes the strategy of a mount and reports a failure instead of throwing it.
   *
   * @param {QueueTypes.MountedStrategy} mount - Mount whose strategy is closed
   * @returns {Promise<void>} Resolves once the strategy is closed, or once the failure was reported
   */
  protected async closeQuietly(mount: QueueTypes.MountedStrategy<any>): Promise<void> {
    try {
      await mount.strategy.close();
    } catch (error) {
      this.gLogger?.error(`Vercube/QueueManager::Failed to close strategy "${mount.name}"`, error);
    }
  }

  /**
   * Whether the manager was closed and is done with a mount. A job still running
   * while the application shuts down may publish: its mount closes after it.
   *
   * @param {QueueTypes.MountedStrategy} mount - Mount to look at
   * @returns {boolean} True when nothing may use the mount any more
   */
  protected isClosed(mount: QueueTypes.MountedStrategy<any>): boolean {
    return this.fClosed && !mount.ready;
  }

  /**
   * Registers, replaces or removes the health check of a mount.
   *
   * @param {string} name - Mount name
   * @returns {void}
   */
  protected registerHealthCheck(name: string): void {
    this.fHealthChecks.get(name)?.();
    this.fHealthChecks.delete(name);

    const strategy = this.fStrategies.get(name)?.strategy;

    if (!this.gHealth || !this.fHealth || typeof strategy?.ping !== 'function') {
      return;
    }

    this.fHealthChecks.set(name, this.gHealth.register({ name: `queue:${name}`, ...this.fHealth, check: () => this.ping(name) }));
  }

  /**
   * Initializes a strategy once, reusing the same promise for every later call.
   *
   * @param {QueueTypes.MountedStrategy} mount - Mount to initialize
   * @returns {Promise<void>} Resolves once the strategy is ready
   * @throws {QueueError} When the strategy cannot be initialized
   */
  protected async ensureReady(mount: QueueTypes.MountedStrategy<any>): Promise<void> {
    if (mount.ready) {
      return mount.ready;
    }

    // an async wrapper turns a strategy throwing synchronously into a rejection
    const ready = (async () => mount.strategy.initialize(mount.initOptions))().then(
      async () => {
        mount.error = undefined;

        // closed while it was still connecting, so nothing else closes what it has just opened
        if (!mount.ready) {
          await this.closeQuietly(mount);

          throw QueueErrors.STRATEGY_CLOSED({ name: mount.name, operation: 'initialize' });
        }
      },
      (error: Error) => {
        if (mount.ready === ready) {
          mount.ready = undefined;
        }

        mount.error = error;
        this.gLogger?.error(`Vercube/QueueManager::Failed to initialize strategy "${mount.name}"`, error);

        throw error instanceof QueueError
          ? error
          : QueueErrors.STRATEGY_INIT_FAILED({ name: mount.name, cause: error, metadata: { strategy: mount.name } });
      },
    );

    mount.ready = ready;

    return ready;
  }

  /**
   * Resolves a mount by name and makes sure it is connected.
   *
   * @param {string} [name] - Mount name, defaults to `default`
   * @param {string} operation - Operation asking for the mount, reported in the error
   * @returns {Promise<QueueTypes.MountedStrategy>} The ready mount
   * @throws {QueueError} When nothing is mounted under that name, the manager is closed, or it cannot connect
   */
  protected async resolveMount(name: string | undefined, operation: string): Promise<QueueTypes.MountedStrategy<any>> {
    const mountName = name ?? DEFAULT_STRATEGY;
    const mount = this.fStrategies.get(mountName);

    if (!mount) {
      throw QueueErrors.STRATEGY_UNKNOWN({
        name: mountName,
        operation,
        metadata: { mounted: [...this.fStrategies.keys()] },
      });
    }

    // connecting again would leave a connection nothing closes
    if (this.isClosed(mount)) {
      throw QueueErrors.MANAGER_CLOSED({ operation });
    }

    await this.ensureReady(mount);

    return mount;
  }

  /**
   * Completes the options of a job about to be published: attempts and backoff
   * fall back to the ones its handler registered with, as a broker retrying on
   * its own (BullMQ) only knows what the job was published with.
   *
   * @param {Mount} mount - Strategy the job is published to
   * @param {string} queue - Queue the job goes to
   * @param {string} job - Name of the job
   * @param {QueueTypes.JobOptions} [options] - Per-job options
   * @param {string} operation - Operation publishing it, reported in errors
   * @returns {QueueTypes.JobOptions} The options to publish with
   * @throws {QueueError} When the job asks for a delay the transport cannot honour
   */
  protected resolveJobOptions(
    mount: { name: string; strategy: QueueStrategy<unknown> },
    queue: string,
    job: string,
    options: QueueTypes.JobOptions = {},
    operation: string,
  ): QueueTypes.JobOptions {
    // Delaying in this process would lose the job on a restart, so it is refused instead.
    if (options.delay !== undefined && options.delay > 0 && !mount.strategy.capabilities.delay) {
      throw QueueErrors.DELAY_UNSUPPORTED({
        transport: mount.strategy.transport,
        operation,
        metadata: { strategy: mount.name, queue, job },
      });
    }

    const handler = (
      this.fRegistrations.get(this.consumerKey(mount.name, queue, job)) ??
      this.fRegistrations.get(this.consumerKey(mount.name, queue, WILDCARD_JOB))
    )?.options;

    const attempts = options.attempts ?? handler?.attempts;
    const backoff = options.backoff ?? handler?.backoff;

    return {
      ...options,
      ...(attempts === undefined ? {} : { attempts }),
      ...(backoff === undefined ? {} : { backoff }),
    };
  }

  /**
   * Builds the transport-facing shape of a job, adding the headers the module
   * needs to route and retry it.
   *
   * @param {string} queue - Queue the job goes to
   * @param {string} job - Name of the job
   * @param {unknown} payload - Payload of the job
   * @param {QueueTypes.JobOptions} [options] - Per-job options
   * @returns {QueueTypes.PublishRequest} The job as a strategy expects it
   */
  protected createPublishRequest(
    queue: string,
    job: string,
    payload: unknown,
    options: QueueTypes.JobOptions = {},
  ): QueueTypes.PublishRequest {
    const headers: Record<string, string> = {
      ...options.headers,
      [JOB_HEADER]: job,
      [ATTEMPT_HEADER]: '1',
    };

    if (options.attempts && options.attempts > 1) {
      headers[ATTEMPTS_HEADER] = String(options.attempts);
    }

    // A retry is a fresh publish, and the transport only sees what it is given.
    // Without these a Kafka retry lands on another partition and a RabbitMQ one
    // loses its priority.
    if (options.key !== undefined) {
      headers[KEY_HEADER] = options.key;
    }

    if (options.priority !== undefined) {
      headers[PRIORITY_HEADER] = String(options.priority);
    }

    // Transports without native retries republish a failed job, and only the
    // headers survive that: the backoff it was published with has to travel too.
    if (options.backoff !== undefined) {
      headers[BACKOFF_HEADER] = JSON.stringify(options.backoff);
    }

    // Carries the publishing trace into the consumer, wherever it runs. Retries
    // reuse these headers, so every attempt stays in the trace that queued it.
    injectTraceContext(headers);

    return { queue, job, payload, headers, options };
  }

  /**
   * Builds the context a handler and its hooks receive.
   *
   * @param {string} strategy - Mount name the job came from
   * @param {string} queue - Queue the job came from
   * @param {QueueTypes.IncomingJob} incoming - The job as received from the transport
   * @param {number} attempts - Total attempts this job may take
   * @returns {QueueTypes.JobContext} The context of this attempt
   */
  protected createContext(
    strategy: string,
    queue: string,
    incoming: QueueTypes.IncomingJob,
    attempts: number,
  ): QueueTypes.JobContext {
    const logger = this.gLogger;

    return {
      id: incoming.id,
      job: incoming.job,
      queue,
      strategy,
      attempt: incoming.attempt,
      attempts,
      payload: incoming.payload,
      headers: incoming.headers,
      raw: incoming.raw,
      logger:
        typeof logger?.child === 'function'
          ? logger.child({ queue, job: incoming.job, jobId: incoming.id, attempt: incoming.attempt })
          : logger,
      updateProgress: async (progress) => {
        await incoming.updateProgress?.(progress);
      },
    };
  }

  /**
   * Returns the counters of a queue, creating them on first use.
   *
   * @param {string} strategy - Mount name
   * @param {string} queue - Queue name
   * @returns {QueueTypes.QueueMetrics} The mutable counters of that queue
   */
  protected metricsFor(strategy: string, queue: string): QueueTypes.QueueMetrics {
    const key = this.queueKey(strategy, queue);
    let metrics = this.fMetrics.get(key);

    if (!metrics) {
      metrics = { strategy, queue, published: 0, processed: 0, failed: 0, retried: 0, unhandled: 0, active: 0 };
      this.fMetrics.set(key, metrics);
    }

    return metrics;
  }

  /**
   * Appends a processed job to the inspection buffer, dropping the oldest entry
   * once the buffer is full.
   *
   * The payload and headers of a failure are kept only while `capturePayloads`
   * is on, and never for a job that completed: that is where the volume is, and
   * a job that worked has nothing to diagnose.
   *
   * @param {Omit<QueueTypes.JobEvent, 'at'>} event - The processed job
   * @param {unknown} [payload] - Payload of the attempt, kept when capturing is on
   * @param {Record<string, string>} [headers] - Headers of the attempt, kept when capturing is on
   * @returns {void}
   */
  protected record(event: Omit<QueueTypes.JobEvent, 'at'>, payload?: unknown, headers?: Record<string, string>): void {
    const captured =
      this.fDefaults.capturePayloads && event.status !== 'completed'
        ? {
            payload: previewPayload(payload, this.fDefaults.maxPayloadBytes),
            headers: headers ? redactHeaders(headers) : undefined,
          }
        : {};

    const recorded: QueueTypes.JobEvent = { ...event, ...captured, at: Date.now() };

    // listeners are told even when no buffer is kept, so a live view keeps working
    for (const listener of this.fListeners) {
      try {
        listener(recorded);
      } catch (error) {
        this.gLogger?.error('Vercube/QueueManager::Job listener threw', error);
      }
    }

    if (this.fDefaults.maxEvents <= 0) {
      return;
    }

    this.fEvents.unshift(recorded);

    if (this.fEvents.length > this.fDefaults.maxEvents) {
      this.fEvents.length = this.fDefaults.maxEvents;
    }
  }

  /**
   * Describes an error for the inspection buffer: its name, message and a capped
   * stack, plus what this module knows about it when it raised the error itself.
   *
   * @param {Error} error - Error the attempt failed with
   * @returns {QueueTypes.JobFailure} The failure, ready to be inspected
   */
  protected describeFailure(error: Error): QueueTypes.JobFailure {
    const failure: QueueTypes.JobFailure = {
      name: error.name || 'Error',
      message: error.message,
      stack: error.stack?.slice(0, this.fDefaults.maxPayloadBytes),
    };

    if (error instanceof QueueError) {
      failure.operation = error.operation;
      failure.retryable = error.retryable;
    }

    return failure;
  }

  /**
   * Reports the state of a mount for the devtools.
   *
   * @param {QueueTypes.MountedStrategy} mount - Mount to describe
   * @returns {QueueTypes.StrategyStatus} What the mount is currently doing
   */
  protected statusOf(mount: QueueTypes.MountedStrategy<any>): QueueTypes.StrategyStatus {
    if (mount.error) {
      return 'error';
    }

    return mount.ready ? 'ready' : 'idle';
  }

  /**
   * Runs a piece of lifecycle work after everything scheduled before it, so
   * consumers are never started or stopped concurrently.
   *
   * @param {() => Promise<void>} task - Work to run
   * @returns {Promise<void>} Resolves once this task ran
   */
  protected enqueue(task: () => Promise<void>): Promise<void> {
    const tail = this.fTail.then(task, task);

    this.fTail = tail.catch(() => undefined);

    return tail;
  }

  /**
   * Key a handler is registered under.
   *
   * @param {string} strategy - Mount name
   * @param {string} queue - Queue name
   * @param {string} job - Job name
   * @returns {string} The registration key
   */
  protected consumerKey(strategy: string, queue: string, job: string): string {
    return `${strategy}::${queue}::${job}`;
  }

  /**
   * Key a queue is tracked under.
   *
   * @param {string} strategy - Mount name
   * @param {string} queue - Queue name
   * @returns {string} The queue key
   */
  protected queueKey(strategy: string, queue: string): string {
    return `${strategy}::${queue}`;
  }

  /**
   * Starts the consumers once the container is initialized, so every handler
   * registered by a decorator is known before the first job is received.
   *
   * @returns {void}
   */
  @Init()
  protected init(): void {
    // decorators register their handlers while the container is being flushed,
    // a microtask lands right after that
    queueMicrotask(() => {
      // Read here rather than above: the plugin configures the manager after the
      // container built it, so `autoStart: false` is not known yet at that point
      // and a producer-only process would start consuming anyway.
      if (!this.fDefaults.autoStart) {
        return;
      }

      void this.start().catch((error) => this.gLogger?.error('Vercube/QueueManager::Failed to start', error));
    });
  }

  /**
   * Closes every connection when the container is torn down.
   *
   * @returns {Promise<void>} Resolves once closed, awaited by `container.dispose()`
   */
  @Destroy()
  protected destroy(): Promise<void> {
    return this.close().catch((error) => this.gLogger?.error('Vercube/QueueManager::Failed to close', error));
  }
}
