import { InjectOptional } from '@vercube/di';
import { Logger } from '@vercube/logger';
import { connect } from 'amqplib';
import { QueueErrors } from '../Errors/Catalog';
import { QueueError } from '../Errors/QueueError';
import { QueueStrategy } from '../Services/QueueStrategy';
import {
  ATTEMPT_HEADER,
  decodePayload,
  encodePayload,
  generateJobId,
  JOB_HEADER,
  normalizeHeaders,
  readNumericHeader,
} from '../Utils/Job';
import type { QueueTypes } from '../Types/QueueTypes';
import type {
  Channel,
  ChannelModel,
  ConsumeMessage,
  Options,
  RecoveringChannelModel,
  RecoveryOptions,
  SocketOptions,
} from 'amqplib';

/** Options the RabbitMQ strategy connects with. */
export interface RabbitMQStrategyOptions {
  /** Broker to connect to, as an `amqp://` URL or as connection fields. */
  url: string | Options.Connect;

  /** Socket options handed to amqplib. */
  socketOptions?: SocketOptions;

  /**
   * Automatic reconnection, on by default. Pass options to tune the backoff,
   * or false to fail fast instead.
   * @default true
   */
  recovery?: RecoveryOptions | boolean;

  /**
   * Options every queue is asserted with.
   * @default { durable: true }
   */
  queueOptions?: Options.AssertQueue;

  /**
   * Options every message is published with.
   * @default { persistent: true }
   */
  publishOptions?: Options.Publish;

  /**
   * Number of unacknowledged messages a consumer may hold. Defaults to the
   * concurrency the consumer was started with.
   */
  prefetch?: number;
}

/** A running consumer of a single queue. */
interface RabbitConsumer {
  channel: Channel;
  tag: string;
  active: number;
  stopping: boolean;
  /** Set once nothing is delivered any more, which may happen before the consumer is installed. */
  closed: boolean;
}

/** How long to wait before a consumer whose channel closed is started again; doubles with every attempt. */
const RESTART_DELAY = 1000;

/** The longest wait between two attempts to start a consumer again. */
const MAX_RESTART_DELAY = 30_000;

/**
 * RabbitMQ backed queue implementation.
 *
 * Jobs are plain AMQP messages: the job name travels in the message `type`
 * property, the module's bookkeeping in the headers, and the payload as JSON.
 * RabbitMQ has no notion of attempts or delays, so the manager owns them - which
 * also means a job that has run out of attempts is nacked without requeue, and
 * ends up wherever the queue's dead letter exchange points.
 *
 * @example
 * ```ts
 * await queueManager.mount({
 *   strategy: RabbitMQStrategy,
 *   initOptions: { url: 'amqp://localhost' },
 * });
 * ```
 *
 * @example
 * ```ts
 * // a queue that dead-letters what it cannot process
 * await queueManager.mount({
 *   strategy: RabbitMQStrategy,
 *   initOptions: {
 *     url: 'amqp://localhost',
 *     queueOptions: { durable: true, deadLetterExchange: 'failed' },
 *   },
 * });
 * ```
 */
export class RabbitMQStrategy extends QueueStrategy<RabbitMQStrategyOptions> {
  /** Transport this strategy talks to. */
  public readonly transport: string = 'rabbitmq';

  /** Logger instance */
  @InjectOptional(Logger)
  private gLogger!: Logger | null;

  /** Options the strategy was initialized with */
  private fOptions: RabbitMQStrategyOptions | null = null;

  /** The connection, recovering on its own unless recovery was turned off */
  private fConnection: ChannelModel | RecoveringChannelModel | null = null;

  /** Whether the broker is gone: set while a recovery is under way, and for good once there is none */
  private fDisconnected: boolean = false;

  /** Channel every publish goes through, null until the first one and again once it closed */
  private fPublishChannel: Channel | null = null;

  /** The publish channel being opened, so jobs published together share one */
  private fPublishOpening: Promise<Channel> | null = null;

  /** Running consumers, indexed by queue name */
  private fConsumers: Map<string, RabbitConsumer> = new Map();

