<!-- SPDX-License-Identifier: MIT -->
<!-- Copyright (C) 2026 ssh-rs contributors -->

# ssh-rs

Browser and Node.js SSH over WebAssembly: <https://github.com/image72/ssh-rs>.

`ssh-rs` is a browser and Node.js SSH client: a small Rust crate built with
`wasm-bindgen` around [`russh`](https://crates.io/crates/russh) 0.65.4.
JavaScript owns the byte transport; Rust owns the SSH handshake,
authentication, PTY and shell channel. The engine is transport-agnostic: the
recommended adapter is `TailscaleTcpStream` from `@image72/tailscale/tcp`
(TCP over DERP), but any duplex byte stream works.

The transport is exposed to `russh` as a `tokio` `AsyncRead + AsyncWrite`
adapter, so partial reads keep byte order and the handshake can start before
all bytes have arrived. Each `SshClient` is an independent connection.

## Runtime support

`ssh-rs` runs in modern browsers and Node.js 24+; the minimum supported
Node.js version is **24**.

| Runtime | Wasm loading | Requirements |
| --- | --- | --- |
| Modern browser | `fetch()` of `ssh_bg.wasm` next to the bundled page | WebAssembly, `fetch`, `TextDecoder`; the bundler must emit or copy `ssh_bg.wasm` |
| Node.js 24+ | `fs/promises` reads the `file:` URL | ESM; no HTTP server or native addon is needed for the engine |

The browser demo (`demo/`, DOM + WTerm) is a browser-only page; the `ssh-rs`
package itself has no DOM dependency and works in both runtimes through the
same `connectSshRust()` / `createSshClient()` API. The demos live in `demo/`:
a headless Node SSH client (`demo/test-node.mjs`) and the browser Tailscale +
SSH page (`demo/index.html` + `demo/main.js`). See `demo/README.md`.

<details>
<summary><strong>SSH support summary</strong> (russh 0.65.4)</summary>

| Area | Current support |
| --- | --- |
| SSH engine | `russh 0.65.4` (locked in `Cargo.lock`), compiled to `wasm32-unknown-unknown` |
| Transport | SSH-2 over any caller-supplied duplex byte stream; optional Tailscale TCP adapter |
| Authentication | password; keyboard-interactive password prompts; public key (OpenSSH/PEM, optional passphrase) |
| Session | one interactive PTY + shell per client, `xterm-256color`, window resize, streaming stdin/stdout; or one exec channel (`command`) with separate stdout/stderr and an exit status |
| Host keys | SHA-256 fingerprint callback with synchronous **or** Promise-based accept/reject |
| Crypto | `russh` default algorithms with the `ring`, `rsa` and `flate2` features |
| Not supported | SFTP/SCP, port forwarding, agent forwarding, X11, multiple concurrent channels per client, custom keepalive/algorithm settings |

</details>

## Transport contract

`connectSshRust({ tcp })` accepts any object with:

```ts
interface SshByteStream {
  onTcpData: ((data: Uint8Array) => void) | null; // required; may be null
  onEnd?: (() => void) | null;                    // optional; defaults to absent
  onClose?: ((event?: { error?: Error }) => void) | null; // optional; defaults to absent
  write(data: Uint8Array): boolean | Promise<void>; // required
  close?(): void | Promise<void>;                 // optional; defaults to absent
}
```

`TailscaleTcpStream` from `@image72/tailscale/tcp` is the recommended
implementation. The SSH package does not import the Tailscale client.
`connectSshRust()` replaces `onTcpData`, `onEnd` and `onClose` while the
session is active, restores the previous handlers on every exit path, and uses
EOF/close to wake Rust. A stream that never reports EOF still fails through
`connectTimeoutMs`.

## Install

```sh
npm install github:image72/ssh-rs
```

```js
import { connectSshRust } from "ssh-rs";
```

### From GitHub Packages

The package is also published to GitHub Packages as `@image72/ssh-rs` (GitHub
Packages only accepts scoped names). It is published by the
`.github/workflows/publish.yml` workflow on `v*` tags. Add a `.npmrc` with the
`@image72` scope and a token that has `read:packages`:

```sh
@image72:registry=https://npm.pkg.github.com
//npm.pkg.github.com/:_authToken=${GITHUB_TOKEN}
```

```sh
npm install @image72/ssh-rs
```

To keep the import name `ssh-rs`, alias it in your `package.json`:

```json
{
  "dependencies": {
    "ssh-rs": "npm:@image72/ssh-rs@0.4.0"
  }
}
```

### Direct browser use (no bundler)

`dist/ssh-rs.min.js` is a self-contained minified ESM bundle of the entry
point and the wasm-bindgen glue. Serve it next to `ssh_bg.wasm` and import it
straight from the page:

```html
<script type="module">
	import { connectSshRust } from "./dist/ssh-rs.min.js";
	// ssh_bg.wasm is fetched automatically relative to ssh-rs.min.js.
</script>
```

## Wasm loading

Normal use never calls `initSync`. Both package entry points load and
initialize the wasm engine automatically, once per page or process:

```js
import { createSshClient, connectSshRust } from "ssh-rs";

const client = await createSshClient(); // options default to `{}`; wasmUrl defaults to `undefined`
const session = await connectSshRust({ tcp, username, password });
// Required: tcp, username, onHostKey, onData.
// All other options are optional; defaults are listed below.
```

When `wasmUrl` is omitted, the path is resolved relative to `import.meta.url`:

1. `./ssh_bg.wasm` next to the bundled JavaScript (esbuild, Vite, etc.).
2. `../dist/ssh_bg.wasm` in the package when the source runs unbundled or in
   Node.js.

In Node.js a `file:` URL is read with `fs/promises`; in browsers the same URL
is fetched with `cache: "no-store"`. A bundler must still copy or emit
`ssh_bg.wasm`; these default paths only work if the file is present.

The first successful load owns the module. Reusing the default is always
allowed; passing a different explicit `wasmUrl` afterwards throws instead of
calling `initSync()` twice with conflicting module-level state. A failed load
is not cached, so it can be retried.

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

The demos live in `demo/`. `npm run demo:build` bundles the browser page and
copies this `dist/` into `demo/dist/`; `npm run demo` then serves it with
`npx serve`. See `demo/README.md`.

The script (`build.sh`) needs:

- Rust and Cargo,
- `wasm-bindgen` CLI **0.2.x** (the same minor version as the
  `wasm-bindgen` crate; `cargo install wasm-bindgen-cli --version 0.2.126`),
- Zig 0.17+ for the C toolchain (`ring` has no wasm32 C library otherwise),
- `brotli` and `gzip` for the compressed artifacts; `npm run check` and
  releases validate both. Without them the build still produces the raw wasm
  and the demo's static server falls back to it.
- `wasm-opt` (Binaryen) is optional; when present the build runs
  `wasm-opt -Oz` on the engine, shrinking it by roughly 40%. Without it the
  build keeps the larger, unoptimized wasm.

Cargo is invoked with `--locked`, so `rust/Cargo.lock` is the dependency
record for the wasm engine.

It writes `dist/`:

| File | Purpose |
| --- | --- |
| `ssh.js` | raw `wasm-bindgen` glue (advanced; package entry initializes it) |
| `ssh-rs.min.js` | minified single-file ESM bundle of the entry + glue, for direct browser use |
| `ssh_bg.wasm` | the SSH engine |
| `ssh_bg.wasm.br` / `.gz` | pre-compressed payloads |

`npm run demo:build` copies the wasm into `demo/dist/` and bundles the page.
The wasm is fetched with `cache: "no-store"`; always rebuild the `.br`/`.gz`
files when the wasm changes, otherwise the static server sends the stale
compressed copy first.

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
(default `uname -srm`), `SSH_TCP_TIMEOUT_MS` (default `5000`) and
`SSH_TIMEOUT_MS` (default `15000`). The script
prints the server host-key fingerprint and exits non-zero unless the remote
shell prints a success marker. It also verifies that `close()` is idempotent,
`onDone` runs once, and the bridge restores the stream's original callbacks.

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
import { TailscaleClient } from "@image72/tailscale";
import { TailscaleTcpStream } from "@image72/tailscale/tcp";
import { connectSshRust } from "ssh-rs";
// `term` is a terminal emulator you create; the example uses WTerm
// (https://wterm.dev): `npm install @wterm/dom`. Any terminal with
// `write(Uint8Array)`, `onData` and `onResize` works.
import { WTerm } from "@wterm/dom";
import "@wterm/dom/css";

// Mount and start the terminal; the page needs
// <div id="terminal"></div> and the WTerm CSS above.
const term = new WTerm(document.getElementById("terminal"));
await term.init();

// `client` is a started TailscaleClient with a 100.x address; see the
// package README for login and lifecycle.
const client = new TailscaleClient({ hostname: "demo", authKey: "tskey-…" });
client.start();
await client.ready();

const stream = new TailscaleTcpStream(client, "100.81.0.11", 22);
await stream.open();

const session = await connectSshRust({
  tcp: stream,                // required
  username: "image72",        // required
  password: "…",              // optional; defaults to ""
  // privateKey: "-----BEGIN OPENSSH PRIVATE KEY-----…", // optional; defaults to ""
  // privateKeyPassphrase: "…", // optional; defaults to ""
  // wasmUrl: undefined,       // optional; defaults to the resolution order below
  // cols: 80,                 // optional; defaults to 80
  // rows: 24,                 // optional; defaults to 24
  // connectTimeoutMs: 20000,  // optional; defaults to 20000 ms
  // closeTimeoutMs: 3000,     // optional; defaults to 3000 ms
  onHostKey(fingerprint, algorithm) {
    // Required and synchronous: return true only for a key the user trusts.
    // Browser global: store the fingerprint you trust under "host-key".
    return localStorage.getItem("host-key") === fingerprint;
  },
  onData(bytes) {
    term.write(bytes);        // required; Uint8Array from the PTY
  },
  onError(message) {
    console.error("ssh:", message); // optional; defaults to no-op
  },
  onDone() {
    console.log("ssh: session ended"); // optional; defaults to no-op
  },
  // onConnected() {},         // optional; defaults to no-op
});

term.onData = (text) => session.write(text);
term.onResize = (cols, rows) => session.resize(rows, cols);

// Later:
session.close();
```

Options:

| Option | Required / default | Notes |
| --- | --- | --- |
| `tcp` | **required** | already-open byte stream; no default |
| `wasmUrl` | optional; `undefined` | auto-resolves `./ssh_bg.wasm`, then `../dist/ssh_bg.wasm` |
| `username` | **required** | remote account; no default |
| `password` | optional; `""` | password or keyboard-interactive password |
| `privateKey` | optional; `""` | OpenSSH/PEM private key |
| `privateKeyPassphrase` | optional; `""` | passphrase for `privateKey` |
| `command` | optional; `""` | non-empty opens an exec channel (no PTY) instead of a shell |
| `cols` | optional; `80` | non-positive or omitted values use `80` |
| `rows` | optional; `24` | non-positive or omitted values use `24` |
| `connectTimeoutMs` | optional; `20000` ms | TCP/SSH handshake, authentication and PTY/shell setup |
| `closeTimeoutMs` | optional; `3000` ms | bounded wait for channel teardown |
| `onHostKey` | **required** | `(fp, algorithm) => boolean \| Promise<boolean>`; a Promise is awaited inside the handshake |
| `onData` | **required** | `(bytes: Uint8Array) => void`, PTY output or exec stdout |
| `onStderr` | optional; no-op | exec stderr; without `command` the streams stay merged on `onData` |
| `onError` | optional; no-op | first channel/transport error |
| `onConnected` | optional; no-op | called after authentication + shell setup |
| `onDone` | optional; no-op | `(exit?: { code, signal }) => void`, at most once on channel close |

One of `password` or `privateKey` must be non-empty after defaults are
applied; otherwise `connectSshRust()` rejects before opening a session.

See [Wasm loading](#wasm-loading) for the default resolution order and for
when `wasmUrl` is needed.

The returned session has:

- `write(text | bytes): boolean` — queue stdin; strings are UTF-8 encoded once,
  bytes are passed through unchanged. `false` means the input was rejected.
- `endStdin(): void` — send SSH channel EOF to half-close stdin without closing
  the channel, so a command that reads stdin until EOF (like `cat`) can finish
  and report its exit status. Idempotent.
- `resize(rows, cols): void` — send `window-change`; this is `rows, cols`,
  not `cols, rows`.
- `close(): Promise<void>` — idempotently send SSH EOF and Close, wait for the
  channel to finish and the outbound queue to drain, then close the TCP stream.
  Rejects after `closeTimeoutMs`.
- `stream` — the `TailscaleTcpStream`, so callers can remove it from their
  connection table.

`onDone` is called at most once, with `{ code, signal }`: `code` is the
exit status the server reported (or `null`), `signal` the exit signal name
(or `null`). A PTY shell usually reports neither, so both are `null` there.
Calling `close()` twice is safe, and the bridge restores the stream's
original callbacks after teardown.

### `execSshCommand()`

For a one-shot command (collect stdout, stderr and the exit status without a
PTY), `execSshCommand()` wraps `connectSshRust({ command })`:

```js
import { execSshCommand } from "ssh-rs";

const result = await execSshCommand({
  tcp: stream,
  username: "image72",
  privateKey,
  command: "systemctl status nginx",
  stdin: "optional stdin bytes",
  // timeoutMs: 30000,    // optional; bounds the command run time
  // signal: ctrl.signal, // optional; AbortSignal cancels the command
  onHostKey: async (fingerprint) => confirm(`Trust ${fingerprint}?`),
});

if (result.signal !== null) {
  throw new Error(`ssh terminated by signal ${result.signal}`);
}
if (result.code !== 0) {
  throw new Error(`ssh exited ${result.code}: ${result.stderrText}`);
}
console.log(result.stdoutText);
```

It resolves to `{ stdout, stderr, stdoutText, stderrText, code, signal }`.
After `stdin` is written the bridge half-closes stdin (SSH channel EOF), so
commands that read until EOF such as `cat` or `wc` complete instead of
hanging. `code` is the server-reported exit status or `null` (for example a
signal kill, where `signal` carries the name), so check `signal` first.

`onData`/`onStderr` may be supplied to stream output live. Output is also
collected internally unless `collectOutput: false`; bound the collection with
`maxOutputBytes` (rejects when exceeded). A rejected host key (sync or async)
throws `Error("host key rejected")`.

### `execSshStream()`

For reading output *live* as a web stream with real backpressure — for
example piping a long log into a terminal or a `WritableStream` without
buffering it all in memory — use `execSshStream()`. It returns immediately
with `stdout`/`stderr` `ReadableStream`s and a `done` Promise for the exit
status:

```js
import { execSshStream } from "ssh-rs";

const { stdout, stderr, done } = execSshStream({
  tcp: stream,
  username: "image72",
  privateKey,
  command: "journalctl -u nginx --no-pager",
  onHostKey: async (fingerprint) => confirm(`Trust ${fingerprint}?`),
  // highWaterMarkBytes: 1 << 20, // optional; per-stream queue bound
});

// Read stdout incrementally with backpressure: when the consumer is slow,
// the SSH channel pauses and flow control pushes back on the server, so
// memory stays bounded instead of growing with the full output.
for await (const chunk of stdout) {
  term.write(chunk);
}
// stderr is a separate stream; read it the same way (or cancel it to ignore).

const { code, signal } = await done;
if (signal !== null) throw new Error(`ssh terminated by signal ${signal}`);
if (code !== 0) throw new Error(`ssh exited ${code}`);
```

`stdin` is fed then half-closed (SSH channel EOF), so `cat`-style commands
complete. Cancelling either stream aborts the command and closes the channel.
A rejected host key rejects the `done` Promise; an empty `command` throws
synchronously.

Choose between the two exec helpers by how you consume output:

| Helper | Output model | Use when |
| --- | --- | --- |
| `execSshCommand()` | collect → resolve once | you want the full result; small to medium output |
| `execSshStream()` | `ReadableStream` with backpressure | you stream output live; large or unbounded output |

### Debug tracing

A build with `SSH_RS_DEBUG=1 npm run build` compiles in verbose client-side
tracing (channel messages, exit status, exec requests) to the browser/Node
console, roughly like `ssh -v`. The default build carries no logging code.

### Low level: `SshClient`

Use `createSshClient()` when you need the transport and connection phases
separately. It loads and initializes the wasm once, then returns the
wasm-bindgen client:

```js
import { createSshClient } from "ssh-rs";

const client = await createSshClient();

// 1. Bind the byte transport. JS must push inbound bytes into this object.
const transport = client.create_transport({
  // Must synchronously accept or enqueue the whole buffer and return false
  // when it cannot. Promises are not awaited by russh's AsyncWrite path.
  write: (bytes) => outbound.enqueue(bytes),
  close: () => tcp.close(),             // Rust closed the transport
});
tcp.onTcpData = (bytes) => transport.push(bytes); // peer -> Rust

// 2. Connect and open a PTY + shell.
const session = await client.connect({
  username,                // required
  password,                // optional; defaults to ""
  privateKey,              // optional; defaults to ""
  privateKeyPassphrase,    // optional; defaults to ""
  cols,                    // optional; defaults to 80
  rows,                    // optional; defaults to 24
  onHostKey,               // required, synchronous
  onData,                  // required
  onError,                 // optional
  onDone,                  // optional
});

session.read(new TextEncoder().encode("ls\n"));
session.resize(rows, cols); // rows first
session.close();            // sends EOF then Close on the writer task
// The `onDone` callback runs at most once. Close the byte transport after it
// fires, or after your own teardown timeout.
transport.closeTransport();
```

`transport.push(bytes)` returns `false` if the transport is closed or the
4 MiB inbound buffer would overflow. Overflow is fatal: the transport is
closed so the SSH session cannot continue with missing bytes. `connect()` throws if
`create_transport()` has not been called, if both credentials are empty, or
if the host key callback rejects the server key.

Low-level defaults are the same as the high-level adapter: `password`,
`privateKey` and `privateKeyPassphrase` default to `""`; `cols` to `80`;
`rows` to `24`; `onError`, `onData`, `onDone` and the transport `close`
callback to absent. `username` is required. `onHostKey` is optional here,
but absent rejects every server key. `onData` is optional too: omitting it
discards PTY output. The high-level `connectSshRust()` API still requires
`onHostKey` and `onData` explicitly.

For low-level transports, `write()` must synchronously enqueue and return
`boolean`; a returned Promise is not awaited by russh. The high-level bridge
is the only adapter that supports an async `write()`.

Only code that imports the generated `dist/ssh.js` file directly needs to
call `initSync` itself. `connectSshRust()` and `createSshClient()` handle wasm
initialization for you; see [Wasm loading](#wasm-loading).

## Host key verification

`onHostKey` receives OpenSSH's `SHA256:<base64> <short type>` display
fingerprint (for example `SHA256:OZAF… ed25519`) and a second
`algorithm` argument with the full server key algorithm name (including its
`ssh-` prefix when present). The fingerprint is the stable display/pinning
value; use `algorithm` when you need the protocol name. The callback runs
during the handshake and may either return a boolean synchronously or return
a `Promise<boolean>` (for a trust dialog), which the handshake awaits. The
demo pattern is:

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
2. keyboard-interactive, only when the server no longer offers password and
   answers prompts whose text contains `password` with the same password;
3. public-key authentication (`privateKey`, optional passphrase).

The demo's password and key-passphrase fields are cleared after a successful
connection; do not persist secrets.

## Limitations

- One channel (shell or exec) per `SshClient`; create a new client to
  reconnect. No concurrent channels on one connection yet.
- No SFTP/SCP, port forwarding, agent forwarding or X11.
- The PTY type is fixed to `xterm-256color`.
- Keepalive/compression settings are `russh` defaults; the demo does not
  expose them.
- An async `onHostKey` Promise that never settles blocks the handshake until
  `connectTimeoutMs` fires; give trust dialogs their own timeout too.
- Handshake and authentication time out after `connectTimeoutMs` (default
  20 s); the transport is closed so a server that keeps the socket open after
  rejecting credentials cannot leave the session pending.
- Inbound bytes are buffered up to 4 MiB; overflow fails and closes the
  session instead of dropping SSH stream bytes.
- Outbound bytes use a bounded 4 MiB JS queue; overflow fails the session.
  stdin is a separate 64-chunk queue.
- One writer task serializes data, resize and close; close sends SSH EOF,
  then Close, and `onDone` is emitted once.

## Layout

| Path | Role |
| --- | --- |
| `src/index.mjs` | high-level JS bridge (`connectSshRust`, `execSshCommand`) |
| `src/index.d.ts` | public TypeScript types |
| `rust/src/lib.rs` | `SshClient`, transport adapter, russh handler, auth and channel loop |
| `build.sh` | cargo + wasm-bindgen + compression |
| `rust/Cargo.toml` | `russh` 0.65.4 (ring, rsa, flate2), tokio, wasm-bindgen |
| `demo/` | browser demo (Tailscale + WTerm) and headless Node demo |
| `@image72/tailscale/tcp` | `TailscaleTcpStream`, the TCP-over-Tailscale byte stream |
