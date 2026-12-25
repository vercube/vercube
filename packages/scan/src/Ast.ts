/**
 * Unwraps export declarations to retrieve the underlying class node,
 * along with metadata about the export style.
 *
 * Handles the following AST patterns:
 * - `ExportDefaultDeclaration` wrapping a `ClassDeclaration` → `isDefault: true`
 * - `ExportNamedDeclaration` wrapping a `ClassDeclaration` → `isDefault: false`
 * - Direct `ClassDeclaration` or `Class` nodes → `isDefault: false`
 *
 * @param node - An AST node from the program body to inspect.
 * @returns An object containing the class AST node and whether it is a default export, or `null` if not a class.
 */
export function getClassNode(node: any): { classNode: any; isDefault: boolean } | null {
  if (node.type === 'ExportDefaultDeclaration') {
    const decl = node.declaration;
    if (decl?.type === 'ClassDeclaration' || decl?.type === 'Class') {
      return { classNode: decl, isDefault: true };
    }
  }
  if (node.type === 'ExportNamedDeclaration') {
    const decl = node.declaration;
    if (decl?.type === 'ClassDeclaration' || decl?.type === 'Class') {
      return { classNode: decl, isDefault: false };
    }
  }
  if (node?.type === 'ClassDeclaration' || node?.type === 'Class') {
    return { classNode: node, isDefault: false };
  }
  return null;
}

/**
 * Builds an import statement for a class, choosing default vs named syntax.
 *
 * @param className - The class identifier to import.
 * @param source - The module specifier to import from.
 * @param isDefault - Whether the class is a default export.
 * @returns The generated import statement string.
 */
export function buildImport(className: string, source: string, isDefault: boolean): string {
  return isDefault ? `import ${className} from '${source}';` : `import { ${className} } from '${source}';`;
}

/**
 * Reads a decorator argument as a static string.
 *
 * Supports string literals and template literals without expressions.
 *
 * @param arg - The AST node of the argument, or `undefined` when absent.
 * @returns The string value, or `null` if the argument cannot be read statically.
 */
export function readStaticString(arg: any): string | null {
  if (arg?.type === 'Literal' && typeof arg.value === 'string') return arg.value;
  if (arg?.type === 'TemplateLiteral' && arg.expressions?.length === 0) {
    return arg.quasis?.[0]?.value?.cooked ?? null;
  }
  return null;
}

/**
 * Finds a decorator by name and reads its first argument statically.
 *
 * @param decorators - The array of decorator AST nodes to search, or `undefined` if none exist.
 * @param name - The decorator function name to match against (e.g. 'Controller').
 * @returns `null` if the decorator is not found, otherwise `{ value }` where `value` is the
 * argument string, `''` when no argument is given, or `null` when the argument is not statically readable.
 */
export function findDecoratorArg(decorators: any[] | undefined, name: string): { value: string | null } | null {
  if (!decorators) return null;
  for (const dec of decorators) {
    const expr = dec.expression;
    if (expr?.type === 'CallExpression' && expr.callee?.name === name) {
      const arg = expr.arguments?.[0];
      return { value: arg === undefined ? '' : readStaticString(arg) };
    }
  }
  return null;
}

/**
 * Searches a list of decorators for a `CallExpression` matching the given name
 * and extracts its first string argument.
 *
 * Used to retrieve the path argument from decorators like `@Controller('/api/foo')`.
 * Template literals without expressions are supported. If the decorator is found but
 * has no readable string argument, an empty string is returned.
 * If no matching decorator is found, `null` is returned.
 *
 * @param decorators - The array of decorator AST nodes to search, or `undefined` if none exist.
 * @param name - The decorator function name to match against (e.g. 'Controller').
 * @returns The string argument value, an empty string if no readable argument is provided, or `null` if the decorator is not found.
 */
export function extractDecoratorArg(decorators: any[] | undefined, name: string): string | null {
  const found = findDecoratorArg(decorators, name);
  return found === null ? null : (found.value ?? '');
}

/**
 * Returns true if the given decorators array contains a decorator matching `name`.
 * Supports both `@Name` identifier and `@Name()` call expression styles.
 *
 * @param decorators - The array of decorator AST nodes to search.
 * @param name - The decorator name to match.
 * @returns Whether a matching decorator exists.
 */
