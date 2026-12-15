import { vercubeNitro } from '@vercube/nitro';
import { defineConfig } from 'nitro';

// the server directory is not `src`, the name the example and the docs use
export default defineConfig({
  modules: [vercubeNitro({ scanDirs: ['routes', 'services'] })],
  serverDir: './server',
});
