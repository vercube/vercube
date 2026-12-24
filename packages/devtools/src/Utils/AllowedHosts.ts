/**
 * Whether devtools without a token may answer a request sent to this host.
 *
 * A website can point its own name at `127.0.0.1` once a visitor has loaded it
 * (DNS rebinding). For the browser its pages are then same-origin with the
 * application on the developer's machine, and could read everything devtools
 * recorded. What such a request cannot hide is the name it was sent to.
 *
 * `localhost`, the names below it and IP addresses are always allowed: none of
 * them can be pointed anywhere else.
 *
 * @param request - The incoming request
 * @param allowed - The `allowedHosts` option: names, `.example.com` for a name and everything below it, or `true` for any
 * @returns Whether the host is allowed
 */
export function isAllowedHost(request: Request, allowed: readonly string[] | true): boolean {
  if (allowed === true) {
    return true;
  }

  // The header and not `request.url`: behind a trusted proxy the URL is built
  // from `X-Forwarded-Host`, which a script may set. It may not set `Host`.
  const name = hostname(request.headers.get('host') ?? new URL(request.url).host);

  if (name === null) {
    return false;
  }

  if (name === 'localhost' || name.endsWith('.localhost') || isAddress(name)) {
    return true;
  }

  return allowed.some((entry) => {
    const wanted = entry.trim().toLowerCase();

    return wanted.startsWith('.') ? name === wanted.slice(1) || name.endsWith(wanted) : name === wanted;
  });
}

/**
 * The name in a `Host` header, the way a browser spells it: in lower case,
 * without the port and without the dot a full name may end with.
 *
 * @param host - The value of the header
 * @returns The name, or null when the value is not a host
 */
function hostname(host: string): string | null {
  // a browser sends nothing but a name and a port, and a URL would accept more
  if (/[/\\@?#\s]/.test(host)) {
    return null;
  }

  try {
    return new URL(`http://${host}`).hostname.replace(/\.$/, '') || null;
  } catch {
    return null;
  }
}

/**
 * Whether a name taken from a URL is an IP address. The parser puts an IPv6
 * address in brackets, and refuses a name that ends in a number and is not an
 * IPv4 address.
 *
 * @param name - The name
 * @returns True for an address
 */
function isAddress(name: string): boolean {
  return name.startsWith('[') || /^\d+\.\d+\.\d+\.\d+$/.test(name);
}
