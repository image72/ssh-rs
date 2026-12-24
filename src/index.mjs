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
 * @property {(data: Uint8Array) => boolean | Promise<void>} write accept or
 * enqueue bytes synchronously; the high-level bridge awaits a returned Promise
 * during drain, but the low-level russh adapter must return `boolean`.
 * @property {() => void | Promise<void>} [close] optional close handler;
 * defaults to absent; the high-level bridge always supplies one.
 */

/**
 * Options for {@link connectSshRust}.
 *
 * @typedef {object} SshConnectOptions
 * @property {SshByteStream} tcp **required**, already-open byte stream.
 * @property {string | URL} [wasmUrl] optional; defaults to `./ssh_bg.wasm`
 * beside this module, then `../dist/ssh_bg.wasm`.
 * @property {string} username **required** remote account name.
 * @property {string} [password] optional; defaults to `""`; try password auth
 * when present. One of `password` or `privateKey` is required.
 * @property {string} [privateKey] optional; defaults to `""`; OpenSSH/PEM key.
 * @property {string} [privateKeyPassphrase] optional; defaults to `""`.
 * @property {number} [cols] optional; defaults to `80` when omitted or
 * non-positive.
 * @property {number} [rows] optional; defaults to `24` when omitted or
 * non-positive.
 * @property {string} [command] optional; defaults to `""`; when non-empty the
 * channel runs `command` through the user's shell (exec request) instead of
 * opening an interactive PTY + shell.
 * @property {number} [connectTimeoutMs] optional; defaults to `20000` ms;
 * covers TCP/SSH handshake, authentication and PTY/shell setup.
 * @property {number} [closeTimeoutMs] optional; defaults to `3000` ms;
 * bounds `close()` before teardown is reported as an error.
 * @property {(fingerprint: string, algorithm: string) => boolean | Promise<boolean>} onHostKey
 * **required** host-key decision; return or resolve `false` to reject. A
 * Promise result is awaited inside the handshake (for a trust dialog).
 * @property {(bytes: Uint8Array) => void} onData **required** PTY output, or
 * exec stdout when `command` is set.
 * @property {(bytes: Uint8Array) => void} [onStderr] optional; exec stderr.
 * Only meaningful with `command`; without it the streams stay merged on
 * `onData`. When omitted on an exec channel, stderr falls back to `onData`.
 * @property {(message: string) => void} [onError] optional; defaults to no-op;
 * called at most once for the first channel/transport error.
 * @property {() => void} [onConnected] optional; defaults to no-op; called
 * after authentication and shell are ready.
 * @property {(exit?: { code: number | null, signal: string | null }) => void} [onDone]
 * optional; defaults to no-op; called at most once when the channel closes.
 * `code` is the server-reported exit status or `null`, `signal` the exit
 * signal name or `null`.
 */

/**
 * A connected SSH shell.
 *
 * @typedef {object} SshSession
 * @property {SshByteStream} stream the TCP stream, for connection-table cleanup.
 * @property {(data: string | Uint8Array) => boolean} write queue stdin; `false`
 * means the input was rejected or the session is closing.
 * @property {() => void} endStdin send SSH channel EOF to half-close stdin;
 * the channel stays open so the peer can finish stdout/stderr and report the
 * exit status. Idempotent. A no-op once closing.
 * @property {(rows: number, cols: number) => void} resize send a PTY
 * `window-change`; note the `rows, cols` order. A no-op on an exec channel.
 * @property {() => Promise<void>} close send SSH EOF/Close and resolve after
 * the channel completes; idempotent.
 */

