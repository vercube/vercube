# Netlify example

A Vercube application deployed as a Netlify Function. The controller reads the Netlify context of the request, and `public/hello.txt` is served by the CDN.

```sh
pnpm dev          # the application on Node, with reload
pnpm preview      # the built function behind Netlify's local CDN, at http://localhost:8888
pnpm run deploy   # needs `netlify login` and `netlify link`
```

`GET /api/foo` answers with a greeting and the visitor's country (`null` under `pnpm dev`), `GET /hello.txt` is `public/hello.txt`.

Run `preview` and `deploy` in a project of your own: `pnpm create vercube my-api --deploy netlify` sets up the same thing. Inside this monorepo the Netlify CLI looks for the site at the workspace root, and a copy of this directory alone cannot be installed, because its dependencies point into the monorepo.
