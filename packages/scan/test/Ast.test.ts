import { describe, expect, it } from 'vitest';
import {
  buildImport,
  extendsSuperClass,
  extractDecoratorArg,
  extractParams,
  getClassNode,
  hasDecorator,
  normalizePath,
  parseRouteParams,
} from '../src/Ast';

describe('normalizePath', () => {
  it('removes duplicate slashes and ensures a leading slash', () => {
    expect(normalizePath('/api//foo/')).toBe('/api/foo');
    expect(normalizePath('api/foo')).toBe('/api/foo');
    expect(normalizePath('')).toBe('/');
  });
});

describe('extractParams', () => {
  it('extracts named route parameters', () => {
    expect(extractParams('/users/:id/posts/:postId')).toEqual(['id', 'postId']);
    expect(extractParams('/health')).toEqual([]);
  });

  it('leaves the expression and the modifier out of a name', () => {
    expect(extractParams(String.raw`/n/:id(\d+)/:page?/:path+`)).toEqual(['id', 'page', 'path']);
    expect(extractParams('/files/:name.:ext')).toEqual(['name', 'ext']);
    expect(extractParams(String.raw`/lit/\:id/(\d+)/*`)).toEqual([]);
  });
});

describe('parseRouteParams', () => {
  /** The names, an optional one with a `?`. */
  const read = (route: string) => parseRouteParams(route).map(({ name, optional }) => (optional ? `${name}?` : name));

  it.each([
    ['/users/:id/posts/:postId', ['id', 'postId']],
    [String.raw`/n/:id(\d+)`, ['id']],
    [String.raw`/n/:id(\d+)?/x`, ['id?']],
    ['/n/:id(a(?:b|c)*)/:next', ['id', 'next']],
    ['/p/:path+', ['path']],
    ['/p/:path*', ['path?']],
    ['/p/**:path', ['path']],
    ['/w/*', ['0?']],
    ['/w/*.png', ['0']],
    ['/w/**', ['0?']],
    ['/**/x', ['0?']],
    [String.raw`/w/(\d+)/(a|b)`, ['0', '1']],
    ['/users{/:id}?/posts', ['id?']],
    ['/users{/:id}/posts/:post', ['id', 'post']],
    [String.raw`/lit/\:id/\*`, []],
  ])('reads %s', (route, params) => {
    expect(read(route)).toEqual(params);
  });
});

describe('buildImport', () => {
  it('chooses default vs named import syntax', () => {
    expect(buildImport('Foo', '#src', true)).toBe(`import Foo from '#src';`);
    expect(buildImport('Foo', '#src', false)).toBe(`import { Foo } from '#src';`);
  });
});

describe('getClassNode', () => {
  it('unwraps export default and named class declarations', () => {
    const defaultExport = getClassNode({
      type: 'ExportDefaultDeclaration',
      declaration: { type: 'ClassDeclaration', id: { name: 'A' } },
    });
    expect(defaultExport).toEqual({ classNode: expect.objectContaining({ id: { name: 'A' } }), isDefault: true });

    const namedExport = getClassNode({
      type: 'ExportNamedDeclaration',
      declaration: { type: 'ClassDeclaration', id: { name: 'B' } },
    });
    expect(namedExport?.isDefault).toBe(false);

    const direct = getClassNode({ type: 'ClassDeclaration', id: { name: 'C' } });
    expect(direct?.classNode.id.name).toBe('C');
  });

  it('returns null for non-class nodes', () => {
    expect(getClassNode({ type: 'ExportDefaultDeclaration', declaration: { type: 'FunctionDeclaration' } })).toBeNull();
    expect(getClassNode({ type: 'VariableDeclaration' })).toBeNull();
  });
});

describe('extractDecoratorArg', () => {
  const decorators = [
    { expression: { type: 'CallExpression', callee: { name: 'Controller' }, arguments: [{ type: 'Literal', value: '/api' }] } },
    { expression: { type: 'CallExpression', callee: { name: 'Other' }, arguments: [] } },
  ];

  it('returns the string argument for a matching decorator', () => {
    expect(extractDecoratorArg(decorators, 'Controller')).toBe('/api');
  });

  it('returns empty string when the decorator has no string argument', () => {
    const noArg = [{ expression: { type: 'CallExpression', callee: { name: 'Controller' }, arguments: [] } }];
    expect(extractDecoratorArg(noArg, 'Controller')).toBe('');
  });

  it('reads a template literal without expressions', () => {
    const tpl = [
      {
        expression: {
          type: 'CallExpression',
          callee: { name: 'Controller' },
          arguments: [{ type: 'TemplateLiteral', expressions: [], quasis: [{ value: { cooked: '/users' } }] }],
        },
      },
    ];
    expect(extractDecoratorArg(tpl, 'Controller')).toBe('/users');
  });

  it('returns null when the decorator is missing', () => {
    expect(extractDecoratorArg(decorators, 'Missing')).toBeNull();
    expect(extractDecoratorArg(undefined, 'Controller')).toBeNull();
  });
});

describe('hasDecorator', () => {
  it('matches call-expression and identifier decorator styles', () => {
    expect(hasDecorator([{ expression: { type: 'CallExpression', callee: { name: 'Injectable' } } }], 'Injectable')).toBe(true);
    expect(hasDecorator([{ expression: { type: 'Identifier', name: 'Injectable' } }], 'Injectable')).toBe(true);
    expect(hasDecorator([{ expression: { type: 'Identifier', name: 'Other' } }], 'Injectable')).toBe(false);
  });
});

describe('extendsSuperClass', () => {
  it('detects a named superclass', () => {
    expect(extendsSuperClass({ superClass: { type: 'Identifier', name: 'BaseMiddleware' } }, 'BaseMiddleware')).toBe(true);
    expect(extendsSuperClass({ superClass: { type: 'Identifier', name: 'Other' } }, 'BaseMiddleware')).toBe(false);
    expect(extendsSuperClass({}, 'BaseMiddleware')).toBe(false);
  });
});
