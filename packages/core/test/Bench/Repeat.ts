/**
 * Calls in one measurement. It is part of the title of every bench: CodSpeed
 * tells benches apart by title, so another number starts a new history instead
 * of being compared with the times of this one.
 */
export const CALLS = 50;

/**
 * Runs a synchronous benchmark body several times per measurement.
 *
 * CodSpeed runs a full garbage collection and then counts the instructions of
 * one single call. The first call after a collection is not like the others:
 * `new Request(url)` alone takes 58,585 instructions every time once it is
 * warm, and anything from 295,000 to 485,000 right after a collection. Measured
 * that way the same code moved by up to 60% between two runs. Over many calls
 * the first one no longer decides.
 *
 * The time reported is that of all the calls together.
 *
 * @param {() => unknown} body - The code to measure
 * @returns {() => void} The code, run `CALLS` times
 */
export function repeat(body: () => unknown): () => void {
  return () => {
    for (let index = 0; index < CALLS; index++) {
      body();
    }
  };
}

/**
 * Runs an asynchronous benchmark body several times per measurement, one call
 * after the other. See {@link repeat} for the reason.
 *
 * CodSpeed tells the two kinds apart by the function it is given, so this one
 * has to stay an `async` function.
 *
 * @param {() => Promise<unknown>} body - The code to measure
 * @returns {() => Promise<void>} The code, run `CALLS` times
 */
export function repeatAsync(body: () => Promise<unknown>): () => Promise<void> {
  return async () => {
    for (let index = 0; index < CALLS; index++) {
      // the calls must not overlap: one request at a time is what is measured
      // eslint-disable-next-line no-await-in-loop
      await body();
    }
  };
}
