// SPDX-License-Identifier: MIT
// Copyright (C) 2026 ssh-rs contributors
//
// Headless Node test for exec channels, exit codes, stderr routing and
// Promise-based host-key verification, against a real sshd.

import { connect } from "node:net";
import { readFile } from "node:fs/promises";
import { homedir } from "node:os";
import { resolve } from "node:path";
import { execSshCommand, execSshStream } from "../src/index.mjs";

const host = process.env.SSH_HOST ?? "127.0.0.1";
const port = Number(process.env.SSH_PORT ?? 22);
const username = process.env.SSH_USER ?? process.env.USER;
const timeoutMs = Number(process.env.SSH_TIMEOUT_MS ?? 15_000);
const tcpTimeoutMs = Number(process.env.SSH_TCP_TIMEOUT_MS ?? Math.min(timeoutMs, 5_000));
const expectedHostKey = process.env.SSH_HOST_KEY?.trim();
const password = process.env.SSH_PASSWORD;
const privateKeyPath = process.env.SSH_PRIVATE_KEY_PATH;

if (!Number.isInteger(port) || port < 1 || port > 65535) {
	throw new Error(`invalid SSH_PORT: ${process.env.SSH_PORT}`);
}
if (!username) throw new Error("SSH_USER is required when USER is unset");
if (!password && !privateKeyPath) {
	throw new Error("set SSH_PASSWORD or SSH_PRIVATE_KEY_PATH");
}

function openSocket() {
	return new Promise((resolvePromise, reject) => {
		const socket = connect({ host, port });
		const timer = setTimeout(() => {
			socket.destroy();
			reject(new Error(`TCP connection to ${host}:${port} timed out`));
		}, tcpTimeoutMs);
		socket.once("connect", () => {
			clearTimeout(timer);
			socket.setNoDelay(true);
			resolvePromise(socket);
		});
		socket.once("error", (error) => {
			clearTimeout(timer);
			reject(error);
		});
	});
}

class NodeByteStream {
	#queue = [];
	#writing = false;

	constructor(socket) {
		this.socket = socket;
		this.onTcpData = null;
		this.onEnd = null;
		this.onClose = null;
		socket.on("data", (chunk) => {
			this.onTcpData?.(new Uint8Array(chunk));
		});
		socket.on("end", () => this.onEnd?.());
		socket.on("close", (hadError) => this.onClose?.(hadError ? { error: new Error("socket closed") } : {}));
	}

	write(data) {
		this.#queue.push(data);
		this.#pump();
	}

	#pump() {
		if (this.#writing || !this.#queue.length) return;
		const chunk = this.#queue[0];
		this.#writing = true;
		let accepted = true;
		try {
			accepted = this.socket.write(chunk);
		} catch (error) {
			this.#fail(error);
			return;
		}
		if (accepted) {
			this.#finishChunk(chunk);
		} else {
			this.socket.once("drain", () => this.#finishChunk(chunk));
		}
	}

	#finishChunk(chunk) {
		this.#writing = false;
		if (this.#queue[0] === chunk) this.#queue.shift();
		this.#pump();
	}

	#fail(error) {
		this.#queue.length = 0;
		this.#writing = false;
		this.socket.destroy(error);
	}

	close() {
		this.socket.end();
	}
}

const privateKey = privateKeyPath
	? await readFile(resolve(privateKeyPath.replace(/^~(?=$|\/)/, homedir())), "utf8")
	: undefined;

const auth = {
	username,
	password,
	privateKey,
	privateKeyPassphrase: process.env.SSH_PRIVATE_KEY_PASSPHRASE,
};

let checks = 0;
let failures = 0;
function check(label, condition, detail) {
	checks++;
	if (condition) {
		console.log(`  ok   ${label}`);
	} else {
		failures++;
		console.error(`  FAIL ${label}${detail ? `: ${detail}` : ""}`);
	}
}

// Async host-key verifier: returns a Promise, as a trust dialog would.
function makeHostKey(hostKeyLog) {
	return async (fingerprint, algorithm) => {
		await new Promise((resolvePromise) => setTimeout(resolvePromise, 1));
		hostKeyLog.push([fingerprint, algorithm]);
		if (!algorithm.startsWith("ssh-")) return false;
		if (expectedHostKey && fingerprint.split(/\s+/)[0] !== expectedHostKey.split(/\s+/)[0]) {
			console.error(`host key mismatch: expected ${expectedHostKey}`);
			return false;
		}
		return true;
	};
}