export function hasDecorator(decorators: any[] | undefined, name: string): boolean {
  if (!decorators) return false;
  for (const dec of decorators) {
    const expr = dec.expression;
    if (expr?.type === 'CallExpression' && expr.callee?.name === name) return true;
    if (expr?.type === 'Identifier' && expr.name === name) return true;
  }
  return false;
}

/**
 * Returns true if the class node extends a superclass with the given name.
 *
 * @param classNode - The class AST node to inspect.
 * @param name - The expected superclass identifier name.
 * @returns Whether the class extends the named superclass.
 */
export function extendsSuperClass(classNode: any, name: string): boolean {
  return classNode.superClass?.type === 'Identifier' && classNode.superClass.name === name;
}

/**
 * Normalizes a route path by removing duplicate slashes and ensuring
 * the path starts with a single leading slash.
 *
 * @param path - The raw concatenated path string to normalize.
 * @returns A cleaned path string with a leading slash and no duplicate separators.
 */
export function normalizePath(path: string): string {
  return '/' + path.split('/').filter(Boolean).join('/');
}

/** A placeholder of a route template. */
export interface RouteParam {
  /** Its name, or the position the router numbers it with, `0` for the first unnamed one. */
  name: string;
  /** Whether the route matches without it. */
  optional: boolean;
}

/**
 * The tokens of a route template: an escaped character, the start and the end
 * of a group, a named placeholder, a wildcard and an opening parenthesis.
 */
const TOKEN = /\\.|\{|\}\??|(?:\*\*)?:([A-Za-z_]\w*)|\*\*?|\(/g;

/**
 * Reads the placeholders of a route template the way the router does.
 *
 * `:name?`, `:name*`, everything in a `{group}?`, a wildcard at the end of the
 * route and a `**` segment are optional.
 *
 * @param route - The route template.
 * @returns The placeholders, in order.
 */
export function parseRouteParams(route: string): RouteParam[] {
  const params: RouteParam[] = [];
  let unnamed = 0;
  let group = 0;

  TOKEN.lastIndex = 0;

  for (let match = TOKEN.exec(route); match; match = TOKEN.exec(route)) {
    const [token, name] = match;

    if (token === '{') {
      group = params.length;
    } else if (token === '}?') {
      for (const param of params.slice(group)) {
        param.optional = true;
      }
    } else if (name !== undefined) {
      // an expression may hold every other token, so it is skipped whole
      TOKEN.lastIndex = endOfExpression(route, TOKEN.lastIndex);
      params.push({ name, optional: /[?*]/.test(route[TOKEN.lastIndex] ?? '') });
      // the `*` of `:name*` is not a wildcard
      TOKEN.lastIndex += /[?+*]/.test(route[TOKEN.lastIndex] ?? '') ? 1 : 0;
    } else if (token === '(') {
      TOKEN.lastIndex = endOfExpression(route, match.index);
      params.push({ name: String(unnamed++), optional: false });
    } else if (token.startsWith('*')) {
      const next = route[TOKEN.lastIndex];

      params.push({ name: String(unnamed++), optional: next === undefined || (token === '**' && next === '/') });
    }
  }

  return params;
}

/**
 * @param route - The route template.
 * @param start - Where an expression in parentheses may start.
 * @returns The index after it, or `start` when there is none.
 */
function endOfExpression(route: string, start: number): number {
  if (route[start] !== '(') {
    return start;
  }

  let depth = 0;

  for (let index = start; index < route.length; index++) {
    if (route[index] === '\\') {
      index++;
    } else if (route[index] === '(') {
      depth++;
    } else if (route[index] === ')' && --depth === 0) {
      return index + 1;
    }
  }

  return route.length;
}

/**
 * Extracts the names of the `:name` parameters of a route template, without
 * their expressions and modifiers.
 *
 * @param route - The normalized route path to scan for parameters.
 * @returns An array of parameter name strings, empty if none are found.
 */
export function extractParams(route: string): string[] {
  return parseRouteParams(route)
    .map(({ name }) => name)
    .filter((name) => !/^\d/.test(name));
}
