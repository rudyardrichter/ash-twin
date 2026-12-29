# web

The ash-twin web app: Svelte 5 and SvelteKit, built as a static SPA that the
server serves.

```sh
npm install
npm run dev        # vite, with /api and /sync proxied to a server on 127.0.0.1:7777
npm run check      # svelte-check
npm run lint       # prettier and eslint
npm test           # vitest, unit and browser projects
npm run build      # writes build/, which `web_dist` in ashtwin.toml points at
```

`src/lib/markdown/build/` is the WebAssembly build of the Markdown parser in
`../markdown`; `scripts/build-markdown.sh` writes it.