/**
 * The result of {@link execSshCommand}.
 *
 * @typedef {object} SshExecResult
 * @property {Uint8Array} stdout raw stdout bytes.
 * @property {Uint8Array} stderr raw stderr bytes.
 * @property {string} stdoutText UTF-8 decoded stdout.
 * @property {string} stderrText UTF-8 decoded stderr.
 * @property {number | null} code the exit status, or `null` when the server
 * reported none (for example a signal kill).
 * @property {string | null} signal the exit signal name, or `null`.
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
 * @param {{ wasmUrl?: string | URL }} [options] optional; `{}` defaults to
 * `wasmUrl: undefined`, resolved as described in {@link loadWasm}.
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
 * @param {SshConnectOptions} options required object; defaults are documented
 * per property in {@link SshConnectOptions}.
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
	command,
	cols,
	rows,
	connectTimeoutMs = 20_000,
	closeTimeoutMs = 3_000,
	onHostKey,
	onData,
	onStderr,
	onError,
	onConnected,
	onDone,
}) {
	await loadWasm(wasmUrl);
	const client = new SshClient();

	let transport = null;
	let finished = false;
	let sessionDone = false;
	let connected = false;
	let closing = false;
	let writeFailed = null;
	let tcpClosed = false;
	let closeTimer;
	let timer;
	let onDoneCalled = false;
	let errorReported = false;
	let connectReject = null;
	/** @type {(() => void) | null} */
	let resolveSessionDone = null;
	/** @type {Promise<void> | null} */
	let closePromise = null;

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

	const notifyDone = (exit) => {
		if (onDoneCalled) return;
		onDoneCalled = true;
		sessionDone = true;
		resolveSessionDone?.();
		try {
			onDone?.(exit);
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

	/**
	 * Let an already queued SSH Close reach the peer before marking the
	 * transport finished and closing the byte stream.
	 */
	const cleanupAfterDrain = () => {
		if (finished) return;
		if (queue.length === 0) {
			clearTimeout(closeTimer);
			cleanup();
			return;
		}
		closeTimer ??= setTimeout(() => {
			cleanup();
		}, closeTimeoutMs);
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
			command: command ?? "",
			cols,
			rows,
			onHostKey: (fingerprint, algorithm) => onHostKey(fingerprint, algorithm),
			onData: (bytes) => onData(new Uint8Array(bytes)),
			onStderr: onStderr ? (bytes) => onStderr(new Uint8Array(bytes)) : undefined,
			onError: (message) => reportError(new Error(message)),
			onDone: (exit) => {
				notifyDone(exit);
				cleanupAfterDrain();
			},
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
		endStdin() {
			if (finished || closing) return;
			try {
				session.eof();
			} catch (error) {
				terminate(error, true);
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
			if (closePromise) return closePromise;
			if (finished || sessionDone) {
				closePromise = Promise.resolve();
				return closePromise;
			}
			closing = true;
			const done = new Promise((resolve) => {
				resolveSessionDone = resolve;
			});
			closePromise = (async () => {
				try {
					session.close();
					await Promise.race([
						done,
						new Promise((_, reject) => {
							closeTimer = setTimeout(
								() => reject(new Error(`ssh close timed out after ${closeTimeoutMs} ms`)),
								closeTimeoutMs,
							);
						}),
					]);
				} catch (error) {
					terminate(error, true);
					throw error;
				}
				cleanupAfterDrain();
			})();
			closePromise.catch(() => {});
			return closePromise;
		},
	};
}

/**
 * Run a single command over SSH and stream its output as web streams with
 * real backpressure.
 *
 * Unlike {@link execSshCommand}, which collects output and resolves when the
 * command finishes, this returns immediately with `stdout`/`stderr`
 * `ReadableStream`s plus a `done` Promise for the exit status. Output flows
 * through the streams as it arrives. When a stream's queue is full the
 * producer pauses: the SSH read loop waits for the consumer to drain it
 * before pulling the next chunk, and SSH flow control pushes back on the
 * server, so memory stays bounded by `highWaterMarkBytes` per stream instead
 * of growing with the full output.
 *
 * @param {SshConnectOptions & {
 *   command: string,
 *   stdin?: string | Uint8Array,
 *   signal?: AbortSignal,
 *   highWaterMarkBytes?: number,
 * }} options
 * `command` is required. `highWaterMarkBytes` bounds each stream's queue
 * (default 1 MiB per stream); smaller values apply backpressure sooner.
 * `signal` aborts the command, closing the channel and erroring the streams.
 * Cancelling either stream aborts the command.
 * @returns {{ stdout: ReadableStream<Uint8Array>, stderr: ReadableStream<Uint8Array>, done: Promise<{ code: number | null, signal: string | null }> }}
 * @throws {Error} `host key rejected`, authentication, transport failure, or
 * when `command` is empty (thrown synchronously).
 */
export function execSshStream({ command, stdin, signal, highWaterMarkBytes = 1 << 20, ...options }) {
	if (!command) throw new Error("ssh-rs: execSshStream requires a non-empty command");

	let abortListener;
	let session;
	// Set by the channelDone executor below; resolves once the channel ends,
	// errors, or a stream is cancelled. Defaults to a no-op so an early
	// stream cancel before connect does not throw on an unset function.
	let settle = () => {};

	// A channel stream applies backpressure by returning a Promise from the
	// SSH data callback once its queue is full; the Promise resolves when the
	// consumer drains the queue (pull) or the stream is torn down (cancel).
	const makeChannelStream = () => {
		let controller;
		/** @type {(() => void) | null} */
		let resume = null;
		let failed = null;
		let closed = false;
		const stream = new ReadableStream(
			{
				start(c) {
					controller = c;
				},
				pull() {
					// The consumer wants more: release the producer's backpressure.
					resume?.();
					resume = null;
				},
				cancel(reason) {
					failed = reason instanceof Error ? reason : new Error(String(reason ?? "cancelled"));
					resume?.();
					resume = null;
					settle();
					session?.close().catch(() => {});
				},
			},
			new ByteLengthQueuingStrategy({ highWaterMark: highWaterMarkBytes }),
		);
		return {
			stream,
			get failed() {
				return failed;
			},
			/** Push a chunk; returns a Promise while the queue is full, else undefined. */
			push(chunk) {
				if (failed || closed) return undefined;
				controller.enqueue(chunk);
				if ((controller.desiredSize ?? 0) > 0) return undefined;
				return new Promise((resolve) => {
					resume = resolve;
				});
			},
			/** Close the stream for more data; release any backpressure waiter. */
			close() {
				if (closed || failed) return;
				closed = true;
				try {
					controller.close();
				} catch {
					// The stream may already be errored by the consumer.
				}
				resume?.();
				resume = null;
			},
			/** Error the stream; release any backpressure waiter. */
			error(err) {
				if (failed) return;
				failed = err;
				try {
					controller.error(err);
				} catch {
					// The stream may already be closed.
				}
				resume?.();
				resume = null;
			},
		};
	};

	const out = makeChannelStream();
	const err = makeChannelStream();

	let finished = false;
	const cleanup = () => {
		if (finished) return;
		finished = true;
		if (signal && abortListener) signal.removeEventListener("abort", abortListener);
	};

	const done = (async () => {
		if (signal?.aborted) {
			const reason = signal.reason ?? new Error("ssh-rs: exec aborted");
			out.error(reason);
			err.error(reason);
			throw reason;
		}
		let exit = null;
		let channelError = null;
		const channelDone = new Promise((resolve) => {
			settle = resolve;
		});
		session = await connectSshRust({
			...options,
			command,
			onData(bytes) {
				return out.push(bytes);
			},
			onStderr(bytes) {
				return err.push(bytes);
			},
			onError(message) {
				channelError = new Error(`ssh-rs: ${message}`);
				out.error(channelError);
				err.error(channelError);
				settle();
			},
			onDone(result) {
				exit = result ?? null;
				out.close();
				err.close();
				settle();
			},
		});
		if (stdin !== undefined && !session.write(stdin)) {
			throw new Error("ssh-rs: failed to enqueue stdin");
		}
		session.endStdin();
		if (signal) {
			abortListener = () => {
				const reason = signal.reason ?? new Error("ssh-rs: exec aborted");
				out.error(reason);
				err.error(reason);
				session?.close().catch(() => {});
				settle();
			};
			signal.addEventListener("abort", abortListener, { once: true });
		}
		await channelDone;
		cleanup();
		await session.close().catch(() => {});
		if (channelError) throw channelError;
		if (out.failed && !channelError) throw out.failed;
		if (err.failed && !channelError) throw err.failed;
		return { code: exit?.code ?? null, signal: exit?.signal ?? null };
	})();

	return { stdout: out.stream, stderr: err.stream, done };
}

/**
 * Concatenate received byte chunks in order.
 *
 * @param {Uint8Array[]} chunks
 * @returns {Uint8Array}
 */
function mergeByteChunks(chunks) {
	let total = 0;
	for (const chunk of chunks) total += chunk.length;
	const out = new Uint8Array(total);
	let offset = 0;
	for (const chunk of chunks) {
		out.set(chunk, offset);
		offset += chunk.length;
	}
	return out;
}

/**
 * Run a single command over SSH and collect its output and exit status.
 *
 * This is the non-interactive counterpart of {@link connectSshRust}: it opens
 * an exec channel (no PTY), feeds `stdin` when given and then half-closes
 * stdin (SSH channel EOF) so commands that wait for EOF, like `cat`, can
 * finish. The command is executed through the remote user's shell (`exec`
 * request), so quoting and pipes work as in `ssh host 'cmd'`.
 *
 * @param {SshConnectOptions & {
 *   command: string,
 *   stdin?: string | Uint8Array,
 *   timeoutMs?: number,
 *   signal?: AbortSignal,
 *   collectOutput?: boolean,
 *   maxOutputBytes?: number,
 * }} options
 * `command` is required. `timeoutMs` bounds the command run time (not the
 * connect handshake, which `connectTimeoutMs` covers); `0` or omission means
 * no limit. `signal` aborts the command, closing the channel. Output is
 * collected internally unless `collectOutput` is `false`; collection is
 * bounded by `maxOutputBytes` (default unlimited) and rejects when exceeded.
 * `onData`/`onStderr` are still honored when supplied.
 * @returns {Promise<SshExecResult>}
 * @throws {Error} `host key rejected`, authentication, transport failure,
 * timeout, abort, output overflow, or when `command` is empty.
 */
export async function execSshCommand({
	command,
	stdin,
	onData,
	onStderr,
	onError,
	onDone,
	timeoutMs = 0,
	signal,
	collectOutput = true,
	maxOutputBytes = 0,
	...options
}) {
	if (!command) throw new Error("ssh-rs: execSshCommand requires a non-empty command");
	if (signal?.aborted) throw signal.reason ?? new Error("ssh-rs: exec aborted");
	const stdoutChunks = [];
	const stderrChunks = [];
	const decoder = new TextDecoder();
	let exit = null;
	let stdoutBytes = 0;
	let stderrBytes = 0;
	let settled = false;
	let finish;
	const done = new Promise((resolve, reject) => {
		finish = (error) => {
			if (settled) return;
			settled = true;
			if (error) reject(error);
			else resolve();
		};
	});

	let timer;
	let abortListener;
	// Callbacks can fire before connectSshRust() resolves, so the session is
	// held behind a ref they can reach.
	const sessionRef = { current: null };
	try {
		const connected = await connectSshRust({
			...options,
			command,
			onData(bytes) {
				stdoutBytes += bytes.length;
				if (collectOutput) {
					if (maxOutputBytes > 0 && stdoutBytes > maxOutputBytes) {
						finish(new Error(`ssh-rs: stdout exceeded ${maxOutputBytes} bytes`));
						sessionRef.current?.close().catch(() => {});
						return;
					}
					stdoutChunks.push(bytes);
				}
				try {
					onData?.(bytes);
				} catch {
					// A UI callback must not break collection or channel teardown.
				}
			},
			onStderr(bytes) {
				stderrBytes += bytes.length;
				if (collectOutput) {
					if (maxOutputBytes > 0 && stderrBytes > maxOutputBytes) {
						finish(new Error(`ssh-rs: stderr exceeded ${maxOutputBytes} bytes`));
						sessionRef.current?.close().catch(() => {});
						return;
					}
					stderrChunks.push(bytes);
				}
				try {
					onStderr?.(bytes);
				} catch {
					// A UI callback must not break collection or channel teardown.
				}
			},
			onError(message) {
				// finish() runs before the user callback so a throwing callback
				// can never leave the exec Promise pending.
				finish(new Error(`ssh-rs: ${message}`));
				try {
					onError?.(message);
				} catch {
					// The exec Promise is already settled.
				}
			},
			onDone(result) {
				exit = result ?? null;
				// finish() runs before the user callback, see onError above.
				finish();
				try {
					onDone?.(result);
				} catch {
					// The exec Promise is already settled.
				}
			},
		});
		sessionRef.current = connected;
	} catch (error) {
		finish(error);
		throw error;
	}
	const session = sessionRef.current;

	if (timeoutMs > 0) {
		timer = setTimeout(() => {
			finish(new Error(`ssh-rs: command timed out after ${timeoutMs} ms`));
			session.close().catch(() => {});
		}, timeoutMs);
	}
	if (signal) {
		abortListener = () => {
			finish(signal.reason ?? new Error("ssh-rs: exec aborted"));
			session.close().catch(() => {});
		};
		signal.addEventListener("abort", abortListener, { once: true });
	}

	try {
		if (stdin !== undefined) {
			if (!session.write(stdin)) {
				throw new Error("ssh-rs: failed to enqueue stdin");
			}
		}
		// Half-close stdin so commands waiting on EOF (cat, sort, ...) can run
		// to completion; the channel stays open for output and the exit status.
		session.endStdin();
		await done;
		const stdout = mergeByteChunks(stdoutChunks);
		const stderr = mergeByteChunks(stderrChunks);
		return {
			stdout,
			stderr,
			stdoutText: decoder.decode(stdout),
			stderrText: decoder.decode(stderr),
			code: exit?.code ?? null,
			signal: exit?.signal ?? null,
		};
	} finally {
		clearTimeout(timer);
		if (signal && abortListener) signal.removeEventListener("abort", abortListener);
		await session.close().catch(() => {});
	}
}
