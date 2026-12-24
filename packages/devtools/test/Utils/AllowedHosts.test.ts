import { describe, expect, it } from 'vitest';
import { isAllowedHost } from '../../src/Utils/AllowedHosts';

/** A request as the server sees it, sent to the given host. */
function sentTo(host: string, headers: Record<string, string> = {}): Request {
  return new Request('http://localhost/_devtools', { headers: { host, ...headers } });
}

describe('isAllowedHost', () => {
  it.each([
    'localhost',
    'localhost:3000',
    'LOCALHOST:3000',
    'localhost.:3000',
    'api.localhost:3000',
    '127.0.0.1:3000',
    '127.8.9.10',
    '192.168.1.20:3000',
    '0.0.0.0:3000',
    '[::1]:3000',
    '[fe80::1]',
  ])('allows %s', (host) => {
    expect(isAllowedHost(sentTo(host), [])).toBe(true);
  });

  it.each([
    'attacker.example',
    'attacker.example:3000',
    'localhost.attacker.example',
    'notlocalhost',
    '127.0.0.1.attacker.example',
    '127.0.0.1.nip.io',
    'attacker.example:3000@localhost',
    'localhost/@attacker.example',
    'localhost#attacker.example',
    '',
    ':3000',
    'a b',
  ])('refuses %j', (host) => {
    expect(isAllowedHost(sentTo(host), [])).toBe(false);
  });

  it('allows the names it is given, whatever their case', () => {
    expect(isAllowedHost(sentTo('App.Test:3000'), ['app.test'])).toBe(true);
    expect(isAllowedHost(sentTo('app.test'), ['APP.test'])).toBe(true);
    expect(isAllowedHost(sentTo('sub.app.test'), ['app.test'])).toBe(false);
    expect(isAllowedHost(sentTo('myapp.test'), ['app.test'])).toBe(false);
  });

  it('allows everything below a name that starts with a dot', () => {
    expect(isAllowedHost(sentTo('dev.example.com'), ['.dev.example.com'])).toBe(true);
    expect(isAllowedHost(sentTo('a.b.dev.example.com'), ['.dev.example.com'])).toBe(true);
    expect(isAllowedHost(sentTo('evildev.example.com'), ['.dev.example.com'])).toBe(false);
  });

  it('allows any host with true', () => {
    expect(isAllowedHost(sentTo('attacker.example'), true)).toBe(true);
  });

  it('does not take the word of a forwarded header or of the URL', () => {
    expect(isAllowedHost(sentTo('attacker.example', { 'x-forwarded-host': 'localhost', forwarded: 'host=localhost' }), [])).toBe(
      false,
    );
  });

  it('uses the URL of a request without the header', () => {
    expect(isAllowedHost(new Request('http://localhost/_devtools'), [])).toBe(true);
    expect(isAllowedHost(new Request('http://attacker.example/_devtools'), [])).toBe(false);
  });
});