  /**
   * Queues the application asked to consume, indexed by queue name.
   *
   * Kept apart from {@link RabbitMQStrategy.fConsumers}, which holds the live
   * channels: those belong to one connection and are thrown away when it is
   * replaced, while what should be consumed does not change with a reconnect.
   */
  private fRequests: Map<string, QueueTypes.ConsumeRequest> = new Map();

  /**
   * Bumped on every connection. A consumer that finishes starting after its
   * connection was replaced belongs to a dead one and is discarded.
   */
  private fGeneration: number = 0;

  /** Queues asserted on the current connection for publishing, or being asserted */
  private fAsserted: Map<string, Promise<void>> = new Map();

  /**
   * RabbitMQ carries priorities and message counts, while attempts and delays
   * are left to the manager.
   *
   * @returns {QueueTypes.Capabilities} What this strategy supports
   */
  public override get capabilities(): QueueTypes.Capabilities {
    return {
      retries: false,
      delay: false,
      priority: true,
      progress: false,
      stats: true,
      peek: false,
    };
  }

  /**
   * Opens the connection to the broker.
   *
   * @param {RabbitMQStrategyOptions} options - Broker to connect to and the defaults to use
   * @returns {Promise<void>} Resolves once the connection is open
   * @throws {QueueError} When no broker is given, or the connection cannot be opened
   */
  public async initialize(options: RabbitMQStrategyOptions): Promise<void> {
    if (!options?.url) {
      throw QueueErrors.RABBITMQ_URL_MISSING();
    }

    this.fOptions = options;
    this.fDisconnected = false;

    const recovery = options.recovery ?? true;

    try {
      this.fConnection = await (recovery
        ? connect(options.url, { ...options.socketOptions, recovery: recovery === true ? {} : recovery })
        : connect(options.url, options.socketOptions));
    } catch (error) {
      throw error instanceof QueueError ? error : QueueErrors.RABBITMQ_CONNECT_FAILED({ cause: error });
    }

    const connection = this.fConnection;

    connection.on('error', (error: Error) => {
      this.gLogger?.error('Vercube/RabbitMQStrategy::Connection failed', error);
    });

    // the first one is followed by `connect`, the others by nothing
    connection.on('disconnect', (error?: Error) => {
      this.fDisconnected = true;
      this.gLogger?.warn('Vercube/RabbitMQStrategy::Connection lost, waiting for the broker', error);
    });
    connection.on('reconnect-failed', (error: Error) => this.lost(connection, error));
    connection.on('close', (error?: Error) => this.lost(connection, error));

    // A recovered connection starts from an empty topology, so assert everything
    // again. The consumer channels belonged to the dead connection, so they are
    // dropped and started again on the new one, otherwise the process stays up
    // with every consumer silently detached.
    connection.on('connect', () => {
      this.fDisconnected = false;
      this.fAsserted.clear();
      this.fPublishChannel = null;
      this.fPublishOpening = null;
      this.fConsumers.clear();
      this.fGeneration++;
      this.gLogger?.info('Vercube/RabbitMQStrategy::Connected again');

      // Read from what the application asked for rather than from what was
      // running, so a reconnect arriving while the previous one is still
      // starting consumers still knows about every queue.
      for (const request of this.fRequests.values()) {
        void this.resume(request, this.fGeneration);
      }
    });
  }

