import { Container } from '@vercube/di';
import { Logger } from '@vercube/logger';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { RabbitMQStrategy, toAmqpPriority } from '../../src/Strategies/RabbitMQStrategy';
import { ATTEMPT_HEADER, JOB_HEADER } from '../../src/Utils/Job';
import type { QueueTypes } from '../../src/Types/QueueTypes';

const state = vi.hoisted(() => ({
  connections: [] as any[],
  channels: [] as any[],
  connectArgs: [] as any[],
  connectError: null as Error | null,
  sendResult: true,
  checkError: null as Error | null,
  consumeError: null as Error | null,
  consumeErrorOnce: null as Error | null,
  deliverOnConsume: null as unknown,
  closeError: null as Error | null,
  refusedQueue: null as string | null,
}));

vi.mock('amqplib', async () => {
  const { EventEmitter } = await import('node:events');

  // oxlint-disable-next-line unicorn/prefer-event-target
  class FakeChannel extends EventEmitter {
    public deliveries: ((message: unknown) => void)[] = [];

    public assertQueue = vi.fn(async (queue: string) => {
      if (state.refusedQueue === queue) {
        this.fail(new Error('PRECONDITION_FAILED'));

        throw new Error('PRECONDITION_FAILED');
      }

      return { queue, messageCount: 0, consumerCount: 0 };
    });

    public checkQueue = vi.fn(async () => {
      if (state.checkError) {
        throw state.checkError;
      }

      return { queue: 'emails', messageCount: 7, consumerCount: 1 };
    });

    public prefetch = vi.fn(async () => ({}));
    public sendToQueue = vi.fn(() => state.sendResult);
    public ack = vi.fn();
    public nack = vi.fn();
    public cancel = vi.fn(async () => ({}));
    public close = vi.fn(async () => {
      if (state.closeError) {
        throw state.closeError;
      }
    });

    public consume = vi.fn(async (_queue: string, onMessage: (message: unknown) => void) => {
      if (state.consumeErrorOnce) {
        const failure = state.consumeErrorOnce;
        state.consumeErrorOnce = null;

        throw failure;
      }

      if (state.consumeError) {
        throw state.consumeError;
      }

      this.deliveries.push(onMessage);

      if (state.deliverOnConsume) {
        const message = state.deliverOnConsume;
        state.deliverOnConsume = null;
        onMessage(message);
      }

      return { consumerTag: `tag-${state.channels.indexOf(this)}` };
    });

    constructor() {
      super();
      state.channels.push(this);
    }

    /** Closes the channel the way amqplib does when the broker refuses something on it. */
    public fail(error: Error): void {
      this.sendToQueue.mockImplementation(() => {
        throw new Error('Channel closed');
      });
      // throws when nobody listens, as it does there
      this.emit('error', error);
      this.emit('close');
    }

    /** Hands a message to the consumer registered on this channel. */
    public deliver(message: unknown): void {
      for (const onMessage of this.deliveries) {
        onMessage(message);
      }
    }
  }

  // oxlint-disable-next-line unicorn/prefer-event-target
  class FakeConnection extends EventEmitter {
    public createChannel = vi.fn(async () => new FakeChannel());
    public close = vi.fn(async () => undefined);

    constructor() {
      super();
      state.connections.push(this);
    }
  }

  return {
    connect: vi.fn(async (...args: unknown[]) => {
      state.connectArgs.push(args);

      if (state.connectError) {
        throw state.connectError;
      }

      return new FakeConnection();
    }),
  };
});

/**
 * Builds a publish request the way the manager does.
 *
 * @param overrides - Fields to override
 * @returns A publish request
 */
function request(overrides: Partial<QueueTypes.PublishRequest> = {}): QueueTypes.PublishRequest {
  return {
    queue: 'emails',
    job: 'welcome',
    payload: { id: 1 },
    headers: { [JOB_HEADER]: 'welcome', [ATTEMPT_HEADER]: '1' },
    options: {},
    ...overrides,
  };
}

/**
 * Builds an AMQP delivery.
 *
 * @param overrides - Message fields to override
 * @returns A fake delivery
 */
function delivery(overrides: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    content: Buffer.from(JSON.stringify({ id: 1 })),
    properties: { messageId: 'msg-1', type: 'welcome', headers: { [ATTEMPT_HEADER]: 2 } },
    fields: { deliveryTag: 1 },
    ...overrides,
  };
}

