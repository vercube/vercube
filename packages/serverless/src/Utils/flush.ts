import { TelemetryRegistry } from '@vercube/core';
import type { App } from '@vercube/core';

/**
 * Pushes out buffered telemetry before an invocation returns.
 *
 * A serverless platform is free to freeze the process the instant a response is
 * handed back, which is exactly when a batching span exporter still has the
 * request's spans in memory. Flushing here is the difference between a traced
 * function and one that only reports the invocations that happened to be
 * followed by another.
 *
 * Costs nothing when no telemetry is installed.
 *
 * With `telemetry.spans.bodies` on, the span of a request ends once its bodies
 * have been read, so this resolves no earlier than the response is complete.
 *
 * @param app - The running application
 * @param atMost - Longest wait in milliseconds, for a platform that sends the
 *   response while it is produced. The flush carries on by itself after it.
 * @returns Resolves once the buffers are empty, or the wait is over
 */
export async function flushTelemetry(app: App, atMost?: number): Promise<void> {
  const hooks = app.container.getOptional(TelemetryRegistry)?.hooks;

  if (!hooks) {
    return;
  }

  // An exporter that cannot reach its collector must not fail the invocation.
  const flushed = hooks.flush().catch(() => {});

  if (atMost === undefined) {
    await flushed;

    return;
  }

  let timer: ReturnType<typeof setTimeout> | undefined;

  await Promise.race([flushed, new Promise<void>((resolve) => (timer = setTimeout(resolve, atMost)))]);
  clearTimeout(timer);
}