  /**
   * Sends a job to a queue.
   *
   * @param {QueueTypes.PublishRequest} request - Job to publish
   * @returns {Promise<QueueTypes.JobRef>} Reference to the published job
   * @throws {QueueError} When the job cannot be sent
   */
  public async publish(request: QueueTypes.PublishRequest): Promise<QueueTypes.JobRef> {
    const options = this.requireOptions('publish');

    try {
      await this.assertQueue(request.queue);

      const channel = await this.publishChannel();
      const id = request.options.jobId ?? generateJobId();
      const written = channel.sendToQueue(request.queue, encodePayload(request.payload), {
        persistent: true,
        ...options.publishOptions,
        headers: request.headers,
        type: request.job,
        messageId: id,
        priority: toAmqpPriority(request.options.priority, options.queueOptions),
        correlationId: request.options.key,
      });

      if (!written) {
        // The channel buffer is full, let it flush before returning. A channel
        // that errors or closes instead never emits `drain`, so those settle the
        // wait as well rather than leaving the publisher hanging forever.
        await new Promise<void>((resolve, reject) => {
          const drained = (): void => settle();
          const failed = (channelError: Error): void => settle(channelError);
          const closed = (): void => settle(QueueErrors.RABBITMQ_CHANNEL_CLOSED());

          // Whichever of the three arrives first wins. The two that did not fire
          // have to be taken off again: the publish channel is long lived, so a
          // pair left behind per backpressed publish would grow without bound.
          const settle = (error?: Error): void => {
            channel.removeListener('drain', drained);
            channel.removeListener('error', failed);
            channel.removeListener('close', closed);

            if (error) {
              reject(error);
            } else {
              resolve();
            }
          };

          channel.once('drain', drained);
          channel.once('error', failed);
          channel.once('close', closed);
        });
      }

      return { id, queue: request.queue, job: request.job, strategy: this.transport };
    } catch (error) {
      throw error instanceof QueueError
        ? error
        : QueueErrors.RABBITMQ_PUBLISH_FAILED({ cause: error, metadata: { queue: request.queue, job: request.job } });
    }
  }

  /**
   * Starts consuming a queue on its own channel, so its prefetch is its own.
   *
   * A job whose dispatch rejects is nacked without requeue: the manager has
   * already decided it is not worth another attempt.
   *
   * @param {QueueTypes.ConsumeRequest} request - Queue to consume, its concurrency and the dispatch callback
   * @returns {Promise<QueueTypes.ConsumerHandle>} Handle used to stop the consumer again
   * @throws {QueueError} When the consumer cannot be started
   */
  public async consume(request: QueueTypes.ConsumeRequest): Promise<QueueTypes.ConsumerHandle> {
    const generation = this.fGeneration;

    this.fRequests.set(request.queue, request);

    try {
      // A reconnect during startup is not a failure: it already read this queue
      // out of the ledger above and is starting it on the new connection, so the
      // queue has to stay in the ledger and the caller has to see a success.
      // That holds whether this attempt returns or throws, because a startup
      // against a connection that has just been replaced is expected to throw.
      await this.startConsumer(request, generation);
    } catch (error) {
      if (generation !== this.fGeneration) {
        return { queue: request.queue, stop: () => this.stopConsumer(request.queue) };
      }

      this.fRequests.delete(request.queue);

      throw error instanceof QueueError
        ? error
        : QueueErrors.RABBITMQ_CONSUME_FAILED({ cause: error, metadata: { queue: request.queue } });
    }

    return {
      queue: request.queue,
      stop: () => this.stopConsumer(request.queue),
    };
  }

