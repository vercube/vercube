import { describe, expect, it } from 'vitest';
import { FastResponse } from '../../src';
import { own, ownResult, trackOwnResponses, writable } from '../../src/Utils/OwnResponse';

describe('writable', () => {
  it('returns a response the framework built as it is', () => {
    const response = own(new FastResponse('text'));

    expect(writable(response)).toBe(response);
  });

  it('copies a response of the application once', () => {
    const response = new Response(null, { status: 202, statusText: 'Taken', headers: { 'x-own': '1' } });
    const copy = writable(response);

    copy.headers.set('x-added', '1');

    expect(copy).not.toBe(response);
    expect(writable(copy)).toBe(copy);
    expect([copy.status, copy.statusText, copy.headers.get('x-own')]).toEqual([202, 'Taken', '1']);
    expect([...response.headers]).toEqual([['x-own', '1']]);
  });

  it('keeps every cookie of the response', () => {
    const response = new Response(null);

    response.headers.append('set-cookie', 'a=1');
    response.headers.append('set-cookie', 'b=2');

    expect(writable(response).headers.getSetCookie()).toEqual(['a=1', 'b=2']);
  });

  it.each([
    ['a native response', (): Response => new Response('text')],
    ['a FastResponse', (): Response => new FastResponse('text')],
    [
      'a FastResponse that was asked for its body',
      (): Response => {
        const response = new FastResponse('text');

        return response.body === null ? response : response;
      },
    ],
  ])('hands over the body of %s', async (_name, create) => {
    expect(await writable(create()).text()).toBe('text');
  });

  it('copies a response whose headers are immutable', () => {
    const copy = writable(Response.redirect('https://example.com/', 302));

    copy.headers.set('x-added', '1');

    expect([copy.status, copy.headers.get('location'), copy.headers.get('x-added')]).toEqual([302, 'https://example.com/', '1']);
  });

  it('never copies a 101, which holds a socket', () => {
    const response = new Response(null);

    Object.defineProperty(response, 'status', { value: 101 });

    expect(writable(response)).toBe(response);
  });

  it('marks serialized results once something asks for it', () => {
    trackOwnResponses();

    const response = ownResult(new FastResponse('{}'));

    expect(writable(response)).toBe(response);
  });
});
