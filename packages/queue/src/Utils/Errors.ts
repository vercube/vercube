import { QueueError } from '../Errors/QueueError';

/**
 * Turns any thrown value into a {@link QueueError}, leaving queue errors alone so
 * their operation and `retryable` flag survive.
 *
 * @param error - The value that was thrown.
 * @param message - Message of the resulting error.
 * @param operation - Queue operation that failed.
 * @param metadata - Additional non-sensitive context.
 * @returns The error to throw.
 */
export function toQueueError(error: unknown, message: string, operation: string, metadata?: Record<string, unknown>): QueueError {
  return error instanceof QueueError ? error : new QueueError(message, operation, error as Error, metadata);
}

/**
 * Turns whatever a handler threw into an `Error`. `Promise.reject()` rejects
 * with nothing at all, and the failure policy reads the message of the error.
 *
 * @param error - The value that was thrown.
 * @returns The value itself when it carries a message, an error with it as the cause otherwise.
 */
export function asError(error: unknown): Error {
  if (typeof (error as Error | null | undefined)?.message === 'string') {
    return error as Error;
  }

  // bare-error: wraps a value a handler threw that is not an error
  return new Error(typeof error === 'string' ? error : 'The handler threw a value that is not an error', { cause: error });
}