  /**
   * Opens a channel for a queue and starts delivering its messages.
   *
   * @param {QueueTypes.ConsumeRequest} request - Queue to consume, its concurrency and the dispatch callback
   * @param {number} generation - Connection this consumer is being started for
   * @returns {Promise<boolean>} Whether the consumer was installed, false when it was no longer wanted
   * @throws {Error} When the channel or the consumer cannot be created
   */
  private async startConsumer(request: QueueTypes.ConsumeRequest, generation: number): Promise<boolean> {
    const options = this.requireOptions('consume');
    const channel = await this.openChannel(this.requireConnection('consume'), (error) => {
      this.gLogger?.error(`Vercube/RabbitMQStrategy::Channel consuming "${request.queue}" failed`, error);
    });

    try {
      // While the broker is away the channel only opens once it is back. The
      // recovery has started this consumer then, and a second one would take
      // messages only to hand them back.
      if (generation !== this.fGeneration) {
        await channel.close().catch(() => undefined);

        return false;
      }

      await channel.assertQueue(request.queue, this.queueOptions());
      await channel.prefetch(options.prefetch ?? Math.max(1, request.concurrency));

      // Created before consuming and handed to every delivery: the backlog can
      // arrive before `consume()` resolves, and a message nobody could ack would
      // hold its prefetch slot forever.
      const consumer: RabbitConsumer = { channel, tag: '', active: 0, stopping: false, closed: false };

      channel.once('close', () => {
        consumer.closed = true;
        this.consumerClosed(request, consumer);
      });

      const reply = await channel.consume(request.queue, (message: ConsumeMessage | null) => {
        if (!message) {
          this.gLogger?.warn(`Vercube/RabbitMQStrategy::Consumer of "${request.queue}" was cancelled by the broker`);
          this.consumerCancelled(request, consumer);

          return;
        }

        void this.handle(request, message, consumer);
      });

      consumer.tag = reply.consumerTag;

      // The queue may have been stopped, or the connection replaced again, while
      // the broker was answering. Installing this consumer now would revive a
      // stopped one, or attach a channel of a connection that is already gone.
      // Neither is a failure: the caller asked for something that has since been
      // withdrawn, or the recovery for the newer connection now owns this queue.
      if (generation !== this.fGeneration || !this.fRequests.has(request.queue)) {
        await channel.close().catch(() => undefined);

        return false;
      }

      this.fConsumers.set(request.queue, consumer);

      if (consumer.closed) {
        this.consumerClosed(request, consumer);
      }

      return true;
    } catch (error) {
      // Nothing tracks this channel yet, and a recovery retries the whole thing,
      // so leaving it open leaks one channel per attempt on the same connection.
      await channel.close().catch(() => undefined);

      throw error;
    }
  }

  /**
   * Starts a consumer again whose channel is gone while the connection stayed up,
   * as RabbitMQ does when a job is not acknowledged within its `consumer_timeout`.
   * The process would keep running with that queue silently left alone otherwise.
   *
   * @param {QueueTypes.ConsumeRequest} request - What the consumer was started with
   * @param {RabbitConsumer} consumer - Consumer whose channel closed
   * @returns {void}
   */
  private consumerClosed(request: QueueTypes.ConsumeRequest, consumer: RabbitConsumer): void {
    // stopped on purpose, or not installed yet
    if (consumer.stopping || this.fConsumers.get(request.queue) !== consumer) {
      return;
    }

    this.fConsumers.delete(request.queue);
    this.scheduleRestart(request, this.fGeneration, 1);
  }

  /**
   * Starts a consumer again that the broker cancelled, which it does when the
   * queue was deleted or moved to another node. The channel stays open then, so
   * it is closed here, once the jobs it still runs are settled.
   *
   * @param {QueueTypes.ConsumeRequest} request - What the consumer was started with
   * @param {RabbitConsumer} consumer - Consumer that was cancelled
   * @returns {void}
   */
  private consumerCancelled(request: QueueTypes.ConsumeRequest, consumer: RabbitConsumer): void {
    // the queue may be gone, and a job sent to a missing queue is dropped silently
    this.fAsserted.delete(request.queue);

    consumer.closed = true;
    this.consumerClosed(request, consumer);

    void this.settled(consumer)
      .then(() => consumer.channel.close())
      .catch(() => undefined);
  }

  /**
   * Waits for the jobs a consumer is still running.
   *
   * @param {RabbitConsumer} consumer - Consumer to wait for
   * @returns {Promise<void>} Resolves once none is running
   */
  private async settled(consumer: RabbitConsumer): Promise<void> {
    while (consumer.active > 0) {
      await new Promise((resolve) => setTimeout(resolve, 10));
    }
  }

  /**
   * Starts a consumer again after a pause that grows with every attempt.
   *
   * @param {QueueTypes.ConsumeRequest} request - What the consumer was started with
   * @param {number} generation - Connection it was running on
   * @param {number} attempt - Which attempt this is, starting at one
   * @returns {void}
   */
  private scheduleRestart(request: QueueTypes.ConsumeRequest, generation: number, attempt: number): void {
    const timer = setTimeout(
      () => {
        const wanted = this.fRequests.get(request.queue) === request && !this.fConsumers.has(request.queue);

        // When the whole connection went down, the recovery starts every consumer.
        if (wanted && generation === this.fGeneration && !this.fDisconnected) {
          void this.resume(request, generation, attempt);
        }
      },
      Math.min(RESTART_DELAY * 2 ** (attempt - 1), MAX_RESTART_DELAY),
    );

    timer.unref?.();
  }

