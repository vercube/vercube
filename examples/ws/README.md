<div align="center">
  <a href="https://vercube.dev/"><img src="../../.github/assets/logo.png" alt="Vite logo" width="200"></a>
</div>

# Vercube WebSocket Example

A minimal example showcasing WebSocket functionality in Vercube. This template demonstrates how to set up WebSocket connections, handle real-time messaging, and implement namespaces using Vercube's WebSocket module.

## <a name="getting-started">🚀 Quick Start</a>

```sh
$ pnpm install && pnpm -w build   # once: installs the monorepo and builds its packages
$ pnpm dev
```

Then send a message to the `/foo` namespace from a second terminal:

```sh
$ node -e "const ws = new WebSocket('ws://localhost:3000/foo'); ws.onopen = () => ws.send(JSON.stringify({ event: 'foo', data: { hi: 1 } })); ws.onmessage = (e) => { console.log(e.data); ws.close() }"
{"event":"testing","data":{"foo":"bar","message":{"hi":1}}}
```
