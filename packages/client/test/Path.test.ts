// Path templates, filled by the client and matched by the real router.
import { createApp, Router } from '@vercube/core';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { createClient } from '../src';
import type { App, RouterTypes } from '@vercube/core';

/** The URL a call requests, without the host. */
async function urlOf(path: string, params?: Record<string, string | number>): Promise<string> {
  let url = '';
  const api = createClient({
    baseURL: 'http://test',
    fetch: (request) => ((url = request.url.slice('http://test'.length)), new Response(null, { status: 204 })),
  });

  await api.get(path, { params });

  return url;
}

let app: App;

beforeAll(async () => {
  app = await createApp({ configFile: false, cfg: { requestLogging: false, logLevel: 'error' } });
});

afterAll(async () => {
  await app.close();
});

/** What the router reads from a URL when the template is its only route. */
function routed(template: string, url: string): Record<string, string> | undefined {
  const router = app.container.get(Router);

  router.initialize();
  router.addRoute({ path: template, method: 'GET', handler: {} as RouterTypes.RouterHandler });

  const match = router.resolve({ path: url, method: 'GET' });

  return match && { ...match.params };
}

describe('path templates', () => {
  it.each<[template: string, params: Record<string, string | number>, url: string, read?: Record<string, string>]>([
    [String.raw`/n/:id(\d+)`, { id: 7 }, '/n/7'],
    [String.raw`/n/:id((?:a|b)\))/x`, { id: 'a)' }, '/n/a)/x'],
    ['/o/:id?', { id: 7 }, '/o/7'],
    ['/o/:id?', {}, '/o'],
    ['/o/:id?/x', {}, '/o/x'],
    [String.raw`/o/:id(\d+)?`, { id: 7 }, '/o/7'],
    [String.raw`/o/:id(\d+)?`, {}, '/o'],
    ['/:id?', {}, '/'],
    ['/a/:a?/:b?', { a: 1 }, '/a/1'],
    ['/a/:a?/:b?', { a: 1, b: 2 }, '/a/1/2'],
    ['/f/v:id?', { id: 2 }, '/f/v2'],
    ['/f/v:id?', {}, '/f/v'],
    ['/f/:name.:ext', { name: 'a', ext: 'png' }, '/f/a.png'],
    ['/p/:path+', { path: 'a/b c' }, '/p/a/b%20c', { path: 'a/b%20c' }],
    ['/p/:path*', { path: 'a/b' }, '/p/a/b'],
    ['/p/:path*', {}, '/p'],
    ['/p/:path*/x', {}, '/p/x'],
    ['/p/:path(.*)', { path: 'a/b' }, '/p/a/b'],
    ['/p/**:path', { path: 'a/b' }, '/p/a/b'],
    ['/w/*', { 0: 'a/b' }, '/w/a/b'],
    ['/w/*', {}, '/w'],
    ['/w/**', { 0: 'a/b' }, '/w/a/b', { 0: 'a/b', _: 'a/b' }],
    ['/w/**', { _: 'a/b' }, '/w/a/b', { 0: 'a/b', _: 'a/b' }],
    ['/w/**', {}, '/w'],
    ['/w/**/x', {}, '/w/x'],
    ['/w/*.png', { 0: 'icon' }, '/w/icon.png'],
    [String.raw`/w/(\d+)/(a|b)`, { 0: 1, 1: 'b' }, '/w/1/b'],
    ['/book{s}?', {}, '/book'],
    ['/book{s}', {}, '/books'],
    ['/users{/:id}?/posts', { id: 1 }, '/users/1/posts'],
    ['/users{/:id}?/posts', {}, '/users/posts'],
    [String.raw`/blog/:id(\d+){-:title}?`, { id: 1, title: 'x' }, '/blog/1-x'],
    [String.raw`/blog/:id(\d+){-:title}?`, { id: 1 }, '/blog/1'],
    [String.raw`/lit/\:id/:id`, { id: 1 }, '/lit/:id/1'],
  ])('%s with %o requests %s', async (template, params, url, read) => {
    expect(await urlOf(template, params)).toBe(url);
    // and the router reads the same values back
    expect(routed(template, url)).toEqual(read ?? Object.fromEntries(Object.entries(params).map(([k, v]) => [k, String(v)])));
  });

  it.each<[template: string, params: Record<string, string>, name: string]>([
    [String.raw`/n/:id(\d+)`, {}, 'id'],
    ['/p/:path+', {}, 'path'],
    ['/w/*.png', {}, '0'],
    // `/users/` is another route
    ['/users/:id', { id: '' }, 'id'],
    // one of two values of an optional group
    ['/range{/:from-:to}?', { to: '2' }, 'from'],
  ])('%s with %o is missing "%s"', async (template, params, name) => {
    await expect(urlOf(template, params)).rejects.toThrow(`Missing path parameter "${name}" for ${template}`);
  });

  it('tells an optional parameter from a query string', async () => {
    expect(await urlOf('/users/:id?at=12:30#t:1', { id: 7 })).toBe('/users/7?at=12:30#t:1');
    expect(await urlOf('/users/:id?full', { id: 7 })).toBe('/users/7?full');
    expect(await urlOf('/users/:id??full', {})).toBe('/users?full');
    expect(await urlOf('/users/:id?/posts?sort=a/b', {})).toBe('/users/posts?sort=a/b');
  });

  it('leaves text that only looks like a placeholder alone', async () => {
    expect(await urlOf('/wiki/Mercury_(planet)')).toBe('/wiki/Mercury_(planet)');
    expect(await urlOf('/at/12:30')).toBe('/at/12:30');
  });

  it('refuses a dot segment in every placeholder that keeps slashes', async () => {
    for (const template of ['/p/:path+', '/p/:path*', '/p/*', '/p/**', '/p/**:path']) {
      await expect(urlOf(template, { path: 'a/../b', 0: 'a/../b' })).rejects.toThrow('cannot be "." or ".."');
    }
  });
});