  /**
   * Starts a consumer again, on a recovered connection or after its channel closed.
   *
   * Failing here is reported rather than thrown: nothing is waiting on it, and a
   * queue that cannot be consumed again has to be visible. It is tried again
   * later, as the queue is still meant to be consumed.
   *
   * @param {QueueTypes.ConsumeRequest} request - What the consumer was started with
   * @param {number} generation - Connection the consumer is started on
   * @param {number} [attempt] - How many attempts were made on this connection before
   * @returns {Promise<void>} Resolves once the consumer is running again, or once the failure was reported
   */
  private async resume(request: QueueTypes.ConsumeRequest, generation: number, attempt: number = 0): Promise<void> {
    try {
      // A false return means the queue was stopped, or a newer connection took
      // over, in the time it took the broker to answer. Both are fine here.
      await this.startConsumer(request, generation);
    } catch (error) {
      this.gLogger?.error(`Vercube/RabbitMQStrategy::Failed to consume "${request.queue}" again`, error);
      this.scheduleRestart(request, generation, attempt + 1);
    }
  }

  /**
   * Notes that the connection is gone and nothing will bring it back: recovery
   * is off, or it ran out of attempts.
   *
   * @param {ChannelModel | RecoveringChannelModel} connection - Connection that closed
   * @param {Error} [error] - Why it closed
   * @returns {void}
   */
  private lost(connection: ChannelModel | RecoveringChannelModel, error?: Error): void {
    // closed by `close()`
    if (this.fConnection !== connection) {
      return;
    }

    this.fDisconnected = true;
    this.fConsumers.clear();
    this.gLogger?.error('Vercube/RabbitMQStrategy::Connection lost, it is not opened again', error);
  }

  /**
   * Opens a channel that reports its errors. amqplib throws the error of a
   * channel nobody listens to, which closes the whole connection with it, and
   * every job in progress is delivered a second time.
   *
   * @param {ChannelModel | RecoveringChannelModel} connection - Connection to open it on
   * @param {(error: Error) => void} [report] - Told why the broker closed the channel; not needed where the call that
   *   made it close is awaited, as that rejects with the same reason
   * @returns {Promise<Channel>} The channel
   */
  private async openChannel(
    connection: ChannelModel | RecoveringChannelModel,
    report: (error: Error) => void = () => undefined,
  ): Promise<Channel> {
    const channel = await connection.createChannel();

    channel.on('error', report);

    return channel;
  }

  /**
   * Reads how many messages are waiting on a queue.
   *
   * @param {string} queue - Queue to read
   * @returns {Promise<QueueTypes.QueueStats>} Counters of that queue
   * @throws {QueueError} When the queue cannot be inspected
   */
  public override async stats(queue: string): Promise<QueueTypes.QueueStats> {
    const connection = this.requireBroker('stats');

    // On its own channel: RabbitMQ closes the channel with NOT_FOUND when the
    // queue does not exist, and the publish channel is shared, so asking about a
    // queue nobody created would break the next publish.
    let channel: Channel | null = null;

    try {
      channel = await this.openChannel(connection);

      const info = await channel.checkQueue(queue);
      const consumer = this.fConsumers.get(queue);

      return { waiting: info.messageCount, active: consumer?.active ?? 0 };
    } catch (error) {
      throw error instanceof QueueError ? error : QueueErrors.RABBITMQ_STATS_FAILED({ cause: error, metadata: { queue } });
    } finally {
      await channel?.close().catch(() => undefined);
    }
  }

  /**
   * Opens and closes a channel, for the readiness probe.
   *
   * @returns {Promise<void>} Resolves once the broker answered
   * @throws {QueueError} When the strategy is not connected
   */
  public override async ping(): Promise<void> {
    // opening a channel is a round trip to the broker, unlike reading a flag
    const channel = await this.openChannel(this.requireBroker('ping'));

    await channel.close();
  }

