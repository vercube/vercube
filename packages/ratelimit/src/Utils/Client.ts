/** What the servers put on a request about the connection it came over. */
interface ServedRequest extends Request {
  runtime?: {
    node?: { req?: { socket?: { server?: { address?: () => unknown } } } };
    bun?: { server?: { port?: number } };
  };
}

/**
 * Who a client address counts as: an IPv4 address as itself, an IPv6 address as
 * its /64, the smallest block a customer gets. Whoever holds one address of
 * it can send from all the others, so counting them apart limits nobody.
 *
 * The limit does this on its own for the default key. Use it in a `key`
 * function that falls back to the address.
 *
 * @param {string | null} ip - The address, as a `key` function receives it
 * @returns {string | null} The key, or null without an address
 *
 * @example
 * ```ts
 * key: ({ ip, request }) => request.headers.get('x-api-key') ?? addressKey(ip)
 * ```
 */
export function addressKey(ip: string | null): string | null {
  if (!ip?.includes(':')) {
    return ip;
  }

  const groups = parseIPv6(ip);

  if (!groups) {
    return ip;
  }

  // IPv4 clients behind a translator, `::ffff:0:0/96` and `64:ff9b::/96`: one
  // /64 would hold all of them
  const prefix = groups.slice(0, 6).join(':');

  if (prefix === '0:0:0:0:0:65535' || prefix === '100:65435:0:0:0:0') {
    return [groups[6] >> 8, groups[6] & 255, groups[7] >> 8, groups[7] & 255].join('.');
  }

  return `${groups
    .slice(0, 4)
    .map((group) => group.toString(16))
    .join(':')}::/64`;
}

/**
 * Tells whether a request without a client address had one: its client closed
 * the connection, and the address went with it. Such a request still reaches
 * the handler, so letting it through uncounted would let a client that resets
 * every connection past any limit.
 *
 * A request that never had an address (`app.fetch()`, a unix socket, a
 * serverless adapter) is not one of them.
 *
 * @param {Request} request - A request the server knows no address of
 * @returns {boolean} True when the client is gone
 */
export function isClientGone(request: Request): boolean {
  if (request.signal.aborted) {
    return true;
  }

  // The server may read the request before it notices the reset. Over TCP
  // every open connection has an address, so a missing one says the same.
  const runtime = (request as ServedRequest).runtime;
  const address = runtime?.node?.req?.socket?.server?.address?.();

  return (typeof address === 'object' && address !== null) || runtime?.bun?.server?.port !== undefined;
}

/**
 * Reads the eight groups of an IPv6 address.
 * @param {string} ip - The address, with or without a zone
 * @returns {number[] | null} The groups, or null when it is not an IPv6 address
 */
function parseIPv6(ip: string): number[] | null {
  const halves = ip
    .split('%', 1)[0]
    // an IPv4 address in the last two groups
    .replace(/(\d+)\.(\d+)\.(\d+)\.(\d+)$/, (_match, a, b, c, d) => `${hex(a, b)}:${hex(c, d)}`)
    .split('::')
    .map((half) => (half === '' ? [] : half.split(':')));
  const [head, tail] = halves;
  const missing = 8 - halves.flat().length;

  if (
    halves.length > 2 ||
    (tail ? missing < 1 : missing !== 0) ||
    !halves.flat().every((group) => /^[\da-f]{1,4}$/i.test(group))
  ) {
    return null;
  }

  return [...head, ...Array.from({ length: missing }, () => '0'), ...(tail ?? [])].map((group) => Number.parseInt(group, 16));
}

/** Two decimal bytes as one hexadecimal group. */
function hex(high: string, low: string): string {
  return (Number(high) * 256 + Number(low)).toString(16);
}
