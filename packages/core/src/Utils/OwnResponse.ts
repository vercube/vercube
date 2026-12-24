import { FastResponse } from '../Types/CommonTypes';

/**
 * The responses made for the request being answered: those the framework
 * built, and its copies of those the application returned.
 */
const OWN: WeakSet<Response> = new WeakSet();

/** Whether anything writes to finished responses; off until CORS, the security headers or a compressor exist. */
let tracking = false;

/** What the response class of `srvx` offers on Node beyond a `Response`. */
interface NodeResponse {
  _withHeaders?: (headers: Headers) => Response;
}

/**
 * Turns marking the responses of serialized results on, see {@link ownResult}.
 * Called by what writes to finished responses when it is created, so an
 * application without any of it pays nothing.
 *
 * @returns {void}
 */
export function trackOwnResponses(): void {
  tracking = true;
}

/**
 * Marks a response as made for the request being answered, so its headers may
 * be written to.
 *
 * @param {Response} response - A response the framework has just built
 * @returns {Response} The same response
 */
export function own(response: Response): Response {
  OWN.add(response);

  return response;
}

/**
 * Marks the response of a serialized result, which is what nearly every request
 * ends with, as {@link own} does. Only while something looks at the mark: a
 * response without it is copied, which is slower but never wrong.
 *
 * @param {Response} response - A response the framework has just built
 * @returns {Response} The same response
 */
export function ownResult(response: Response): Response {
  if (tracking) {
    OWN.add(response);
  }

  return response;
}

/**
 * A response whose headers may be written to: the one it is handed when the
 * framework made it for this request, a copy otherwise.
 *
 * What a handler, a middleware or an error handler returns belongs to the
 * application, which may send it again. A response without a body can be sent
 * any number of times, so one kept in a constant is a normal thing to have, and
 * a header written to it reaches every later request: the session cookie of one
 * user would be handed to the next. The headers of a response from `fetch()` or
 * `Response.redirect()` cannot be written to at all.
 *
 * A 101 is not copied. It hands the connection over to a WebSocket, so it is
 * made for one request, and a copy would lose the socket.
 *
 * @param {Response} response - Any response
 * @returns {Response} The response, or a copy of it
 */
export function writable(response: Response): Response {
  return response.status < 200 || OWN.has(response) ? response : own(copy(response));
}

/**
 * A response whose headers name the type of its body, if anything does.
 *
 * On Node a `FastResponse` made from a plain string has no `Content-Type` until
 * the native response is built from it, which asking for its `type` does. That
 * is done on the framework's copy, as a copy made afterwards would no longer
 * know the length of the body.
 *
 * @param {Response} response - Any response
 * @returns {Response} The response, or a copy of it
 */
export function typed(response: Response): Response {
  if (response.headers.has('content-type') || (response as NodeResponse)._withHeaders === undefined) {
    return response;
  }

  const target = writable(response);

  return target.type === 'error' ? response : target;
}

/**
 * Copies a response with its headers. The body is not copied but handed over,
 * so of two responses with the same body only one can be sent.
 *
 * @param {Response} response - The response
 * @returns {Response} The copy
 */
function copy(response: Response): Response {
  const { _withHeaders: withHeaders } = response as NodeResponse;

  // On Node this class keeps the string or buffer it was built from. Asking it
  // for its body turns that into a stream, which is slower to send and has no
  // `Content-Length`.
  if (typeof withHeaders === 'function') {
    return withHeaders.call(response, new Headers(response.headers));
  }

  // The response is its own init: on Cloudflare it carries more than the
  // standard names, such as `encodeBody`, and only this keeps them.
  return new FastResponse(response.body, response);
}
