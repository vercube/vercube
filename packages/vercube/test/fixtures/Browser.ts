// What a browser application imports from the umbrella. Bundled for the browser
// by test/Browser.test.ts: it must pull no server code and no Node builtin.
import { createClient } from 'vercube/client';

export const api = createClient({ baseURL: 'https://api.example.test' });
