import { defineHandler } from 'nitro';

// a middleware of Nitro itself, next to a middleware class of Vercube
export default defineHandler((event) => {
  event.res.headers.set('x-nitro-middleware', 'on');
});
