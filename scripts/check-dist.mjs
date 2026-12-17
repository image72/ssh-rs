// SPDX-License-Identifier: MIT
// Copyright (C) 2026 ssh-rs contributors

import { readFile, stat } from "node:fs/promises";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { brotliDecompressSync, gunzipSync } from "node:zlib";

const root = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const pkg = JSON.parse(await readFile(join(root, "package.json"), "utf8"));

const fail = (message) => {
	throw new Error(`check-dist: ${message}`);
};

if (pkg.name !== "ssh-rs") fail(`package name is ${JSON.stringify(pkg.name)}`);
if (pkg.exports?.["."]?.default !== "./src/index.mjs") fail("missing src/index.mjs export");
if (pkg.exports?.["."]?.types !== "./src/index.d.ts") fail("missing src/index.d.ts export");
if (!pkg.files?.includes("dist")) fail("package.json files must include dist");

const dist = join(root, "dist");
const required = [
	"ssh.js",
	"ssh.d.ts",
	"ssh_bg.wasm",
	"ssh_bg.wasm.d.ts",
];
for (const name of required) {
	const file = join(dist, name);
	const info = await stat(file).catch(() => null);
	if (!info?.isFile() || info.size === 0) fail(`${name} is missing or empty`);
}

const wasm = await readFile(join(dist, "ssh_bg.wasm"));
if (wasm.subarray(0, 4).toString("hex") !== "0061736d") fail("wasm magic is invalid");

const compressed = [
	["ssh_bg.wasm.br", brotliDecompressSync],
	["ssh_bg.wasm.gz", gunzipSync],
];
for (const [name, decompress] of compressed) {
	const bytes = await readFile(join(dist, name)).catch(() => null);
	if (!bytes) {
		console.warn(`check-dist: ${name} is absent; compression tools were not available`);
		continue;
	}
	if (!decompress(bytes).equals(wasm)) fail(`${name} does not match the wasm`);
}

const glue = await readFile(join(dist, "ssh.js"), "utf8");
if (!glue.includes("export")) fail("ssh.js has no exports");

const min = await readFile(join(dist, "ssh-rs.min.js"), "utf8").catch(() => null);
if (min) {
	if (!min.includes("connectSshRust")) fail("ssh-rs.min.js is missing connectSshRust");
	if (/\bfrom\s*["'][^./]/.test(min)) fail("ssh-rs.min.js still has a bare import");
} else {
	console.warn("check-dist: ssh-rs.min.js is absent; esbuild was not available");
}

console.log(
	`check-dist: ${pkg.name}@${pkg.version}, wasm ${wasm.length} bytes, available compressed artifacts match`,
);
