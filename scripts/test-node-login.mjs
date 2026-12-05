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
const expectedHostKey = process.env.SSH_HOST_KEY?.trim();
const password = process.env.SSH_PASSWORD;
const privateKeyPath = process.env.SSH_PRIVATE_KEY_PATH;
const markerSuffix = `${process.pid}__`;
const marker = `__SSH_RS_LOGIN_OK_${markerSuffix}`;
const command = `${process.env.SSH_COMMAND ?? "uname -srm"}; printf '%s%s\\n' '__SSH_RS_LOGIN_OK_' '${markerSuffix}'; exit`;
const wasmUrl = new URL("../dist/tailscale_ssh_bg.wasm", import.meta.url);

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
		}, timeoutMs);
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
	constructor(socket) {
		this.socket = socket;
		this.onTcpData = null;
		socket.on("data", (chunk) => {
			this.onTcpData?.(new Uint8Array(chunk));
		});
	}

	write(data) {
		return this.socket.write(data);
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
let finish;
const login = new Promise((resolve, reject) => {
	finish = (error) => {
		if (settled) return;
		settled = true;
		if (error) reject(error);
		else resolve();
	};
});
const timer = setTimeout(() => finish(new Error(`SSH login timed out after ${timeoutMs} ms`)), timeoutMs);

socket.on("error", (error) => finish(error));

try {
	const session = await connectSshRust({
		tcp: stream,
		wasmUrl,
		username,
		password,
		privateKey,
		privateKeyPassphrase: process.env.SSH_PRIVATE_KEY_PASSPHRASE,
		onHostKey(fingerprint) {
			console.log(`host key: ${fingerprint}`);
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
			if (!settled) finish(new Error("SSH channel closed before the test marker was received"));
		},
	});

	session.write(`${command}\n`);
	await login;
	session.close();
	console.log(`\nPASS ${username}@${host}:${port} via ssh-rs`);
} finally {
	clearTimeout(timer);
	socket.destroy();
}
