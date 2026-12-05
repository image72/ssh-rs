// SPDX-License-Identifier: MIT
// Copyright (C) 2026 ssh-rs contributors
//
// Bridge between TailscaleTcpStream and the Rust SSH client (russh). Two-phase
// API: createTransport() before connect() so inbound data can be pushed into
// the ordered buffer while the handshake is running.
//
// See https://github.com/image72/ssh-rs for the protocol, host-key flow and
// limitations.

import { initSync, SshClient } from "../dist/ssh.js";

/**
 * The byte-stream contract `ssh-rs` needs. `TailscaleTcpStream` from
 * `@unkernel/tailscale/tcp` implements it, but any TCP-like stream can.
 *
 * @typedef {object} SshByteStream
 * @property {((data: Uint8Array) => void) | null} onTcpData inbound bytes.
 * @property {(data: Uint8Array) => unknown} write send bytes to the peer.
 * @property {() => unknown} close close the underlying transport.
 */

/**
 * Options for {@link connectSshRust}.
 *
 * @typedef {object} SshConnectOptions
 * @property {SshByteStream} tcp open TCP stream carrying SSH bytes.
 * @property {string} username remote account name.
 * @property {string} [password] password or keyboard-interactive password.
 * @property {string} [privateKey] OpenSSH/PEM private key.
 * @property {string} [privateKeyPassphrase] passphrase for `privateKey`.
 * @property {number} [cols] initial PTY columns (default 80).
 * @property {number} [rows] initial PTY rows (default 24).
 * @property {(fingerprint: string) => boolean} onHostKey synchronous host-key
 * decision; return `false` to reject the server key.
 * @property {(bytes: Uint8Array) => void} onData PTY output.
 * @property {(message: string) => void} [onError] channel/transport errors.
 * @property {() => void} [onConnected] authentication and shell are ready.
 * @property {() => void} [onDone] the SSH channel closed.
 */

/**
 * A connected SSH shell.
 *
 * @typedef {object} SshSession
 * @property {SshByteStream} stream the TCP stream, for connection-table cleanup.
 * @property {(data: string | Uint8Array) => boolean} write queue stdin; `false`
 * means the 64-entry queue is full and the input was dropped.
 * @property {(rows: number, cols: number) => void} resize send a PTY
 * `window-change`; note the `rows, cols` order.
 * @property {() => void} close close the SSH channel and the TCP stream.
 */

/** @type {Map<string, Promise<void>>} */
const wasmReady = new Map();

/**
 * Instantiate the wasm engine once per page.
 *
 * The wasm is fetched with `cache: "no-store"`: a stale wasm and a fresh
 * `.br` copy are a common source of confusing `wasm-bindgen` errors.
 *
 * With no URL, it tries the wasm next to the bundled page first, then the
 * package's own `dist/` directory. `file:` URLs are read directly in Node.js;
 * browser URLs use `fetch`.
 *
 * @param {string | URL} [url] explicit wasm location.
 * @returns {Promise<void>}
 */
function loadWasm(url) {
	const key = url ? String(url) : "<default>";
	let ready = wasmReady.get(key);
	if (!ready) {
		ready = (async () => {
			const candidates = url
				? [url]
				: [new URL("./ssh_bg.wasm", import.meta.url), new URL("../dist/ssh_bg.wasm", import.meta.url)];
			let module;
			let lastError;
			for (const candidate of candidates) {
				try {
					let bytes;
					if (candidate instanceof URL && candidate.protocol === "file:") {
						const readFile = globalThis.process?.getBuiltinModule?.("node:fs/promises")?.readFile;
						if (!readFile) throw new Error("file: wasmUrl requires Node.js 24 or newer");
						bytes = await readFile(candidate);
					} else {
						const response = await fetch(candidate, { cache: "no-store" });
						if (!response.ok) throw new Error(`HTTP ${response.status} for ${candidate}`);
						bytes = await response.arrayBuffer();
					}
					module = new WebAssembly.Module(bytes);
					break;
				} catch (error) {
					lastError = error;
				}
			}
			if (!module) {
				throw new Error(`ssh-rs: could not load ssh_bg.wasm: ${lastError?.message ?? "unknown error"}`);
			}
			initSync({ module });
		})();
		wasmReady.set(key, ready);
	}
	return ready;
}

/**
 * Initialize the wasm engine once and return the low-level `SshClient`.
 *
 * Prefer this over importing `dist/ssh.js` and calling `initSync` yourself.
 *
 * @param {{ wasmUrl?: string | URL }} [options]
 * @returns {Promise<SshClient>}
 */
export async function createSshClient({ wasmUrl } = {}) {
	await loadWasm(wasmUrl);
	return new SshClient();
}

/**
 * Connect a Rust/russh shell over an already-open Tailscale TCP stream.
 *
 * This installs a temporary `tcp.onTcpData` handler so inbound bytes reach
 * the wasm transport while the handshake is still running; the handler stays
 * installed for the lifetime of the session.
 *
 * A rejected host key is normalized from russh's `Unknown server key` to
 * `Error("host key rejected")` so the caller can show a trust dialog, open a
 * new TCP stream and retry. A rejected connection cannot be reused.
 *
 * @param {SshConnectOptions} options
 * @returns {Promise<SshSession>}
 * @throws {Error} `host key rejected`, authentication or transport failure.
 */
export async function connectSshRust({ tcp, wasmUrl, username, password, privateKey, cols, rows, onHostKey, onData, onError, onConnected, onDone }) {
	await loadWasm(wasmUrl);
	const client = new SshClient();
	const transport = client.create_transport({
		write: (data) => tcp.write(data),
		close: () => tcp.close(),
	});

	// Feed the Rust transport while the handshake is still running.
	const savedOnTcpData = tcp.onTcpData;
	tcp.onTcpData = (bytes) => {
		const view = bytes instanceof Uint8Array ? bytes : new Uint8Array(bytes);
		transport.push(view);
	};

	let session;
	try {
		session = await client.connect({
			username,
			password,
			privateKey: privateKey ?? "",
			cols,
			rows,
			onHostKey: (fingerprint) => onHostKey(fingerprint),
			onData: (bytes) => onData(new Uint8Array(bytes)),
			onError: (message) => onError?.(message),
			onDone: () => onDone?.(),
		});
	} catch (error) {
		tcp.onTcpData = savedOnTcpData;
		// russh surfaces a rejected host key as Error("Unknown server key");
		// normalize so the demo's confirm-and-retry flow can match it.
		if (/Unknown server key/.test(error?.message ?? String(error))) {
			throw new Error("host key rejected");
		}
		throw error;
	}

	onConnected?.();

	return {
		stream: tcp,
		write(data) {
			const text = typeof data === "string" ? data : new TextDecoder().decode(data);
			return session.read(text);
		},
		resize(r, c) {
			session.resize(r, c);
		},
		close() {
			transport.closeTransport?.();
			session.close();
			tcp.close();
		},
	};
}
