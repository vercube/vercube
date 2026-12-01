/** The text a response was built from, for the responses the framework serializes itself. */
const BODIES: WeakMap<Response, string> = new WeakMap();

/** Whether anything reads {@link BODIES}; off until a compressor exists. */
let tracking = false;

/**
 * Turns remembering response bodies on. Called when response compression is
 * set up, so an application without it pays nothing.
 *
 * @returns {void}
 */
export function trackResponseBodies(): void {
  tracking = true;
}

/**
 * Remembers the text a response was built from. A response made from a string
 * has no `Content-Length` header, and asking it for its body makes the runtime
 * build a stream: with the text at hand, its size is known without either.
 *
 * @param {Response} response - The response
 * @param {string} text - The text it was built from
 * @returns {Response} The same response
 */
export function rememberBody(response: Response, text: string): Response {
  if (tracking) {
    BODIES.set(response, text);
  }

  return response;
}

/**
 * The text a response was built from, when the framework built it.
 *
 * @param {Response} response - The response
 * @returns {string | undefined} The text
 */
export function knownBody(response: Response): string | undefined {
  return BODIES.get(response);
}
