import { RequestContext } from '@vercube/core';
import { Container } from '@vercube/di';
import { Logger } from '@vercube/logger';
import { beforeEach, describe, test, vi } from 'vitest';
import { CALLS, repeatAsync } from '../../packages/core/test/Bench/Repeat';
import { RequestIdKey, RequestStartTimeKey } from '../src/Services/RequestContextKeys';
import { TypedRequestContext } from '../src/Services/TypedRequestContext';

describe(`TypedRequestContext overhead (x${CALLS})`, () => {
  let container: Container;

  beforeEach(() => {
    container = new Container();
    container.bindMock(Logger, {
      debug: vi.fn(),
      info: vi.fn(),
      warn: vi.fn(),
      error: vi.fn(),
    });
    container.bind(RequestContext);
    container.bindTransient(TypedRequestContext);
  });

  test('direct RequestContext set/get', async ({ bench }) => {
    await bench(
      'direct RequestContext set/get',
      repeatAsync(async () => {
        const requestContext = container.get(RequestContext);
        await requestContext.run(async () => {
          requestContext.set('requestId', 'req-123');
          requestContext.set('requestStartTime', 1_234_567_890);
          requestContext.get('requestId');
          requestContext.get('requestStartTime');
        });
      }),
    ).run();
  });

  test('TypedRequestContext set/get', async ({ bench }) => {
    await bench(
      'TypedRequestContext set/get',
      repeatAsync(async () => {
        const requestContext = container.get(RequestContext);
        const ctx = container.get(TypedRequestContext);
        await requestContext.run(async () => {
          ctx.set(RequestIdKey, 'req-123');
          ctx.set(RequestStartTimeKey, 1_234_567_890);
          ctx.get(RequestIdKey);
          ctx.get(RequestStartTimeKey);
        });
      }),
    ).run();
  });
});
