# ash-twin

ash-twin is a collaborative notes app. Everyone writes in one shared graph of
notes, but each person can only access their own notes until a link connects to
someone else's. Write a link to another note like `[[Title]]` and, if another
user already has a public note with that title, the link goes to their note
instead of creating a second one. Their note gets a backlink to yours, and the
graph you can see grows, one link at a time!

Notes are public by default. You get access to another user's public note when you
link to its title, follow a link or backlink to it, or search for its exact title.
Anyone with access can edit the text and tags, but only the owner can rename the
note, delete it or make it private. A private note is only accessible to its owner
and the users they add.

## Design

Each note is a [Yjs](https://github.com/yjs/yjs) document, so several people can edit
a note at once, and edits made offline merge when they reconnect. The server stores
the notes in SQLite.

Users can optionally enable end-to-end encryption. The browser then encrypts each new
private note before uploading it, with a key that the server can't read, so only the
user's devices can open the note. A new device gets the key from the user's passkey,
from a device that already has it, or from a recovery code.

Notes are written in CommonMark with the GFM extensions and `[[wikilinks]]`, but
without raw HTML ([docs/markdown.md](docs/markdown.md)).

Users can enable Claude and other MCP clients to connect to `/mcp` via OAuth, to
search and read the user's notes (excluding private ones). Currently this access
is read-only.

Users join by invitation and sign in with passkeys, using
[apert](https://github.com/rudyardrichter/apert).

## Development

Building requires Rust 1.88 or later and Node.js 22.13 or later. Start the server,
which listens on `127.0.0.1:7777`:

```sh
mkdir -p ~/.config/ashtwin
cp -n ashtwin.example.toml ~/.config/ashtwin/ashtwin.toml
cargo run -p ashtwin-server
```

Then start the Vite dev server, which proxies `/api` and `/sync` to it, and open
http://localhost:5173:

```sh
cd web
npm install
npm run dev
```

`scripts/ci` runs the linters and the Rust tests for the areas that differ from
`origin/main`. To run the web tests, use `npm test` in `web/`.

## Configuration

The server reads its config from `~/.config/ashtwin/ashtwin.toml`, or from
`$XDG_CONFIG_HOME/ashtwin/ashtwin.toml` if that variable is set. To use another path,
set `ASHTWIN_CONFIG`. [ashtwin.example.toml](ashtwin.example.toml) documents every
setting. Secrets come from environment variables or systemd credentials, not from the
config file.

### Accounts

The example dev config is for a single user, `local`. (The server doesn't start
if `bind` isn't a loopback or Tailscale address, because anyone who can connect can
read and edit every note.)

For several users, or to use `/mcp` or encryption, you need to set up accounts.
Add an `[auth]` table with the origin where users open the web app, and restart
the server:

```toml
[auth]
public_origin = "http://localhost:5173"
```

Then create a user, which prints an invitation link:

```sh
cargo run -p ashtwin-server -- user add ada --name "Ada"
```

Encryption also requires the `key_store` setting and the `ASHTWIN_NONCE_SECRET` secret.
Before users can connect an MCP client, register it with `ashtwin-server client add-url`.
The example config has the full command.

### Serving the web app

Run `npm run build` in `web/`, and set `web_dist` to the absolute path of
`web/build`. The server itself only supports HTTP and must be used behind a
reverse proxy that handles TLS. Set `public_origin` to the public address, such
as `https://ashtwin.net`.

## Repository layout

- `server/`: the Axum server, with the REST API, WebSocket sync, `/mcp` and the
  config loader
- `core/`: documents, persistence, access control and key storage
- `markdown/`: the Markdown parser, compiled to WebAssembly for the web app
- `web/`: the web app, a static SPA in Svelte 5 and SvelteKit
  ([web/README.md](web/README.md))
- `migrations/`: SQL migrations, which the server applies at startup
- `cli/`: `ashtwin-debug`, which checks a server's health or loads demo notes
