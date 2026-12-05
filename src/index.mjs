// SPDX-License-Identifier: MIT
// Copyright (C) 2026 ssh-rs contributors
//
// Bridge between a caller-supplied byte stream and the Rust SSH client
// (russh). The Rust side needs synchronous write acknowledgement, so this
// adapter owns a bounded outbound queue and drains it into the stream.
//
// See https://github.com/image72/ssh-rs for the protocol, host-key flow and
// limitations.

import { initSync, SshClient } from "../dist/ssh.js";

const MAX_WRITE_QUEUE = 4 << 20;
const textEncoder = new TextEncoder();

/**
 * The byte-stream contract `ssh-rs` needs. `TailscaleTcpStream` from
 * `@unkernel/tailscale/tcp` implements it, but any TCP-like stream can.
 *
 * @typedef {object} SshByteStream
 * @property {((data: Uint8Array) => void) | null} onTcpData inbound bytes.
 * @property {(() => void) | null} [onEnd] the peer closed its write side (EOF).
 * @property {((event?: { error?: Error }) => void) | null} [onClose] the transport closed.
 * @property {(data: Uint8Array) => unknown} write send bytes to the peer.
 * @property {() => unknown} close close the underlying transport.
 */

/**
 * Options for {@link connectSshRust}.
 *
 * @typedef {object} SshConnectOptions
 * @property {SshByteStream} tcp open TCP stream carrying SSH bytes.
 * @property {string | URL} [wasmUrl] explicit wasm location; auto-resolved by default.
 * @property {string} username remote account name.
 * @property {string} [password] password or keyboard-interactive password.
 * @property {string} [privateKey] OpenSSH/PEM private key.
 * @property {string} [privateKeyPassphrase] passphrase for `privateKey`.
 * @property {number} [cols] initial PTY columns (default 80).
 * @property {number} [rows] initial PTY rows (default 24).
 * @property {number} [connectTimeoutMs] handshake/authentication timeout (default 20000).
 * @property {number} [closeTimeoutMs] bounded wait for channel teardown (default 3000).
 * @property {(fingerprint: string, algorithm: string) => boolean} onHostKey
 * synchronous host-key decision; return `false` to reject the server key.
 * @property {(bytes: Uint8Array) => void} onData PTY output.
 * @property {(message: string) => void} [onError] channel/transport errors.
 * @property {() => void} [onConnected] authentication and shell are ready.
 * @property {() => void} [onDone] the SSH channel closed; called at most once.
 */

/**
 * A connected SSH shell.
 *
 * @typedef {object} SshSession
 * @property {SshByteStream} stream the TCP stream, for connection-table cleanup.
 * @property {(data: string | Uint8Array) => boolean} write queue stdin; `false`
 * means the input was rejected or the session is closing.
 * @property {(rows: number, cols: number) => void} resize send a PTY
 * `window-change`; note the `rows, cols` order.
 * @property {() => void} close close the SSH channel; idempotent.
 */

/** @type {Promise<void> | null} */
let wasmReady = null;
/** @type {string | null} */
let wasmKey = null;

/**
 * Instantiate the wasm engine once per page/process.
 *
 * wasm-bindgen uses module-level state, so a second `initSync()` with a
 * different URL is not a supported way to load another version. The first URL
 * wins; later calls reuse it. A failed load is removed so it can be retried.
 *
 * @param {string | URL} [url] explicit wasm location.
 * @returns {Promise<void>}
 */