async function runExec({ command, stdin, hostKeyLog, ...extra }) {
	const socket = await openSocket();
	const stream = new NodeByteStream(socket);
	const timer = setTimeout(() => {
		socket.destroy(new Error(`exec timed out after ${timeoutMs} ms`));
	}, timeoutMs * 3);
	try {
		return await execSshCommand({
			tcp: stream,
			...auth,
			command,
			stdin,
			connectTimeoutMs: timeoutMs,
			onHostKey: makeHostKey(hostKeyLog),
			...extra,
		});
	} finally {
		clearTimeout(timer);
		socket.removeAllListeners();
		socket.destroy();
	}
}

console.log(`ssh-rs exec test ${username}@${host}:${port}`);
const watchdog = setTimeout(() => {
	console.error(`\nFAIL global watchdog: no result after ${timeoutMs * 3} ms`);
	process.exit(1);
}, timeoutMs * 3);
try {
	// 1. exec + exit code 0 + stdout, via an async onHostKey.
	const hostKeyLog = [];
	const ok = await runExec({ command: "printf 'hello-out'", hostKeyLog });
	check("async onHostKey awaited", hostKeyLog.length === 1, `log=${hostKeyLog.length}`);
	check("stdout collected", ok.stdoutText === "hello-out", JSON.stringify(ok.stdoutText));
	check("exit code 0", ok.code === 0, `code=${ok.code}`);
	check("signal null", ok.signal === null, `signal=${ok.signal}`);

	// 2. non-zero exit code.
	const fail = await runExec({ command: "exit 42", hostKeyLog: [] });
	check("exit code 42", fail.code === 42, `code=${fail.code}`);

	// 3. stdout and stderr stay separate.
	const both = await runExec({ command: "printf 'o1'; printf 'e1' >&2", hostKeyLog: [] });
	check("stdout isolated", both.stdoutText === "o1", JSON.stringify(both.stdoutText));
	check("stderr isolated", both.stderrText === "e1", JSON.stringify(both.stderrText));

	// 4. stdin is fed to the command, then EOF lets it finish (no deadlock).
	const echo = await runExec({ command: "cat", stdin: "stdin-payload", hostKeyLog: [] });
	check("stdin piped", echo.stdoutText === "stdin-payload", JSON.stringify(echo.stdoutText));

	// 4b. a command that blocks on stdin EOF (wc -c) completes and reports the
	// byte count, proving endStdin() half-closes stdin without killing output.
	const counted = await runExec({ command: "wc -c", stdin: "abcde", hostKeyLog: [] });
	check("stdin EOF unblocks reader", counted.stdoutText.trim() === "5", JSON.stringify(counted.stdoutText));

	// 4c. large output across many chunks is collected in full.
	const big = await runExec({ command: "yes ABCDEFGH | head -c 200000", hostKeyLog: [] });
	check("large output collected", big.stdout.length === 200000, `bytes=${big.stdout.length}`);

	// 4d. timeoutMs terminates a long-running command.
	const t0 = Date.now();
	let timedOut = false;
	try {
		await runExec({ command: "sleep 30", hostKeyLog: [], timeoutMs: 2000 });
	} catch (error) {
		timedOut = /timed out/.test(error?.message ?? "");
	}
	check("timeoutMs rejects long command", timedOut && Date.now() - t0 < 10000, `elapsed=${Date.now() - t0}ms`);

	// 4e. AbortSignal aborts a running command.
	const aborter = new AbortController();
	let aborted = false;
	try {
		const pending = runExec({ command: "sleep 30", hostKeyLog: [], signal: aborter.signal });
		setTimeout(() => aborter.abort(new Error("user aborted")), 500);
		await pending;
	} catch (error) {
		aborted = /abort/i.test(error?.message ?? "");
	}
	check("AbortSignal rejects command", aborted);

	// 4f. maxOutputBytes bounds collection and rejects on overflow.
	let overflowed = false;
	try {
		await runExec({ command: "yes ABCDEFGH | head -c 100000", hostKeyLog: [], maxOutputBytes: 10000 });
	} catch (error) {
		overflowed = /exceeded/.test(error?.message ?? "");
	}
	check("maxOutputBytes rejects overflow", overflowed);

	// 4g. collectOutput:false streams via onData without internal collection.
	let streamed = 0;
	const nocollect = await runExec({
		command: "printf 'stream-me'",
		hostKeyLog: [],
		collectOutput: false,
		onData: (bytes) => {
			streamed += bytes.length;
		},
	});
	check("collectOutput:false streams", streamed === 9 && nocollect.stdout.length === 0, `streamed=${streamed} kept=${nocollect.stdout.length}`);

	// 4h. a throwing onDone callback does not leave the Promise pending.
	let threwOk = true;
	const doneResult = await runExec({
		command: "printf 'x'",
		hostKeyLog: [],
		onDone: () => {
			throw new Error("ui callback failed");
		},
	}).catch(() => {
		threwOk = false;
	});
	check("throwing onDone still resolves", threwOk && doneResult?.code === 0, `code=${doneResult?.code}`);

	// 5. empty command is rejected before any connection.
	let rejected = false;
	try {
		await execSshCommand({ tcp: new NodeByteStream(await openSocket()), ...auth, command: "", onHostKey: () => true });
	} catch (error) {
		rejected = /non-empty command/.test(error?.message ?? "");
	}
	check("empty command rejected", rejected);

	// 6. execSshStream: for-await reads stdout with backpressure on a slow
	// consumer, without losing bytes. A small high-water mark forces the
	// producer to pause while the consumer sleeps between chunks.
	{
		const socket = await openSocket();
		const stream = new NodeByteStream(socket);
		let streamed = 0;
		let chunks = 0;
		try {
			const { stdout, done } = execSshStream({
				tcp: stream,
				...auth,
				command: "yes ABCDEFGH | head -c 500000",
				highWaterMarkBytes: 4096,
				onHostKey: makeHostKey([]),
			});
			for await (const chunk of stdout) {
				streamed += chunk.length;
				chunks++;
				// A slow consumer: force the producer to apply backpressure.
				await new Promise((r) => setTimeout(r, 1));
			}
			const result = await done;
			check("stream for-await bytes", streamed === 500000, `bytes=${streamed}`);
			check("stream for-await exit", result.code === 0, `code=${result.code}`);
			check("stream backpressure chunked", chunks > 1, `chunks=${chunks}`);
		} catch (error) {
			check("stream for-await", false, error?.message ?? String(error));
		} finally {
			socket.removeAllListeners();
			socket.destroy();
		}
	}

	// 7. execSshStream: stdout and stderr stay on separate streams.
	{
		const socket = await openSocket();
		const stream = new NodeByteStream(socket);
		try {
			const { stdout, stderr, done } = execSshStream({
				tcp: stream,
				...auth,
				command: "printf 'o1'; printf 'e1' >&2",
				onHostKey: makeHostKey([]),
			});
			const readAll = async (rs) => {
				let text = "";
				const dec = new TextDecoder();
				for await (const c of rs) text += dec.decode(c, { stream: true });
				return text;
			};
			const outText = await readAll(stdout);
			const errText = await readAll(stderr);
			const result = await done;
			check("stream stdout isolated", outText === "o1", JSON.stringify(outText));
			check("stream stderr isolated", errText === "e1", JSON.stringify(errText));
			check("stream exit code", result.code === 0, `code=${result.code}`);
		} catch (error) {
			check("stream separate streams", false, error?.message ?? String(error));
		} finally {
			socket.removeAllListeners();
			socket.destroy();
		}
	}

	// 8. execSshStream: stdin is fed then half-closed (cat finishes).
	{
		const socket = await openSocket();
		const stream = new NodeByteStream(socket);
		try {
			const { stdout, done } = execSshStream({
				tcp: stream,
				...auth,
				command: "cat",
				stdin: "stream-stdin",
				onHostKey: makeHostKey([]),
			});
			let text = "";
			const dec = new TextDecoder();
			for await (const c of stdout) text += dec.decode(c, { stream: true });
			const result = await done;
			check("stream stdin EOF", text === "stream-stdin" && result.code === 0, `text=${JSON.stringify(text)} code=${result.code}`);
		} catch (error) {
			check("stream stdin EOF", false, error?.message ?? String(error));
		} finally {
			socket.removeAllListeners();
			socket.destroy();
		}
	}

	if (failures > 0) throw new Error(`${failures}/${checks} checks failed`);
	console.log(`\nPASS ${username}@${host}:${port} exec via ssh-rs (${checks} checks)`);
} catch (error) {
	console.error(`\nFAIL ${username}@${host}:${port}: ${error?.message ?? error}`);
	process.exitCode = 1;
} finally {
	clearTimeout(watchdog);
	// The wasm runtime and torn-down sockets can keep Node's event loop alive
	// after the assertions have all reported. Flush, then exit with the
	// recorded status so a clean PASS is not mistaken for a hang.
	setImmediate(() => process.exit(process.exitCode ?? 0));
}
