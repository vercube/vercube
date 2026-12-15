import { readFileSync } from 'node:fs';
import { resolveImportSource } from '@vercube/scan';
import { parseSync } from 'oxc-parser';
import { ignorePatterns, scanFiles, type FileInfo } from '../_internal/scan';
import { MIDDLEWARE_IMPORT_SOURCE, transformMiddleware, type MiddlewareInfo } from '../build/Middleware';
import type { Nitro } from 'nitro/types';

/**
 * Gets the transformed middleware from the middleware directory.
 */
export async function getTransformedMiddlewares(nitro: Nitro): Promise<MiddlewareInfo[]> {
  const files = await scanMiddlewares(nitro);
  return (await Promise.all(files.map((file) => transformMiddleware(file))).then((r) => r.flat())).map((middleware) => ({
    ...middleware,
    import: resolveImportSource(middleware.import, MIDDLEWARE_IMPORT_SOURCE, middleware.fullPath),
  }));
}

/**
 * Scans the middleware directory and keeps Nitro away from every file in it
 * that is not a middleware of Nitro itself.
 */
export async function scanMiddlewares(nitro: Nitro): Promise<FileInfo[]> {
  const files = await scanFiles(nitro, 'middleware');

  // Nitro imports every middleware file it scans by its default export and
  // registers it as an H3 middleware, so it gets only the files it can use.
  // A middleware class, a class that extends one and a helper stay away from it.
  const ignored = files.filter((file) => !isNitroMiddleware(readFileSync(file.fullPath, 'utf8'), file.fullPath));

  nitro.options.ignore = [...new Set([...(nitro.options.ignore ?? []), ...ignorePatterns(nitro, ignored)])];

  return files;
}

/**
 * Tells whether a file of the middleware directory is a middleware of Nitro:
 * it has a default export, and that export is a value other than a class.
 *
 * @param code - The source of the file
 * @param fileName - The name of the file, its extension picks the syntax
 * @returns true when the file can be left to Nitro
 */
export function isNitroMiddleware(code: string, fileName: string = 'file.ts'): boolean {
  const { body } = parseSync(fileName, code).program;
  // the names of this file that are a class or a type, and so no handler
  const others = new Set<string>();

  for (const node of body as any[]) {
    const declaration = node.type === 'ExportNamedDeclaration' ? node.declaration : node;

    if (/^(Class|TSInterface|TSTypeAlias)/.test(declaration?.type ?? '') && declaration.id) {
      others.add(declaration.id.name);
    }

    for (const { id, init } of declaration?.type === 'VariableDeclaration' ? declaration.declarations : []) {
      if (isClass(init) && id.type === 'Identifier') {
        others.add(id.name);
      }
    }
  }

  return body.some((node: any) => {
    if (node.type === 'ExportDefaultDeclaration') {
      const { declaration } = node;

      // `export default class {}`, `export default interface X {}`, or `export default Name` of one of them
      return !(
        isClass(declaration) ||
        declaration.type === 'TSInterfaceDeclaration' ||
        (declaration.type === 'Identifier' && others.has(declaration.name))
      );
    }

    // `export { handler as default }`
    return (
      node.type === 'ExportNamedDeclaration' &&
      node.exportKind !== 'type' &&
      node.specifiers.some(
        (specifier: any) =>
          (specifier.exported.name ?? specifier.exported.value) === 'default' &&
          specifier.exportKind !== 'type' &&
          (node.source || !others.has(specifier.local.name ?? specifier.local.value)),
      )
    );
  });
}

/**
 * Tells whether an expression or a declaration is a class, in parentheses or not.
 * @param node - The AST node
 * @returns true for a class
 */
function isClass(node: any): boolean {
  return node?.type === 'ParenthesizedExpression' ? isClass(node.expression) : Boolean(node?.type?.startsWith('Class'));
}
