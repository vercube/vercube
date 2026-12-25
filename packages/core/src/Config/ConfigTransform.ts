import { existsSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'pathe';

/** The parts of Babel's syntax tree the plugin below reads and writes. */
interface AstNode {
  type: string;
  id?: { name: string } | null;
  decorators?: { expression: { type: string; right?: AstNode } }[] | null;
  definite?: boolean | null;
  params?: unknown[];
  body?: unknown;
}

/** A path of Babel's traversal, as far as the plugin below uses it. */
interface ProgramPath {
  node: { body: AstNode[] };
  traverse(visitor: { ClassProperty(path: { node: AstNode }): void }): void;
}

/** What Babel hands to a plugin, as far as the plugin below uses it. */
interface BabelApi {
  template: { statement(code: string): () => AstNode };
}

/**
 * A Babel plugin that lets decorated fields through. Babel is what jiti
 * compiles `vercube.config.ts` with, and everything it imports: the commands,
 * the plugins and their controllers.
 *
 * Without it Babel refuses `@Inject(Logger) gLogger!: Logger`, because it adds
 * an initial value to the field first and then rejects the `!`. A field without
 * the `!` compiles, but its class throws "Decorating class property failed"
 * when it is created: Babel expects a second plugin, which jiti does not ship,
 * to replace that value.
 *
 * @see https://github.com/babel/babel/issues/12672
 * @param api - Babel
 * @returns The plugin
 */
export function decoratedFields(api: BabelApi): object {
  return {
    name: 'vercube-decorated-fields',
    visitor: {
      Program: {
        // before the decorators are compiled
        enter(program: ProgramPath): void {
          program.traverse({
            ClassProperty({ node }) {
              for (const { expression } of node.decorators ?? []) {
                node.definite = false;

                // jiti adds `Reflect.metadata?.(type) || ((t) => t)`, whose fallback returns
                // the class in place of the field's descriptor, and the initial value is lost
                if (expression.type === 'LogicalExpression' && expression.right?.type === 'ArrowFunctionExpression') {
                  expression.right.body = { type: 'BlockStatement', body: [], directives: [] };
                }
              }
            },
          });
        },
        // the value the field was written with, instead of the error
        exit(program: ProgramPath): void {
          for (const node of program.node.body) {
            if (node.type === 'FunctionDeclaration' && node.id?.name.startsWith('_initializerWarningHelper')) {
              const { params, body } = api.template.statement(
                'function helper(field, target) { return field && field.initializer ? field.initializer.call(target) : undefined; }',
              )();

              node.params = params;
              node.body = body;
            }
          }
        },
      },
    },
  };
}

/**
 * Options for the jiti instance c12 loads the config file with, when the
 * runtime cannot import it: Node does not read decorators.
 *
 * @param cwd - The directory of the config file
 * @returns The options
 */
export function configTransformOptions(cwd: string): { fsCache: string; transformOptions: { babel: { plugins: unknown[] } } } {
  const modules = join(cwd, 'node_modules');

  return {
    // jiti's own cache does not know about the plugin, and may hold a file compiled without it
    fsCache: existsSync(modules) ? join(modules, '.cache/vercube-config') : join(tmpdir(), 'vercube-config'),
    transformOptions: { babel: { plugins: [decoratedFields] } },
  };
}
