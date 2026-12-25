/** The text a response was built from, for the responses the framework serializes itself. */
const BODIES: WeakMap<Response, string> = new WeakMap();

/** Whether anything reads {@link BODIES}; off until a compressor exists. */
let tracking = false;

/**
 * Turns remembering response bodies on. Called when a response compressor is
 * created, so a process that never configured compression pays nothing. It is
 * never turned off again: another application of the process may still
 * compress, and what an application that stopped pays is one entry per
 * response that dies with it.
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
 * The text has to be the body, to the character: when the response is
 * compressed, this text is what is sent, not the body. Build the response from
 * the same variable that is handed here.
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