  /**
   * Stops every consumer and closes the connection.
   *
   * @returns {Promise<void>} Resolves once the connection is closed
   */
  public async close(): Promise<void> {
    const consuming = new Set([...this.fConsumers.keys(), ...this.fRequests.keys()]);

    for (const queue of consuming) {
      await this.stopConsumer(queue);
    }

    const channel = this.fPublishChannel;
    const connection = this.fConnection;

    this.fPublishChannel = null;
    this.fPublishOpening = null;
    this.fConnection = null;
    this.fAsserted.clear();

    try {
      await channel?.close();
      await connection?.close();
    } catch (error) {
      this.gLogger?.warn('Vercube/RabbitMQStrategy::Failed to close the connection', error);
    }
  }

  /**
   * Runs a single delivery and acknowledges it according to the outcome.
   *
   * @param {QueueTypes.ConsumeRequest} request - The consumer the message belongs to
   * @param {ConsumeMessage} message - The delivery
   * @param {RabbitConsumer} consumer - Consumer the delivery came from, used to settle it
   * @returns {Promise<void>} Resolves once the message has been settled
   */
  private async handle(request: QueueTypes.ConsumeRequest, message: ConsumeMessage, consumer: RabbitConsumer): Promise<void> {
    const headers = normalizeHeaders(message.properties.headers);

    consumer.active++;

    let succeeded = false;

    try {
      await request.dispatch({
        id: message.properties.messageId ?? generateJobId(),
        job: message.properties.type ?? headers[JOB_HEADER] ?? 'unknown',
        payload: decodePayload(message.content),
        headers,
        attempt: readNumericHeader(headers[ATTEMPT_HEADER], 1),
        raw: message,
      });
      succeeded = true;
    } catch {
      // the manager owns the retry policy, so requeueing here would only loop
    }

    // Settled on its own so a dead channel is logged instead of escaping: the
    // broker redelivers unacked messages once the connection is back.
    try {
      if (succeeded) {
        consumer.channel.ack(message);
      } else {
        consumer.channel.nack(message, false, false);
      }
    } catch (error) {
      this.gLogger?.warn('Vercube/RabbitMQStrategy::Failed to settle the message', error);
    } finally {
      consumer.active--;
    }
  }

  /**
   * Cancels a consumer, waits for its in-flight messages and closes its channel.
   *
   * @param {string} queue - Queue whose consumer is stopped
   * @returns {Promise<void>} Resolves once the channel is closed
   */
  private async stopConsumer(queue: string): Promise<void> {
    // Withdrawn first, so a recovery already starting this consumer again drops
    // what it built instead of reviving a queue that was stopped.
    this.fRequests.delete(queue);

    const consumer = this.fConsumers.get(queue);

    if (!consumer || consumer.stopping) {
      return;
    }

    consumer.stopping = true;
    this.fConsumers.delete(queue);

    try {
      await consumer.channel.cancel(consumer.tag);
      await this.settled(consumer);
      await consumer.channel.close();
    } catch (error) {
      this.gLogger?.warn(`Vercube/RabbitMQStrategy::Failed to stop the consumer of "${queue}"`, error);
    }
  }

  /**
   * Returns the channel every publish goes through, opening it on first use and
   * again after the broker closed it.
   *
   * @returns {Promise<Channel>} The publish channel
   * @throws {QueueError} When the strategy is not connected
   */
  private async publishChannel(): Promise<Channel> {
    if (this.fPublishChannel) {
      return this.fPublishChannel;
    }

    const opening = (this.fPublishOpening ??= this.openPublishChannel(this.requireBroker('publish')));

    try {
      return await opening;
    } finally {
      if (this.fPublishOpening === opening) {
        this.fPublishOpening = null;
      }
    }
  }

  /**
   * Opens the channel jobs are published on, and forgets it once it closes.
   *
   * @param {ChannelModel | RecoveringChannelModel} connection - Connection to open it on
   * @returns {Promise<Channel>} The publish channel
   */
  private async openPublishChannel(connection: ChannelModel | RecoveringChannelModel): Promise<Channel> {
    const channel = await this.openChannel(connection, (error) => {
      this.gLogger?.error('Vercube/RabbitMQStrategy::Publish channel failed', error);
    });

    channel.once('close', () => {
      if (this.fPublishChannel === channel) {
        this.fPublishChannel = null;
      }
    });

    // closed while the channel was opening: the connection takes it along
    if (this.fConnection === connection) {
      this.fPublishChannel = channel;
    }

    return channel;
  }

