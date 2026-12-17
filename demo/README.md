<!-- SPDX-License-Identifier: MIT -->
<!-- Copyright (C) 2026 ssh-rs contributors -->

# ssh-rs demos

Three demos of [`ssh-rs`](https://github.com/image72/ssh-rs): a headless
Node.js SSH client, an interactive TUI client, and a browser page that runs a
full Tailscale node with a WASM SSH terminal. `ssh-rs` is the parent repository
(`file:..`), so the engine's `dist/` is shared — no separate install step is
needed for the wasm.

See [TEST-REPORT.md](./TEST-REPORT.md) for the memory, concurrency and TUI
test results.

## Node SSH demo (`test-node.mjs`)

Connects to an SSH server over a plain `node:net` TCP socket. No terminal UI:
the remote PTY stdout (`onData`) goes to `process.stdout`, keystrokes come from
`process.stdin` raw mode. This is the smallest complete `connectSshRust()`
example — only the byte-stream adapter differs from the browser demo.

```sh
SSH_HOST=100.81.0.11 SSH_USER=me SSH_PASSWORD=… npm run demo:node
```

| Variable | Default | Purpose |
| --- | --- | --- |
| `SSH_HOST` | `127.0.0.1` | SSH server address |
| `SSH_PORT` | `22` | SSH server port |
| `SSH_USER` | `$USER` | remote account |
| `SSH_PASSWORD` | — (required) | password auth |
| `SSH_HOST_KEY` | — | pinned SHA-256 fingerprint; accepted with or without the `ed25519` suffix |
| `SSH_TRUST_HOST_KEY` | — | `1` accepts any host key (non-interactive) |

Without `SSH_HOST_KEY`, the first connection prompts once
(`Trust host key …? [y/N]`) using readline, then reconnects with the trusted
key. The synchronous host-key callback runs inside the handshake, so the first
attempt rejects, the error is caught, the user is asked asynchronously, and the
connection is retried.

For the tailnet variant, wrap a `TailscaleTcpStream` from
`@image72/tailscale/tcp` instead of the `net.Socket` below — `connectSshRust()`
only needs a byte stream, it does not care where it comes from.

## Interactive TUI demo (`test-node-interactive.mjs`)

A terminal UI (blessed) around the same `connectSshRust()` call: status header,
scrolling PTY transcript, live memory + latency readout, and a local command
bar. Keystrokes go straight to the remote shell; `Ctrl+O` opens the command
bar, `Ctrl+C` quits.

```sh
SSH_USER=$USER SSH_PRIVATE_KEY_PATH=$HOME/.ssh/id_ed25519 npm run demo:interactive
```

Command bar: `ping` (round-trip latency), `mem` (memory snapshot),
`resize`, `clear`, `help`, `quit`. Env: `SSH_HOST`, `SSH_PORT`, `SSH_USER`,
`SSH_PASSWORD` or `SSH_PRIVATE_KEY_PATH`/`SSH_PRIVATE_KEY_PASSPHRASE`,
`SSH_HOST_KEY`, `SSH_TRUST_HOST_KEY=1`, `SSH_TIMEOUT_MS`,
`SSH_MEM_INTERVAL_MS` (stats refresh, default 1000 ms).

The transcript is line-oriented, not a VT emulator: remote ANSI/OSC sequences
are passed through as text, so use the browser demo for full-screen programs.

## Browser demo (`index.html` + `main.js`)

A single-page demo: log in to Tailscale, list the tailnet, ping peers with ICMP
through the tunnel, and open an SSH shell in the browser over a
`TailscaleTcpStream`. The page is rendered by Alpine; the terminal is WTerm
(`@wterm/dom`).

### Install

From this `demo/` directory:

```sh
npm install
```

> **Note:** `@image72/tailscale` is not yet published to npm; it installs from
> the [image72/tailscale](https://github.com/image72/tailscale) repository
> (`github:image72/tailscale`). Once that package is published, the version
> range in `package.json` can switch to npm.

### Build and run

```sh
npm run demo:build   # verify the wasm in ../dist, bundle with esbuild into demo/dist/
npm run demo:serve   # serve demo/dist/ on http://localhost:8788 (npx serve)
npm run demo         # both: build, then serve
```

The build copies `ssh_bg.wasm` (and its pre-compressed `.br`/`.gz` copies) from
the repository's root `dist/`. Rebuild the engine first if it is missing:
`npm run build` in the repository root.

Open <http://localhost:8788/> and:

1. Paste a Tailscale auth key (`tskey-…`), or leave it empty and open the
   printed login URL. The key is remembered in `localStorage`
   (`tailscale-js:auth-key`).
2. Optionally set a `controlURL` for a headscale deployment.
3. Click **ping** on a peer to send an ICMP echo and read the RTT.
4. Click **ssh** to open the terminal dialog. The first connection shows the
   host key's SHA-256 fingerprint; only a confirmed key is remembered
   (`tailscale-js:host-key:<host>:<port>`).

Use `localhost`, not `127.0.0.1` — some local proxies intercept the latter.
To serve on another port: `npx serve -l <port> dist`.

## Layout

| Path | Role |
| --- | --- |
| `test-node.mjs` | headless Node SSH demo over plain TCP |
| `test-node-interactive.mjs` | interactive TUI SSH demo (blessed) |
| `index.html` | browser demo shell (Alpine UI + SSH dialog) |
| `main.js` | browser demo logic (Tailscale + WTerm + ssh-rs) |
| `build.mjs` | verify wasm + esbuild bundle + copy artifacts |
| `TEST-REPORT.md` | memory, concurrency and TUI test report |
| `package.json` | demo deps and scripts |
