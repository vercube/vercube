import { describe, expect, it } from 'vitest';
import { pathShape, toOpenApiPaths } from '../../src/Utils/OpenApiPath';

/** The only path a template is documented as. */
const path = (input: string) => {
  const paths = toOpenApiPaths(input);

  expect(paths).toHaveLength(1);

  return paths[0];
};

/** Every path a template is documented as. */
const paths = (input: string) => toOpenApiPaths(input).map((entry) => entry.path);

describe('toOpenApiPaths', () => {
  it('should leave static paths untouched', () => {
    expect(path('/api/pages')).toEqual({ path: '/api/pages', params: [], absent: [], patterns: {} });
  });

  it('should convert named params', () => {
    expect(path('/pages/:pageId/comments/:id')).toMatchObject({
      path: '/pages/{pageId}/comments/{id}',
      params: ['pageId', 'id'],
    });
  });

  it('should convert params embedded in a segment', () => {
    expect(path('/files/:name.:ext')).toMatchObject({ path: '/files/{name}.{ext}', params: ['name', 'ext'] });
  });

  it('should name unnamed params the way rou3 1.0 does', () => {
    expect(path('/a/*')).toMatchObject({ path: '/a/{0}', params: ['0'] });
    expect(path(String.raw`/a/(\d+)`)).toMatchObject({ path: '/a/{0}', params: ['0'], patterns: { 0: String.raw`\d+` } });
    expect(path('/a/*.png')).toMatchObject({ path: '/a/{0}.png', params: ['0'] });
    expect(path('/a/*/b/(x|y)')).toMatchObject({ path: '/a/{0}/b/{1}', params: ['0', '1'] });
    expect(path('/assets/**')).toMatchObject({ path: '/assets/{_}', params: ['_'] });
    expect(path('/assets/**:rest')).toMatchObject({ path: '/assets/{rest}', params: ['rest'] });
  });

  it('should drop modifiers and expressions from the path', () => {
    expect(path(String.raw`/a/:id(\d+)`)).toEqual({
      path: '/a/{id}',
      params: ['id'],
      absent: [],
      patterns: { id: String.raw`\d+` },
    });
    expect(path('/a/:p+')).toMatchObject({ path: '/a/{p}', params: ['p'] });
    expect(path('/a/:id((a)|b)/x')).toMatchObject({ path: '/a/{id}/x', patterns: { id: '(a)|b' } });
  });

  it('should list a path with and without an optional param', () => {
    expect(toOpenApiPaths(String.raw`/a/:id(\d+)?`)).toEqual([
      { path: '/a/{id}', params: ['id'], absent: [], patterns: { id: String.raw`\d+` } },
      { path: '/a', params: [], absent: ['id'], patterns: {} },
    ]);
    expect(paths('/a/:p*')).toEqual(['/a/{p}', '/a']);
    expect(paths('/:lang?/docs/:id')).toEqual(['/{lang}/docs/{id}', '/docs/{id}']);
    expect(paths('/:id?')).toEqual(['/{id}', '/']);
    expect(paths('/v:version?')).toEqual(['/v{version}', '/v']);
  });

  it('should list paths that only differ in a parameter name once', () => {
    // `/a/1` is read as `a`
    expect(paths('/a/:a?/:b?')).toEqual(['/a/{a}/{b}', '/a/{a}', '/a']);
  });

  it('should read groups', () => {
    expect(paths('/users{/:id}?/posts')).toEqual(['/users/{id}/posts', '/users/posts']);
    expect(paths('/users{/:id}/posts')).toEqual(['/users/{id}/posts']);
    expect(paths(String.raw`/blog/:id(\d+){-:title}?`)).toEqual(['/blog/{id}-{title}', '/blog/{id}']);
    expect(paths('/book{s}?')).toEqual(['/books', '/book']);
  });

  it('should keep escaped characters literal', () => {
    expect(path(String.raw`/a/\:lit`)).toEqual({ path: '/a/:lit', params: [], absent: [], patterns: {} });
    expect(path(String.raw`/a/\*`)).toMatchObject({ path: '/a/*', params: [] });
  });

  it('should keep a colon that starts no name literal, and an unclosed group as a pattern', () => {
    expect(path('/a/:/x')).toMatchObject({ path: '/a/:/x', params: [] });
    expect(path(String.raw`/a/(\d+`)).toMatchObject({ path: '/a/{0}', patterns: { 0: String.raw`\d+` } });
  });

  it('should always start with a slash', () => {
    expect(path('users/:id')).toMatchObject({ path: '/users/{id}' });
  });
});

describe('pathShape', () => {
  it('should ignore parameter names and a trailing slash', () => {
    expect(pathShape('/a/{id}/')).toBe(pathShape('/a/{name}'));
    expect(pathShape('/a/{id}')).not.toBe(pathShape('/a'));
    expect(pathShape('/')).toBe('/');
  });
});
