<!-- SPDX-License-Identifier: MIT -->
<!-- Copyright (C) 2026 ssh-rs contributors -->

# ssh-rs

Browser SSH over WebAssembly: <https://github.com/image72/ssh-rs>.

`ssh-rs` is a browser SSH client: a small Rust crate built with
`wasm-bindgen` around [`russh`](https://crates.io/crates/russh) 0.65.4.
JavaScript owns the byte transport; Rust owns the SSH handshake,
authentication, PTY and shell channel. The engine is transport-agnostic: the
recommended adapter is `TailscaleTcpStream` from `@unkernel/tailscale/tcp`
(TCP over DERP), but any duplex byte stream works.

The transport is exposed to `russh` as a `tokio` `AsyncRead + AsyncWrite`
adapter, so partial reads keep byte order and the handshake can start before
all bytes have arrived. Each `SshClient` is an independent connection.

<details>
<summary><strong>SSH support summary</strong> (russh 0.65.4)</summary>

| Area | Current support |
| --- | --- |
| SSH engine | `russh 0.65.4` (locked in `Cargo.lock`), compiled to `wasm32-unknown-unknown` |
| Transport | SSH-2 over any caller-supplied duplex byte stream; optional Tailscale TCP adapter |
| Authentication | password; keyboard-interactive password prompts; public key (OpenSSH/PEM, optional passphrase) |
| Session | one interactive PTY + shell per client, `xterm-256color`, window resize, streaming stdin/stdout |
| Host keys | SHA-256 fingerprint callback with synchronous accept/reject |
| Crypto | `russh` default algorithms with the `ring`, `rsa` and `flate2` features |
| Not supported | SFTP/SCP, port forwarding, agent forwarding, X11, multiple shell channels, custom keepalive/algorithm settings |

</details>

## Transport contract

`connectSshRust({ tcp })` accepts any object with:

```ts
interface SshByteStream {
  onTcpData: ((data: Uint8Array) => void) | null;
  write(data: Uint8Array): unknown;
  close(): unknown;
}
```

`TailscaleTcpStream` from `@unkernel/tailscale/tcp` is the recommended
implementation. The SSH package does not import the Tailscale client.

## Install

```sh
npm install github:image72/ssh-rs
```

```js
import { connectSshRust } from "ssh-rs";
```

## Wasm loading

Normal use never calls `initSync`. Both package entry points load and
initialize the wasm engine automatically, once per page or process:

```js
import { createSshClient, connectSshRust } from "ssh-rs";

const client = await createSshClient();          // wasm is loaded here
const session = await connectSshRust({ tcp, username, password });
```

When `wasmUrl` is omitted, the path is resolved relative to `import.meta.url`:

1. `./ssh_bg.wasm` next to the bundled JavaScript (esbuild, Vite, etc.).
2. `../dist/ssh_bg.wasm` in the package when the source runs unbundled or in
   Node.js.

In Node.js a `file:` URL is read with `fs/promises`; in browsers the same URL
is fetched with `cache: "no-store"`. A bundler must still copy or emit
`ssh_bg.wasm`; these default paths only work if the file is present.

Pass `wasmUrl` only when the wasm lives somewhere else, such as a CDN, a
renamed asset, or a custom asset directory:

```js
await createSshClient({ wasmUrl: "/assets/ssh_bg.wasm" });
await createSshClient({ wasmUrl: "https://cdn.example.com/ssh/ssh_bg.wasm" });

// Node.js: a file: URL is supported.
await createSshClient({ wasmUrl: new URL("./ssh_bg.wasm", import.meta.url) });
```

| Entry point | Wasm initialization |
| --- | --- |
| `connectSshRust()` | automatic |
| `createSshClient()` | automatic |
| importing generated `dist/ssh.js` directly | manual `initSync` |

## Build

From the package root:

```sh
npm run build
```

In the unkernel workspace, `npm run demo:ssh` (or `npm run build -w ssh-rs`)
does the same and copies the result into the demo.

The script (`build.sh`) needs:

- Rust and Cargo,
- `wasm-bindgen` CLI **0.2.x** (the same minor version as the
  `wasm-bindgen` crate; `cargo install wasm-bindgen-cli --version 0.2.126`),
- Zig 0.17+ for the C toolchain (`ring` has no wasm32 C library otherwise),
- optionally `brotli` and `gzip`; `demo/serve.mjs` serves the compressed copy
  when the browser accepts it.

It writes `dist/`:

| File | Purpose |
| --- | --- |
| `ssh.js` | raw `wasm-bindgen` glue (advanced; package entry initializes it) |
| `ssh_bg.wasm` | the SSH engine |
| `ssh_bg.wasm.br` / `.gz` | pre-compressed payloads |

In the unkernel workspace, `npm run demo:build` copies these into `demo/dist/`
and bundles the page. The wasm is fetched with `cache: "no-store"`; always
rebuild the `.br`/`.gz` files when the wasm changes, otherwise `serve.mjs`
sends the stale compressed copy first.

## Node.js login test

The test script relies on the automatic `file:` wasm loading described
above, so no HTTP server is needed for the engine. It provides a `node:net`
byte stream:

```sh
SSH_USER=$USER SSH_PRIVATE_KEY_PATH=$HOME/.ssh/id_ed25519 npm run test:login
```

Password authentication works the same way:

```sh
SSH_USER=image72 SSH_PASSWORD='...' npm run test:login
```

Optional variables: `SSH_HOST` (default `127.0.0.1`), `SSH_PORT` (default
`22`), `SSH_HOST_KEY` (expected SHA-256 fingerprint), `SSH_COMMAND`
(default `uname -srm`) and `SSH_TIMEOUT_MS` (default `15000`). The script
prints the server host-key fingerprint and exits non-zero unless the remote
shell prints a success marker.

## Release

```sh
npm run check   # validate dist and the compressed wasm copies
npm run pack    # rebuild, validate, and create ssh-rs-<version>.tgz
npm run release # the same, then create/update the GitHub release
```

`npm publish` runs the same build and validation through `prepublishOnly`.
Installing from GitHub uses the committed `dist/` files, so it does not need
Rust, Zig or `wasm-bindgen`.

The GitHub release contains the npm tarball, `wasm-bindgen` glue, the raw wasm,
its Brotli/Gzip copies and `SHA256SUMS`.

## Two APIs

### High level: `connectSshRust()`

The package entry (`src/index.mjs`) loads the wasm once, wires the transport
into the Rust client, and returns a small session object.

```js
import { TailscaleClient } from "@unkernel/tailscale";
import { TailscaleTcpStream } from "@unkernel/tailscale/tcp";
import { connectSshRust } from "ssh-rs";

// `client` is a started TailscaleClient with a 100.x address; see the
// package README for login and lifecycle.
const client = new TailscaleClient({ hostname: "demo", authKey: "tskey-…" });
client.start();
await client.ready();

const stream = new TailscaleTcpStream(client, "100.81.0.11", 22);
await stream.open();

const session = await connectSshRust({
  tcp: stream,
  username: "image72",
  password: "…",              // or privateKey: "-----BEGIN OPENSSH PRIVATE KEY-----…"
  cols: 80,
  rows: 24,
  onHostKey(fingerprint) {
    // Synchronous: return true only for a key the user trusts.
    return localStorage.getItem("host-key") === fingerprint;
  },
  onData(bytes) {
    term.write(bytes);        // Uint8Array from the PTY
  },
  onError(message) {
    console.error("ssh:", message);
  },
  onDone() {
    console.log("ssh: session ended");
  },
});

term.onData = (text) => session.write(text);
term.onResize = (cols, rows) => session.resize(rows, cols);

// Later:
session.close();
```

Options:

| Option | Type | Notes |
| --- | --- | --- |
| `tcp` | `TailscaleTcpStream` | must already be open |
| `wasmUrl` | `string \| URL` | optional explicit wasm location; auto-resolved by default |
| `username` | `string` | remote user |
| `password` | `string` | password or keyboard-interactive password |
| `privateKey` | `string` | OpenSSH/PEM private key; optional |
| `privateKeyPassphrase` | `string` | optional key passphrase |
| `cols`, `rows` | `number` | initial PTY size (defaults 80×24) |
| `onHostKey` | `(fp: string) => boolean` | **synchronous**; returning false rejects the key |
| `onData` | `(bytes: Uint8Array) => void` | PTY output |
| `onError` | `(message: string) => void` | channel/transport errors |
| `onConnected` | `() => void` | called after authentication + shell are ready |
| `onDone` | `() => void` | called when the channel closes |

See [Wasm loading](#wasm-loading) for the default resolution order and for
when `wasmUrl` is needed.

The returned session has:

- `write(text | bytes): boolean` — queue stdin; `false` means the 64-entry
  queue is full (the keystroke was dropped).
- `resize(rows, cols): void` — send `window-change`; this is `rows, cols`,
  not `cols, rows`.
- `close(): void` — close the SSH channel and the TCP stream.
- `stream` — the `TailscaleTcpStream`, so callers can remove it from their
  connection table.

### Low level: `SshClient`

Use `createSshClient()` when you need the transport and connection phases
separately. It loads and initializes the wasm once, then returns the
wasm-bindgen client:

```js
import { createSshClient } from "ssh-rs";

const client = await createSshClient();

// 1. Bind the byte transport. JS must push inbound bytes into this object.
const transport = client.create_transport({
  write: (bytes) => tcp.write(bytes),   // Rust -> peer
  close: () => tcp.close(),             // Rust closed the transport
});
tcp.onTcpData = (bytes) => transport.push(bytes); // peer -> Rust

// 2. Connect and open a PTY + shell.
const session = await client.connect({
  username, password, privateKey, privateKeyPassphrase,
  cols, rows,
  onHostKey, onData, onError, onDone,
});

session.read("ls\n");       // returns false when the stdin queue is full
session.resize(rows, cols); // rows first
session.close();
transport.closeTransport();
```

`transport.push(bytes)` returns `false` if the transport is closed or the
4 MiB inbound buffer would overflow. `connect()` throws if
`create_transport()` has not been called, if both credentials are empty, or
if the host key callback rejects the server key.

Only code that imports the generated `dist/ssh.js` file directly needs to
call `initSync` itself. `connectSshRust()` and `createSshClient()` handle wasm
initialization for you; see [Wasm loading](#wasm-loading).

## Host key verification

`onHostKey` receives OpenSSH's `SHA256:<base64> <type>` fingerprint (for
example `SHA256:OZAF… ed25519`). It is called **synchronously during the
handshake**, so it cannot await a dialog. The demo pattern is:

1. return `true` if the fingerprint matches the pinned value;
2. otherwise remember `{ storageKey, fingerprint }` and return `false`;
3. `connectSshRust()` rejects with `Error("host key rejected")`;
4. after the user trusts the fingerprint, store it and retry with a **new**
   TCP stream and a new `SshClient` (the rejected connection is unusable).

Never accept an unknown key silently, and do not treat the fingerprint as a
secret; it is public identity data, not a password.

## Authentication

The engine tries, in order:

1. password authentication (`password`);
2. keyboard-interactive, answering prompts whose text contains
   `password` with the same password;
3. public-key authentication (`privateKey`, optional passphrase).

The demo's password field is cleared after a successful connection; do not
persist passwords.

## Limitations

- One shell channel per `SshClient`; create a new client to reconnect.
- No SFTP/SCP, port forwarding, agent forwarding or X11.
- The PTY type is fixed to `xterm-256color`.
- Keepalive/compression settings are `russh` defaults; the demo does not
  expose them.
- The host-key callback is synchronous by design (it runs inside russh's
  handshake).
- Inbound bytes are buffered up to 4 MiB; stdin is a 64-chunk queue.

## Layout

| Path | Role |
| --- | --- |
| `src/index.mjs` | high-level JS bridge (`connectSshRust`) |
| `src/index.d.ts` | public TypeScript types |
| `rust/src/lib.rs` | `SshClient`, transport adapter, russh handler, auth and channel loop |
| `build.sh` | cargo + wasm-bindgen + compression |
| `rust/Cargo.toml` | `russh` 0.65.4 (ring, rsa, flate2), tokio, wasm-bindgen |
| `@unkernel/tailscale/tcp` | `TailscaleTcpStream`, the TCP-over-Tailscale byte stream |