/**
 * Every queue the fake broker was asked to consume, in order.
 *
 * @returns One entry per `consume()` call across every channel
 */
function consumedQueues(): string[] {
  return state.channels.flatMap((channel) => channel.consume.mock.calls.map((call: unknown[]) => call[0] as string));
}

/**
 * The channel jobs are published on. Queues are declared on channels of their own.
 *
 * @returns The channel something was sent on last
 */
function publishChannel(): any {
  return state.channels.findLast((channel) => channel.sendToQueue.mock.calls.length > 0);
}

describe('RabbitMQStrategy', () => {
  let container: Container;
  let logger: Logger;
  let strategy: RabbitMQStrategy;

  beforeEach(async () => {
    state.connections.length = 0;
    state.channels.length = 0;
    state.connectArgs.length = 0;
    state.connectError = null;
    state.closeError = null;
    state.checkError = null;
    state.consumeError = null;
    state.consumeErrorOnce = null;
    state.deliverOnConsume = null;
    state.sendResult = true;
    state.refusedQueue = null;

    container = new Container();
    logger = { debug: vi.fn(), info: vi.fn(), warn: vi.fn(), error: vi.fn() } as unknown as Logger;

    container.bindInstance(Container, container);
    container.bindInstance(Logger, logger);

    strategy = container.resolve(RabbitMQStrategy);
    await strategy.initialize({ url: 'amqp://localhost' });
  });

  it('should leave attempts and delays to the manager', () => {
    expect(strategy.transport).toBe('rabbitmq');
    expect(strategy.capabilities).toEqual({
      retries: false,
      delay: false,
      priority: true,
      progress: false,
      stats: true,
      peek: false,
    });
  });

  describe('health', () => {
    it('should ping by opening and closing a channel', async () => {
      const before = state.connections[0].createChannel.mock.calls.length;

      await strategy.ping();

      expect(state.connections[0].createChannel.mock.calls.length).toBe(before + 1);
      const channel = await state.connections[0].createChannel.mock.results.at(-1)!.value;
      expect(channel.close).toHaveBeenCalled();
    });

    it('should fail the ping when the broker refuses a channel', async () => {
      state.connections[0].createChannel.mockRejectedValueOnce(new Error('connection closed'));

      await expect(strategy.ping()).rejects.toThrow('connection closed');
    });

    it('should fail the ping once closed', async () => {
      await strategy.close();

      await expect(strategy.ping()).rejects.toThrow('not connected');
    });
  });

  describe('connecting', () => {
    it('should connect with recovery enabled by default', () => {
      expect(state.connectArgs[0]).toEqual(['amqp://localhost', { recovery: {} }]);
    });

    it('should pass recovery options through', async () => {
      const tuned = container.resolve(RabbitMQStrategy);

      await tuned.initialize({ url: 'amqp://localhost', recovery: { maxRetries: 3 }, socketOptions: { timeout: 100 } });

      expect(state.connectArgs[1]).toEqual(['amqp://localhost', { timeout: 100, recovery: { maxRetries: 3 } }]);
    });

    it('should be able to connect without recovery', async () => {
      const fragile = container.resolve(RabbitMQStrategy);

      await fragile.initialize({ url: 'amqp://localhost', recovery: false });

      expect(state.connectArgs[1]).toEqual(['amqp://localhost', undefined]);
    });

    it('should consume again on a recovered connection', async () => {
      await strategy.consume({ queue: 'emails', concurrency: 1, dispatch: async () => undefined });

      const before = state.channels.length;

      state.connections[0].emit('connect', undefined);
      await new Promise((resolve) => setTimeout(resolve, 5));

      // The old channels belonged to the dead connection. Without starting again
      // the process stays up with every consumer silently detached.
      expect(state.channels.length).toBeGreaterThan(before);
      expect(state.channels.at(-1)!.consume).toHaveBeenCalledWith('emails', expect.any(Function));
    });

    it('should close the channel when a consumer cannot be started', async () => {
      state.consumeError = new Error('the broker said no');

      await expect(strategy.consume({ queue: 'emails', concurrency: 1, dispatch: async () => undefined })).rejects.toMatchObject({
        operation: 'consume',
      });

      // Nothing tracks this channel yet, and a recovery starts every consumer
      // again, so leaving it open leaks one channel per attempt.
      expect(state.channels.at(-1)!.close).toHaveBeenCalled();
    });

    it('should consume every queue again when recoveries arrive back to back', async () => {
      await strategy.consume({ queue: 'emails', concurrency: 1, dispatch: async () => undefined });
      await strategy.consume({ queue: 'reports', concurrency: 1, dispatch: async () => undefined });

      const connection = state.connections[0];

      // The second reconnect must not find an empty ledger just because the
      // first one is still starting consumers.
      connection.emit('connect', undefined);
      connection.emit('connect', undefined);
      await new Promise((resolve) => setTimeout(resolve, 10));

      // the initial start and the last recovery: the first one gives up before
      // it consumes, or it would take messages only to hand them back
      expect(consumedQueues().filter((queue) => queue === 'emails')).toHaveLength(2);
      expect(consumedQueues().filter((queue) => queue === 'reports')).toHaveLength(2);
    });

    it('should not bring a stopped consumer back through a recovery', async () => {
      const handle = await strategy.consume({ queue: 'emails', concurrency: 1, dispatch: async () => undefined });

      // The recovery is already rebuilding this consumer when it is stopped, so
      // what it builds has to be thrown away rather than installed.
      state.connections[0].emit('connect', undefined);
      await handle.stop();
      await new Promise((resolve) => setTimeout(resolve, 10));

      state.connections[0].emit('connect', undefined);
      await new Promise((resolve) => setTimeout(resolve, 10));

      // the initial start and the racing recovery, and nothing after that
      expect(consumedQueues().filter((queue) => queue === 'emails')).toHaveLength(2);
    });

    it('should still be consuming when a recovery lands in the middle of consume()', async () => {
      const connection = state.connections[0];

      state.channels[0]?.consume.mockClear();

      const consuming = strategy.consume({ queue: 'emails', concurrency: 1, dispatch: async () => undefined });

      // The recovery has already read this queue out of the ledger, so the call
      // that is still starting must not fail and must not withdraw it.
      connection.emit('connect', undefined);

      await expect(consuming).resolves.toMatchObject({ queue: 'emails' });
      await new Promise((resolve) => setTimeout(resolve, 10));

      // the recovery that superseded the startup in flight, and nothing twice
      expect(consumedQueues().filter((queue) => queue === 'emails')).toHaveLength(1);

      connection.emit('connect', undefined);
      await new Promise((resolve) => setTimeout(resolve, 10));

      // the queue is still known, so every later recovery keeps consuming it
      expect(consumedQueues().filter((queue) => queue === 'emails')).toHaveLength(2);
    });

    it('should keep a queue whose startup failed only because a recovery took over', async () => {
      const connection = state.connections[0];

      // The startup against the connection that is being replaced fails, which
      // is expected. The recovery owns the queue now, so it has to stay known.
      connection.createChannel.mockRejectedValueOnce(new Error('the connection closed under it'));

      const consuming = strategy.consume({ queue: 'emails', concurrency: 1, dispatch: async () => undefined });

      connection.emit('connect', undefined);

      await expect(consuming).resolves.toMatchObject({ queue: 'emails' });
      await new Promise((resolve) => setTimeout(resolve, 10));

      connection.emit('connect', undefined);
      await new Promise((resolve) => setTimeout(resolve, 10));

      // the recovery that took over, and the one after it
      expect(consumedQueues().filter((queue) => queue === 'emails')).toHaveLength(2);
    });

    it('should refuse to connect without a url', async () => {
      const bare = container.resolve(RabbitMQStrategy);

      await expect(bare.initialize({} as never)).rejects.toThrow('needs a broker url');
    });

    it('should wrap a connection failure', async () => {
      state.connectError = new Error('refused');

      const bare = container.resolve(RabbitMQStrategy);

      await expect(bare.initialize({ url: 'amqp://localhost' })).rejects.toMatchObject({
        name: 'QueueError',
        operation: 'initialize',
      });
    });

    it('should log connection errors', () => {
      state.connections[0].emit('error', new Error('lost'));

      expect(logger.error).toHaveBeenCalledWith(
        expect.stringContaining('Connection failed'),
        expect.objectContaining({ message: 'lost' }),
      );
    });

    it('should declare its queues again after a reconnection', async () => {
      await strategy.publish(request());
      expect(state.channels[0].assertQueue).toHaveBeenCalledTimes(1);

      state.connections[0].emit('connect', {});
      await strategy.publish(request());

      // a fresh channel to publish on, and the queue declared again before
      expect(state.channels).toHaveLength(4);
      expect(state.channels[2].assertQueue).toHaveBeenCalledTimes(1);
      expect(publishChannel()).toBe(state.channels[3]);
    });

    it('should refuse to work before it is connected', async () => {
      const bare = container.resolve(RabbitMQStrategy);

      await expect(bare.publish(request())).rejects.toThrow('not initialized');
      await expect(bare.consume({ queue: 'emails', concurrency: 1, dispatch: async () => undefined })).rejects.toThrow(
        'not initialized',
      );
    });
  });

  describe('publishing', () => {
    it('should send the job with its name, headers and id', async () => {
      const ref = await strategy.publish(request({ options: { jobId: 'fixed', priority: 3, key: 'tenant-1' } }));

      expect(ref).toEqual({ id: 'fixed', queue: 'emails', job: 'welcome', strategy: 'rabbitmq' });
      expect(publishChannel().sendToQueue).toHaveBeenCalledWith(
        'emails',
        Buffer.from(JSON.stringify({ id: 1 })),
        expect.objectContaining({
          persistent: true,
          type: 'welcome',
          messageId: 'fixed',
          // the queues declare no maximum priority, so AMQP would ignore it
          priority: undefined,
          correlationId: 'tenant-1',
          headers: { [JOB_HEADER]: 'welcome', [ATTEMPT_HEADER]: '1' },
        }),
      );
    });

    it('should map lower priorities first onto AMQP priorities, higher first', async () => {
      const prioritized = container.resolve(RabbitMQStrategy);
      await prioritized.initialize({ url: 'amqp://localhost', queueOptions: { maxPriority: 10 } });

      await prioritized.publish(request({ options: { priority: 1 } }));
      await prioritized.publish(request({ options: { priority: 9 } }));
      await prioritized.publish(request({ options: { priority: 50 } }));

      const priorities = publishChannel().sendToQueue.mock.calls.map((call: any[]) => call[2].priority);
      expect(priorities).toEqual([9, 1, 0]);
    });

    it('should read the maximum priority from the queue arguments too', () => {
      expect(toAmqpPriority(2, { arguments: { 'x-max-priority': 5 } })).toBe(3);
      expect(toAmqpPriority(-3, { maxPriority: 5 })).toBe(5);
      expect(toAmqpPriority(undefined, { maxPriority: 5 })).toBeUndefined();
    });

    it('should generate an id when the job has none', async () => {
      const ref = await strategy.publish(request());

      expect(ref.id).toBeTruthy();
    });

    it('should declare a queue only once per connection', async () => {
      await strategy.publish(request());
      await strategy.publish(request());

      expect(state.channels[0].assertQueue).toHaveBeenCalledTimes(1);
      expect(state.channels[0].assertQueue).toHaveBeenCalledWith('emails', { durable: true });
      expect(state.channels[0].close).toHaveBeenCalled();
      // that channel and the one jobs are published on
      expect(state.channels).toHaveLength(2);
    });

    it('should declare queues with the given options', async () => {
      const configured = container.resolve(RabbitMQStrategy);

      await configured.initialize({ url: 'amqp://localhost', queueOptions: { durable: false, maxPriority: 5 } });
      await configured.publish(request());

      expect(state.channels[0].assertQueue).toHaveBeenCalledWith('emails', { durable: false, maxPriority: 5 });
    });

    it('should wait for the channel to drain when its buffer is full', async () => {
      state.sendResult = false;

      const publishing = strategy.publish(request());

      // the publish only settles once the channel says it is ready again
      await new Promise((resolve) => setTimeout(resolve, 5));
      publishChannel().emit('drain', undefined);

      await expect(publishing).resolves.toMatchObject({ queue: 'emails' });
    });

    it('should stop waiting for a drain the channel can no longer deliver', async () => {
      state.sendResult = false;

      const publishing = strategy.publish(request());

      await new Promise((resolve) => setTimeout(resolve, 5));
      // Without this the publisher waits for a `drain` that a closed channel
      // never emits, and the caller hangs forever.
      publishChannel().emit('close', undefined);

      await expect(publishing).rejects.toMatchObject({ name: 'QueueError', operation: 'publish' });
    });

    it('should leave no listeners behind after a drain', async () => {
      state.sendResult = false;

      const publishing = strategy.publish(request());

      await new Promise((resolve) => setTimeout(resolve, 5));

      const during = publishChannel().listenerCount('error') + publishChannel().listenerCount('close');

      publishChannel().emit('drain', undefined);
      await publishing;

      // The publish channel is long lived, so a pair left behind per backpressed
      // publish grows without bound and warns after ten of them.
      expect(publishChannel().listenerCount('error') + publishChannel().listenerCount('close')).toBe(during - 2);
      expect(publishChannel().listenerCount('drain')).toBe(0);
    });

    it('should wrap a broker failure', async () => {
      await strategy.publish(request());
      publishChannel().sendToQueue.mockImplementationOnce(() => {
        throw new Error('channel closed');
      });

      await expect(strategy.publish(request())).rejects.toMatchObject({ name: 'QueueError', operation: 'publish' });
    });

    it('should log publish channel errors', async () => {
      await strategy.publish(request());

      publishChannel().emit('error', new Error('channel gone'));

      expect(logger.error).toHaveBeenCalledWith(
        expect.stringContaining('Publish channel failed'),
        expect.objectContaining({ message: 'channel gone' }),
      );
    });

    it('should keep publishing to the other queues when the broker refuses one', async () => {
      await strategy.publish(request());
      state.refusedQueue = 'legacy';

      await expect(strategy.publish(request({ queue: 'legacy' }))).rejects.toMatchObject({
        name: 'QueueError',
        operation: 'publish',
      });
      await expect(strategy.publish(request())).resolves.toMatchObject({ queue: 'emails' });

      // and to that one, once its declaration was corrected
      state.refusedQueue = null;
      await expect(strategy.publish(request({ queue: 'legacy' }))).resolves.toMatchObject({ queue: 'legacy' });
    });

    it('should open another channel to publish on when the broker closed it', async () => {
      await strategy.publish(request());

      const closed = publishChannel();

      closed.fail(new Error('NOT_ALLOWED'));

      await expect(strategy.publish(request())).resolves.toMatchObject({ queue: 'emails' });
      expect(publishChannel()).not.toBe(closed);
      expect(logger.error).toHaveBeenCalledWith(expect.stringContaining('Publish channel failed'), expect.any(Error));
    });

    it('should share one channel between jobs published at the same time', async () => {
      await Promise.all(Array.from({ length: 20 }, () => strategy.publish(request())));

      // one to declare the queue on, one to publish on
      expect(state.channels).toHaveLength(2);
      expect(publishChannel().sendToQueue).toHaveBeenCalledTimes(20);
    });

    it('should fail at once while the broker is away, and publish again once it is back', async () => {
      await strategy.publish(request());
      state.connections[0].emit('disconnect', new Error('gone'));

      // the recovering connection holds a channel back until then, and so would the request that adds the job
      state.connections[0].createChannel.mockImplementationOnce(() => new Promise(() => undefined));
      publishChannel().fail(new Error('gone'));

      await expect(strategy.publish(request())).rejects.toMatchObject({ operation: 'publish' });
      await expect(strategy.ping()).rejects.toThrow('not connected');
      expect(state.connections[0].createChannel).toHaveBeenCalledTimes(2);

      state.connections[0].createChannel.mockReset();
      state.connections[0].createChannel.mockImplementation(async () => new (state.channels[0].constructor as any)());
      state.connections[0].emit('connect', {});

      await expect(strategy.publish(request())).resolves.toMatchObject({ queue: 'emails' });
    });
  });

  describe('consuming', () => {
    it('should consume on its own channel with a prefetch matching the concurrency', async () => {
      await strategy.consume({ queue: 'emails', concurrency: 5, dispatch: async () => undefined });

      expect(state.channels[0].assertQueue).toHaveBeenCalledWith('emails', { durable: true });
      expect(state.channels[0].prefetch).toHaveBeenCalledWith(5);
      expect(state.channels[0].consume).toHaveBeenCalled();
    });

    it('should let the prefetch be pinned', async () => {
      const pinned = container.resolve(RabbitMQStrategy);

      await pinned.initialize({ url: 'amqp://localhost', prefetch: 1 });
      await pinned.consume({ queue: 'emails', concurrency: 10, dispatch: async () => undefined });

      expect(state.channels[0].prefetch).toHaveBeenCalledWith(1);
    });

    it('should dispatch a delivery and acknowledge it', async () => {
      const dispatch = vi.fn().mockResolvedValue(undefined);

      await strategy.consume({ queue: 'emails', concurrency: 1, dispatch });
      state.channels[0].deliver(delivery());
      await vi.waitFor(() => expect(state.channels[0].ack).toHaveBeenCalled());

      expect(dispatch).toHaveBeenCalledWith(
        expect.objectContaining({
          id: 'msg-1',
          job: 'welcome',
          payload: { id: 1 },
          headers: { [ATTEMPT_HEADER]: '2' },
          attempt: 2,
        }),
      );
    });

    it('should acknowledge a backlog message delivered before consume() resolves', async () => {
      const dispatch = vi.fn().mockResolvedValue(undefined);
      // the broker pushes the backlog while it is still answering basic.consume
      state.deliverOnConsume = delivery();

      await strategy.consume({ queue: 'emails', concurrency: 1, dispatch });

      await vi.waitFor(() => expect(state.channels[0].ack).toHaveBeenCalled());
      expect(dispatch).toHaveBeenCalledTimes(1);
    });

    it('should read the job name from the headers when the message has no type', async () => {
      const dispatch = vi.fn().mockResolvedValue(undefined);

      await strategy.consume({ queue: 'emails', concurrency: 1, dispatch });
      state.channels[0].deliver(delivery({ properties: { messageId: 'msg-2', headers: { [JOB_HEADER]: 'digest' } } }));
      await vi.waitFor(() => expect(dispatch).toHaveBeenCalled());

      expect(dispatch.mock.calls[0][0]).toMatchObject({ job: 'digest', attempt: 1 });
    });

    it('should fall back to an unknown job name and a generated id', async () => {
      const dispatch = vi.fn().mockResolvedValue(undefined);

      await strategy.consume({ queue: 'emails', concurrency: 1, dispatch });
      state.channels[0].deliver(delivery({ properties: { headers: {} } }));
      await vi.waitFor(() => expect(dispatch).toHaveBeenCalled());

      expect(dispatch.mock.calls[0][0].job).toBe('unknown');
      expect(dispatch.mock.calls[0][0].id).toBeTruthy();
    });

    it('should nack a failed job without requeueing it', async () => {
      await strategy.consume({
        queue: 'emails',
        concurrency: 1,
        dispatch: async () => {
          throw new Error('boom');
        },
      });

      state.channels[0].deliver(delivery());
      await vi.waitFor(() => expect(state.channels[0].nack).toHaveBeenCalledWith(expect.any(Object), false, false));

      expect(state.channels[0].ack).not.toHaveBeenCalled();
    });

    it('should log a failing ack on a closed channel without nacking or rejecting', async () => {
      const unhandled = vi.fn();
      process.on('unhandledRejection', unhandled);

      await strategy.consume({ queue: 'emails', concurrency: 1, dispatch: async () => undefined });
      state.channels[0].ack.mockImplementation(() => {
        throw new Error('Channel closed');
      });

      state.channels[0].deliver(delivery());
      await vi.waitFor(() =>
        expect(logger.warn).toHaveBeenCalledWith(expect.stringContaining('settle the message'), expect.any(Error)),
      );
      await new Promise((resolve) => setTimeout(resolve, 10));
      process.off('unhandledRejection', unhandled);

      expect(state.channels[0].nack).not.toHaveBeenCalled();
      expect(unhandled).not.toHaveBeenCalled();
    });

    it('should log a failing nack on a closed channel without rejecting', async () => {
      const unhandled = vi.fn();
      process.on('unhandledRejection', unhandled);

      await strategy.consume({
        queue: 'emails',
        concurrency: 1,
        dispatch: async () => {
          throw new Error('boom');
        },
      });
      state.channels[0].nack.mockImplementation(() => {
        throw new Error('Channel closed');
      });

      state.channels[0].deliver(delivery());
      await vi.waitFor(() =>
        expect(logger.warn).toHaveBeenCalledWith(expect.stringContaining('settle the message'), expect.any(Error)),
      );
      await new Promise((resolve) => setTimeout(resolve, 10));
      process.off('unhandledRejection', unhandled);

      expect(unhandled).not.toHaveBeenCalled();
    });

    describe('when a consumer loses its channel or its queue', () => {
      beforeEach(() => {
        vi.useFakeTimers();
      });

      afterEach(() => {
        vi.useRealTimers();
      });

      it('should consume the queue again, and wait longer after every failure', async () => {
        const dispatch = vi.fn().mockResolvedValue(undefined);

        await strategy.consume({ queue: 'emails', concurrency: 3, dispatch });
        state.connections[0].createChannel.mockRejectedValueOnce(new Error('no channels left'));
        state.channels[0].fail(new Error('PRECONDITION_FAILED - delivery acknowledgement timed out'));

        expect(logger.error).toHaveBeenCalledWith(
          expect.stringContaining('Channel consuming "emails" failed'),
          expect.any(Error),
        );

        await vi.advanceTimersByTimeAsync(1000);
        expect(logger.error).toHaveBeenCalledWith(expect.stringContaining('Failed to consume "emails" again'), expect.any(Error));
        expect(state.channels).toHaveLength(1);

        await vi.advanceTimersByTimeAsync(1999);
        expect(state.channels).toHaveLength(1);
        await vi.advanceTimersByTimeAsync(1);

        expect(state.channels).toHaveLength(2);
        expect(state.channels[1].prefetch).toHaveBeenCalledWith(3);

        state.channels[1].deliver(delivery());
        await vi.advanceTimersByTimeAsync(1);
        expect(dispatch).toHaveBeenCalledTimes(1);
        expect(state.channels[1].ack).toHaveBeenCalled();
      });

      it('should consume the queue again when it closed before consume() resolved', async () => {
        const connection = state.connections[0];
        const open = connection.createChannel.getMockImplementation()!;

        connection.createChannel.mockImplementationOnce(async () => {
          const channel: any = await open();

          channel.consume.mockImplementationOnce(async () => {
            channel.fail(new Error('gone'));

            return { consumerTag: 'tag-0' };
          });

          return channel;
        });

        await strategy.consume({ queue: 'emails', concurrency: 1, dispatch: async () => undefined });
        await vi.advanceTimersByTimeAsync(1000);

        expect(consumedQueues()).toHaveLength(2);
      });

      it('should declare and consume a queue again when the broker cancelled its consumer', async () => {
        let release!: () => void;

        await strategy.publish(request());
        await strategy.consume({
          queue: 'emails',
          concurrency: 1,
          dispatch: () => new Promise<void>((resolve) => (release = resolve)),
        });

        const cancelled = state.channels.at(-1);

        cancelled.deliver(delivery());
        cancelled.deliver(null);
        expect(logger.warn).toHaveBeenCalledWith(expect.stringContaining('cancelled by the broker'));

        await vi.advanceTimersByTimeAsync(1000);
        expect(consumedQueues()).toHaveLength(2);

        // the job still running is settled on the channel it came from
        expect(cancelled.close).not.toHaveBeenCalled();
        release();
        await vi.advanceTimersByTimeAsync(20);
        expect(cancelled.ack).toHaveBeenCalledTimes(1);
        expect(cancelled.close).toHaveBeenCalledTimes(1);

        // the queue may have been deleted, so publishing declares it again
        const opened = state.channels.length;

        await strategy.publish(request());
        expect(state.channels.slice(opened).flatMap((channel) => channel.assertQueue.mock.calls)).toHaveLength(1);
      });

      it('should leave a queue alone that was stopped meanwhile', async () => {
        const handle = await strategy.consume({ queue: 'emails', concurrency: 1, dispatch: async () => undefined });

        state.channels[0].fail(new Error('gone'));
        await handle.stop();
        await vi.advanceTimersByTimeAsync(60_000);

        expect(state.channels).toHaveLength(1);
      });

      it('should leave it to the recovery when the whole connection went down', async () => {
        await strategy.consume({ queue: 'emails', concurrency: 1, dispatch: async () => undefined });

        state.channels[0].emit('close');
        state.connections[0].emit('disconnect', new Error('gone'));
        expect(logger.warn).toHaveBeenCalledWith(expect.stringContaining('waiting for the broker'), expect.any(Error));
        await vi.advanceTimersByTimeAsync(60_000);
        expect(state.channels).toHaveLength(1);

        state.connections[0].emit('connect', {});
        await vi.advanceTimersByTimeAsync(60_000);
        expect(consumedQueues()).toHaveLength(2);
        expect(logger.info).toHaveBeenCalledWith(expect.stringContaining('Connected again'));
      });

      it.each([
        ['without recovery', 'close'],
        ['once the recovery gave up', 'reconnect-failed'],
      ])('should say that nothing is consumed any more %s', async (_name, event) => {
        await strategy.consume({ queue: 'emails', concurrency: 1, dispatch: async () => undefined });

        state.channels[0].emit('close');
        state.connections[0].emit(event, new Error('gone'));
        await vi.advanceTimersByTimeAsync(60_000);

        expect(state.channels).toHaveLength(1);
        expect(logger.error).toHaveBeenCalledWith(expect.stringContaining('Connection lost'), expect.any(Error));
        await expect(strategy.publish(request())).rejects.toThrow('not connected');
      });
    });

    it('should wrap a failure while starting the consumer', async () => {
      state.connections[0].createChannel.mockRejectedValueOnce(new Error('no channels left'));

      await expect(strategy.consume({ queue: 'emails', concurrency: 1, dispatch: async () => undefined })).rejects.toMatchObject({
        operation: 'consume',
      });
    });

    it('should cancel, drain and close when the consumer stops', async () => {
      let release: (() => void) | undefined;

      const handle = await strategy.consume({
        queue: 'emails',
        concurrency: 1,
        dispatch: () => new Promise<void>((resolve) => (release = resolve)),
      });

      state.channels[0].deliver(delivery());
      await vi.waitFor(() => expect(release).toBeTypeOf('function'));

      let stopped = false;
      const stopping = handle.stop().then(() => {
        stopped = true;
      });

      await new Promise((resolve) => setTimeout(resolve, 20));
      expect(stopped).toBe(false);

      release?.();
      await stopping;

      expect(state.channels[0].cancel).toHaveBeenCalledWith('tag-0');
      expect(state.channels[0].close).toHaveBeenCalled();
    });

    it('should ignore stopping a consumer twice', async () => {
      const handle = await strategy.consume({ queue: 'emails', concurrency: 1, dispatch: async () => undefined });

      await handle.stop();
      await handle.stop();

      expect(state.channels[0].cancel).toHaveBeenCalledTimes(1);
    });

    it('should log a consumer that fails to stop', async () => {
      const handle = await strategy.consume({ queue: 'emails', concurrency: 1, dispatch: async () => undefined });

      state.channels[0].cancel.mockRejectedValueOnce(new Error('gone'));
      await handle.stop();

      expect(logger.warn).toHaveBeenCalledWith(expect.stringContaining('Failed to stop the consumer'), expect.anything());
    });
  });

  describe('inspection and shutdown', () => {
    it('should report how many messages wait on a queue', async () => {
      expect(await strategy.stats('emails')).toEqual({ waiting: 7, active: 0 });
    });

    it('should wrap a failure while inspecting a queue', async () => {
      state.checkError = new Error('no such queue');

      await expect(strategy.stats('emails')).rejects.toMatchObject({ operation: 'stats' });
    });

    it('should inspect a queue on a channel of its own', async () => {
      await strategy.publish(request());

      const shared = publishChannel();

      state.checkError = new Error('no such queue');
      await expect(strategy.stats('nothing')).rejects.toMatchObject({ operation: 'stats' });

      state.checkError = null;
      // RabbitMQ closes the channel that asked about a missing queue, so asking
      // on the shared publish channel would break the next publish.
      await expect(strategy.publish(request())).resolves.toMatchObject({ queue: 'emails' });
      expect(shared.close).not.toHaveBeenCalled();
      expect(publishChannel()).toBe(shared);
    });

    it('should survive the channel error of asking about a queue that does not exist', async () => {
      const connection = state.connections[0];
      const open = connection.createChannel.getMockImplementation()!;

      connection.createChannel.mockImplementationOnce(async () => {
        const channel: any = await open();

        // throws here when nobody listens, and amqplib closes the connection then
        channel.checkQueue.mockImplementation(async () => {
          channel.fail(new Error('NOT_FOUND'));

          throw new Error('NOT_FOUND');
        });

        return channel;
      });

      const failure = await strategy.stats('nothing').catch((error: Error) => error);

      expect(failure).toMatchObject({ operation: 'stats', cause: { message: 'NOT_FOUND' } });
      expect(state.channels[0].listenerCount('error')).toBe(1);
    });

    it('should stop consumers and close the connection', async () => {
      await strategy.publish(request());
      await strategy.consume({ queue: 'emails', concurrency: 1, dispatch: async () => undefined });

      await strategy.close();

      expect(state.channels[2].cancel).toHaveBeenCalled();
      expect(publishChannel().close).toHaveBeenCalled();
      expect(state.connections[0].close).toHaveBeenCalled();
    });

    it('should log a failure while closing', async () => {
      await strategy.publish(request());
      state.closeError = new Error('stuck');

      await strategy.close();

      expect(logger.warn).toHaveBeenCalledWith(expect.stringContaining('Failed to close the connection'), expect.anything());
    });
  });
});
