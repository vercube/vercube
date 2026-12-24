import type { Config } from '@netlify/functions';

// Netlify sets no NODE_ENV for a function, and an application that finds none
// runs in development mode. It is read while the application loads, so this
// comes first and the import below is a dynamic one.
process.env.NODE_ENV ??= process.env.NETLIFY_DEV ? 'development' : 'production';

// @ts-expect-error the build emits no declarations for the entry
const { netlify } = await import('../../dist/index.mjs');

export default netlify;

// every path that is not a file in `public`
export const config: Config = { path: '/*', preferStatic: true };