  /**
   * Declares a queue jobs are published to, once per connection.
   *
   * On a channel of its own: RabbitMQ closes the channel when the queue exists
   * with other arguments, and on the shared publish channel that would fail the
   * jobs of every other queue.
   *
   * @param {string} queue - Queue to declare
   * @returns {Promise<void>} Resolves once the queue exists
   * @throws {Error} When the broker refuses the queue
   */
  private async assertQueue(queue: string): Promise<void> {
    const known = this.fAsserted.get(queue);

    if (known) {
      return known;
    }

    const asserting = (async () => {
      const channel = await this.openChannel(this.requireBroker('publish'));

      try {
        await channel.assertQueue(queue, this.queueOptions());
      } finally {
        await channel.close().catch(() => undefined);
      }
    })();

    this.fAsserted.set(queue, asserting);

    try {
      await asserting;
    } catch (error) {
      // asked again by the next job, the queue may have been fixed by then
      if (this.fAsserted.get(queue) === asserting) {
        this.fAsserted.delete(queue);
      }

      throw error;
    }
  }

  /**
   * The options every queue is declared with.
   *
   * @returns {Options.AssertQueue} The options
   */
  private queueOptions(): Options.AssertQueue {
    return { durable: true, ...this.fOptions?.queueOptions };
  }

  /**
   * Returns the options the strategy was initialized with.
   *
   * @param {string} operation - Operation asking for them, reported in the error
   * @returns {RabbitMQStrategyOptions} The options
   * @throws {QueueError} When the strategy has not been initialized
   */
  private requireOptions(operation: string): RabbitMQStrategyOptions {
    if (!this.fOptions) {
      throw QueueErrors.RABBITMQ_NOT_INITIALIZED({ operation });
    }

    return this.fOptions;
  }

  /**
   * Returns the open connection.
   *
   * @param {string} operation - Operation asking for it, reported in the error
   * @returns {ChannelModel | RecoveringChannelModel} The connection
   * @throws {QueueError} When the strategy is not connected
   */
  private requireConnection(operation: string): ChannelModel | RecoveringChannelModel {
    if (!this.fConnection) {
      throw QueueErrors.RABBITMQ_NOT_CONNECTED({ operation });
    }

    return this.fConnection;
  }

  /**
   * Returns the connection while the broker is there. A recovering connection
   * holds back every channel until the broker is back, so a request publishing a
   * job would hang for the whole outage instead of failing.
   *
   * @param {string} operation - Operation asking for it, reported in the error
   * @returns {ChannelModel | RecoveringChannelModel} The connection
   * @throws {QueueError} When the strategy is not connected, or the broker is gone
   */
  private requireBroker(operation: string): ChannelModel | RecoveringChannelModel {
    if (this.fDisconnected) {
      throw QueueErrors.RABBITMQ_NOT_CONNECTED({ operation });
    }

    return this.requireConnection(operation);
  }
}

/**
 * Maps a job priority, lower first, to an AMQP one, higher first. A queue only
 * honours priorities when it was declared with a maximum, so without one the
 * priority is dropped.
 *
 * @param {number | undefined} priority - Job priority, lower values first
 * @param {Options.AssertQueue | undefined} queueOptions - Options the queues are declared with
 * @returns {number | undefined} The AMQP priority, between 0 and the queue maximum
 */
export function toAmqpPriority(priority: number | undefined, queueOptions: Options.AssertQueue | undefined): number | undefined {
  const max = queueOptions?.maxPriority ?? Number(queueOptions?.arguments?.['x-max-priority'] ?? Number.NaN);

  if (priority === undefined || !Number.isFinite(max)) {
    return undefined;
  }

  return Math.min(max, Math.max(0, max - priority));
}
