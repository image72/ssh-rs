// SPDX-License-Identifier: MIT
// Copyright (C) 2026 ssh-rs contributors

import { connect } from "node:net";
import { readFile } from "node:fs/promises";
import { homedir } from "node:os";
import { resolve } from "node:path";
import { connectSshRust } from "../src/index.mjs";

const host = process.env.SSH_HOST ?? "127.0.0.1";
const port = Number(process.env.SSH_PORT ?? 22);
const username = process.env.SSH_USER ?? process.env.USER;
const timeoutMs = Number(process.env.SSH_TIMEOUT_MS ?? 15_000);
const tcpTimeoutMs = Number(process.env.SSH_TCP_TIMEOUT_MS ?? Math.min(timeoutMs, 5_000));
const connectTimeoutMs = Number(process.env.SSH_CONNECT_TIMEOUT_MS ?? timeoutMs);
const expectedHostKey = process.env.SSH_HOST_KEY?.trim();
const password = process.env.SSH_PASSWORD;
const privateKeyPath = process.env.SSH_PRIVATE_KEY_PATH;
const markerSuffix = `${process.pid}__`;
const marker = `__SSH_RS_LOGIN_OK_${markerSuffix}`;
const command = `${process.env.SSH_COMMAND ?? "uname -srm"}; printf '%s%s\\n' '__SSH_RS_LOGIN_OK_' '${markerSuffix}'`;

if (!Number.isInteger(port) || port < 1 || port > 65535) {
	throw new Error(`invalid SSH_PORT: ${process.env.SSH_PORT}`);
}
if (!username) throw new Error("SSH_USER is required when USER is unset");
if (!password && !privateKeyPath) {
	throw new Error("set SSH_PASSWORD or SSH_PRIVATE_KEY_PATH");
}

function openSocket() {
	return new Promise((resolve, reject) => {
		const socket = connect({ host, port });
	const timer = setTimeout(() => {
			socket.destroy();
			reject(new Error(`TCP connection to ${host}:${port} timed out`));
		}, tcpTimeoutMs);
		socket.once("connect", () => {
			clearTimeout(timer);
			socket.setNoDelay(true);
			resolve(socket);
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

const privateKey = privateKeyPath ? await readFile(resolve(privateKeyPath.replace(/^~(?=$|\/)/, homedir())), "utf8") : undefined;
const socket = await openSocket();
const stream = new NodeByteStream(socket);
let output = "";
let settled = false;
let doneCount = 0;
let finish;
let closedResolve;
const login = new Promise((resolve, reject) => {
	finish = (error) => {
		if (settled) return;
		settled = true;
		if (error) reject(error);
		else resolve();
	};
});
const closed = new Promise((resolve) => {
	closedResolve = resolve;
});
const timer = setTimeout(() => finish(new Error(`SSH login timed out after ${timeoutMs} ms`)), timeoutMs);

socket.on("error", (error) => finish(error));

try {
	const session = await connectSshRust({
		tcp: stream,
		username,
		password,
		privateKey,
		privateKeyPassphrase: process.env.SSH_PRIVATE_KEY_PASSPHRASE,
			connectTimeoutMs,
		onHostKey(fingerprint, algorithm) {
			console.log(`host key: ${fingerprint} (${algorithm})`);
			if (!algorithm.startsWith("ssh-")) finish(new Error(`unexpected host key algorithm: ${algorithm}`));
			if (expectedHostKey && fingerprint.split(/\s+/)[0] !== expectedHostKey.split(/\s+/)[0]) {
				console.error(`host key mismatch: expected ${expectedHostKey}`);
				return false;
			}
			if (!expectedHostKey) console.warn("SSH_HOST_KEY is unset; accepting this key for the test");
			return true;
		},
		onData(bytes) {
			const text = new TextDecoder().decode(bytes);
			output += text;
			process.stdout.write(text);
			if (output.includes(marker)) finish();
		},
		onError(message) {
			finish(new Error(`ssh-rs: ${message}`));
		},
		onDone() {
			doneCount++;
			closedResolve();
			if (!settled) finish(new Error("SSH channel closed before the test marker was received"));
		},
	});

	session.write(`${command}\n`);
	await login;
	await session.close();
	await session.close();
	if (doneCount !== 1) throw new Error(`onDone called ${doneCount} times`);
	if (stream.onTcpData !== null || stream.onEnd !== null || stream.onClose !== null) {
		throw new Error("SSH bridge did not restore the stream callbacks");
	}
	console.log(`\nPASS ${username}@${host}:${port} via ssh-rs`);
} catch (error) {
	console.error(`\nFAIL ${username}@${host}:${port}: ${error?.message ?? error}`);
	process.exitCode = 1;
} finally {
	clearTimeout(timer);
	socket.destroy();
}