function loadWasm(url) {
	const key = url ? String(url) : "<default>";
	if (wasmReady) {
		if (wasmKey !== key && url) {
			return Promise.reject(
				new Error(
					`ssh-rs: wasm is already initialized from ${wasmKey}; ` +
						"use a separate JS module instance to load another wasm file",
				),
			);
		}
		return wasmReady;
	}
	wasmKey = key;
	wasmReady = (async () => {
		const candidates = url
			? [url]
			: [
					new URL("./ssh_bg.wasm", import.meta.url),
					new URL("../dist/ssh_bg.wasm", import.meta.url),
				];
		let module;
		let lastError;
		for (const candidate of candidates) {
			try {
				const target = candidate instanceof URL ? candidate : new URL(String(candidate), import.meta.url);
				let bytes;
				if (target.protocol === "file:") {
					const readFile = globalThis.process?.getBuiltinModule?.("node:fs/promises")?.readFile;
					if (!readFile) throw new Error("file: wasmUrl requires Node.js 24 or newer");
					bytes = await readFile(target);
				} else {
					const response = await fetch(target, { cache: "no-store" });
					if (!response.ok) throw new Error(`HTTP ${response.status} for ${target}`);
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
	})().catch((error) => {
		wasmReady = null;
		wasmKey = null;
		throw error;
	});
	return wasmReady;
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
 * Connect a Rust/russh shell over an already-open byte stream.
 *
 * Rust writes must be acknowledged synchronously, so outbound bytes are put
 * in a bounded JS queue and drained with stream backpressure. A queue
 * overflow is a fatal error, never a silent byte drop.
 *
 * A rejected host key is normalized from russh's `Unknown server key` to
 * `Error("host key rejected")` so the caller can show a trust dialog, open a
 * new stream and retry. A rejected connection cannot be reused.
 *
 * @param {SshConnectOptions} options
 * @returns {Promise<SshSession>}
 * @throws {Error} `host key rejected`, authentication or transport failure.
 */
export async function connectSshRust({
	tcp,
	wasmUrl,
	username,
	password,
	privateKey,
	privateKeyPassphrase,
	cols,
	rows,
	connectTimeoutMs = 20_000,
	closeTimeoutMs = 3_000,
	onHostKey,
	onData,
	onError,
	onConnected,
	onDone,
}) {
	await loadWasm(wasmUrl);
	const client = new SshClient();

	let transport = null;
	let finished = false;
	let connected = false;
	let closing = false;
	let writeFailed = null;
	let tcpClosed = false;
	let closeTimer;
	let timer;
	let onDoneCalled = false;
	let errorReported = false;
	let connectReject = null;

	/** @type {Uint8Array[]} */
	const queue = [];
	let queuedBytes = 0;
	let pumping = false;

	const savedOnTcpData = tcp.onTcpData;
	const savedOnEnd = tcp.onEnd;
	const savedOnClose = tcp.onClose;

	const closeTcp = () => {
		if (tcpClosed) return;
		tcpClosed = true;
		try {
			const result = tcp.close();
			if (result && typeof result.catch === "function") result.catch(() => {});
		} catch {
			// The transport is already unusable.
		}
	};

	const reportError = (error) => {
		if (errorReported) return;
		errorReported = true;
		try {
			onError?.(error?.message ?? String(error));
		} catch {
			// A callback must not break teardown.
		}
	};

	const notifyDone = () => {
		if (onDoneCalled) return;
		onDoneCalled = true;
		try {
			onDone?.();
		} catch {
			// Session teardown is already complete.
		}
	};

	const restoreHandlers = () => {
		if (tcp.onTcpData === handleTcpData) tcp.onTcpData = savedOnTcpData;
		if (tcp.onEnd === handleEnd) tcp.onEnd = savedOnEnd;
		if (tcp.onClose === handleClose) tcp.onClose = savedOnClose;
	};

	const cleanup = (notify = false) => {
		if (finished) return;
		finished = true;
		closing = true;
		clearTimeout(closeTimer);
		queue.length = 0;
		queuedBytes = 0;
		restoreHandlers();
		try {
			transport?.closeTransport?.();
		} catch {
			// The Rust transport may already be closed.
		}
		closeTcp();
		try {
			client.free?.();
		} catch {
			// The wasm client is already finalized.
		}
		if (notify) notifyDone();
	};

	const terminate = (error, notify = connected) => {
		reportError(error);
		try {
			connectReject?.(error);
		} catch {
			// The connect race may already be settled.
		}
		cleanup(notify);
	};

	const pump = async () => {
		if (pumping || finished) return;
		pumping = true;
		try {
			while (queue.length > 0 && !finished && !tcpClosed) {
				const chunk = queue[0];
				const result = tcp.write(chunk);
				if (result === false) throw new Error("ssh-rs: stream write failed");
				await result;
				if (queue[0] === chunk) {
					queue.shift();
					queuedBytes -= chunk.length;
				}
			}
		} catch (error) {
			writeFailed = error instanceof Error ? error : new Error(String(error));
			terminate(writeFailed, connected);
		} finally {
			pumping = false;
			if (queue.length > 0 && !writeFailed && !finished) void pump();
		}
	};

	const writeToTcp = (data) => {
		if (finished || writeFailed) return false;
		const bytes = data instanceof Uint8Array ? new Uint8Array(data) : new Uint8Array(data);
		if (queuedBytes + bytes.length > MAX_WRITE_QUEUE) {
			const error = new Error("ssh-rs: outbound transport buffer overflow");
			writeFailed = error;
			terminate(error, connected);
			return false;
		}
		if (bytes.length > 0) {
			queue.push(bytes);
			queuedBytes += bytes.length;
			void pump();
		}
		return true;
	};

	const signalEof = () => {
		try {
			transport?.closeTransport?.();
		} catch {
			// The transport may already be closed by the reader.
		}
	};

	const handleTcpData = (data) => {
		if (finished) return;
		const bytes = data instanceof Uint8Array ? data : new Uint8Array(data);
		const accepted = transport.push(bytes);
		if (!accepted && !finished) {
			terminate(new Error("ssh-rs: inbound transport buffer overflow"), connected);
		}
	};

	const handleEnd = () => {
		signalEof();
		savedOnEnd?.();
	};

	const handleClose = (event) => {
		signalEof();
		if (!connected) {
			try {
				connectReject?.(new Error("ssh-rs: TCP stream closed during connect"));
			} catch {
				// The connect race may already be settled.
			}
		}
		savedOnClose?.(event);
	};

	let session;
	try {
		const transportFailure = new Promise((_, reject) => {
			connectReject = reject;
		});
		transportFailure.catch(() => {});

		transport = client.create_transport({
			write: writeToTcp,
			close: closeTcp,
		});
		tcp.onTcpData = handleTcpData;
		tcp.onEnd = handleEnd;
		tcp.onClose = handleClose;

		const connectPromise = client.connect({
			username,
			password,
			privateKey: privateKey ?? "",
			privateKeyPassphrase: privateKeyPassphrase ?? "",
			cols,
			rows,
			onHostKey: (fingerprint, algorithm) => onHostKey(fingerprint, algorithm),
			onData: (bytes) => onData(new Uint8Array(bytes)),
			onError: (message) => reportError(new Error(message)),
			onDone: () => cleanup(true),
		});
		// Keep a timed-out connect from surfacing as an unhandled rejection.
		connectPromise.catch(() => {});

		session = await Promise.race([
			connectPromise,
			transportFailure,
			new Promise((_, reject) => {
				timer = setTimeout(
					() => reject(new Error(`ssh connect timed out after ${connectTimeoutMs} ms`)),
					connectTimeoutMs,
				);
			}),
		]);
	} catch (error) {
		clearTimeout(timer);
		connectReject = null;
		const message = error?.message ?? String(error);
		if (!finished) {
			finished = true;
			closing = true;
			restoreHandlers();
			try {
				transport?.closeTransport?.();
			} catch {
				// The transport may already be closed after a failed handshake.
			}
			closeTcp();
			try {
				client.free?.();
			} catch {
				// The wasm client is already finalized.
			}
		}
		// russh surfaces a rejected host key as Error("Unknown server key");
		// normalize so the demo's confirm-and-retry flow can match it.
		if (/Unknown server key/.test(message)) {
			throw new Error("host key rejected");
		}
		throw error;
	}

	clearTimeout(timer);
	connectReject = null;
	connected = true;
	try {
		onConnected?.();
	} catch {
		// The shell is already usable; a UI callback must not reject connect.
	}

	return {
		stream: tcp,
		write(data) {
			if (finished || closing) return false;
			const bytes = typeof data === "string" ? textEncoder.encode(data) : data;
			try {
				return session.read(bytes);
			} catch (error) {
				terminate(error, true);
				return false;
			}
		},
		resize(r, c) {
			if (finished || closing) return;
			try {
				session.resize(r, c);
			} catch (error) {
				terminate(error, true);
			}
		},
		close() {
			if (finished || closing) return;
			closing = true;
			try {
				session.close();
			} catch (error) {
				terminate(error, true);
				return;
			}
			closeTimer = setTimeout(() => {
				terminate(new Error(`ssh close timed out after ${closeTimeoutMs} ms`), true);
			}, closeTimeoutMs);
		},
	};
}
