import scopedHandler from '@vercube/nitro/runtime/handler';
import { SchemaPlugin as ScopedSchemaPlugin } from '@vercube/schema';
import { vercube as scopedVercube } from '@vercube/vite';
// The same as Types.ts for the entries of the optional peers, which an
// application has only once it installed the peer (`@vercube/nitro`,
// `@vercube/schema`, `@vercube/vite`).
import handler from 'vercube/nitro/runtime/handler';
import { SchemaPlugin } from 'vercube/schema';
import { vercube } from 'vercube/vite';

declare const schema: SchemaPlugin;
declare const scopedSchema: ScopedSchemaPlugin;

export const plugins: [ScopedSchemaPlugin, SchemaPlugin] = [schema, scopedSchema];
export const vitePlugin: typeof scopedVercube = vercube;
export const scopedVitePlugin: typeof vercube = scopedVercube;
// a default export is mirrored too, which `export *` alone would not do
export const defaultExport: typeof scopedHandler = handler;
export const scopedDefaultExport: typeof handler = scopedHandler;
