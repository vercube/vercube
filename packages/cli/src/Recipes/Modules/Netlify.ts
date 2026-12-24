import { relative } from 'pathe';
import { defineRecipe } from '../Apply';
import { bundleConfig } from './BundledConfig';
import { VERSIONS } from './Versions';
import type { Project } from '../Project';

const FUNCTION = `import type { Config } from '@netlify/functions';

// Netlify sets no NODE_ENV for a function, and an application that finds none
// runs in development mode. It is read while the application loads, so this
// comes first and the import below is a dynamic one.
process.env.NODE_ENV ??= process.env.NETLIFY_DEV ? 'development' : 'production';

// @ts-expect-error the build emits no declarations for the entry
const { netlify } = await import('../../dist/index.mjs');

export default netlify;

// every path that is not a file in \`public\`
export const config: Config = { path: '/*', preferStatic: true };
`;

/**
 * The build settings. Netlify reads the paths and runs the command from the
 * root of the repository, also when the file is next to an application of a
 * workspace.
 *
 * @param {string} dir - The application, relative to the root, with a trailing slash; empty when it is the root
 * @returns {string} The content of netlify.toml
 */
const netlifyToml = (dir: string): string => `[build]
  command = "${dir ? `cd ${dir} && npm run build` : 'vercube build'}"
  # served by Netlify's CDN before the function is asked
  publish = "${dir}public"

[functions]
  directory = "${dir}netlify/functions"

[dev]
  # the function answers: \`netlify dev\` would start the web app of a workspace instead
  framework = "#static"
`;

/**
 * The command that deploys the application. In a workspace it runs at the
 * root, where the paths of netlify.toml start, and names the package.
 *
 * @param {Project} project - The project
 * @returns {string} The script
 */
function deployScript(project: Project): string {
  if (project.appDir === project.root) {
    return 'netlify deploy --prod';
  }

  const { name } = JSON.parse(project.read('package.json') ?? '{}') as { name?: string };

  return `cd ${relative(project.appDir, project.root)} && netlify deploy --prod --filter ${name}`;
}

export const netlifyRecipe = defineRecipe({
  id: 'netlify',
  label: 'Netlify Functions',
  kind: 'deploy',
  apply: ({ project }) => {
    project.addDependencies({ '@vercube/serverless': 'latest' });
    project.addDependencies(
      { 'netlify-cli': VERSIONS.netlifyCli, '@netlify/functions': VERSIONS.netlifyFunctions },
      { dev: true },
    );
    project.allowBuilds(['esbuild', 'sharp', 'netlify-cli', 'unix-dgram']);
    // the function bundle does not carry vercube.config.ts as a file
    bundleConfig(project);
    // app.listen() stays: \`vercube dev\` needs it, and it binds nothing in a function
    project.addToEntry('export const netlify: NetlifyHandler = toServerlessHandler(app);', {
      imports: {
        toServerlessHandler: '@vercube/serverless/netlify',
        NetlifyHandler: { from: '@vercube/serverless/netlify', type: true },
      },
    });
    project.createFile('netlify/functions/api.mts', FUNCTION);

    const dir = relative(project.root, project.appDir);

    project.createFile('netlify.toml', netlifyToml(dir && `${dir}/`));
    project.createFile('public/.gitkeep', '');
    project.bind({ name: 'NetlifyContext', from: '@vercube/serverless/netlify' });
    project.addScript('preview', 'vercube build && netlify dev');
    project.addScript('deploy', deployScript(project));
    project.addLines('.gitignore', ['.netlify']);
    project.note(
      'Run the function locally with `preview`, deploy it with `run deploy` (needs `netlify login` and `netlify link` once)',
    );

    if (dir) {
      project.note(`For deploys from Git, set the package directory of the Netlify site to ${dir}`);
    }
  },
});
