#!/bin/sh
# SPDX-License-Identifier: MIT
# Copyright (C) 2026 ssh-rs contributors
#
# Build the Rust SSH engine for the browser: cargo -> wasm-bindgen, then
# pre-compress the wasm for the demo server. Zig supplies the C toolchain
# (ring), because the wasm32-unknown-unknown target has no libc.
#
# Outputs packages/ssh-rs/dist/{ssh.js,ssh_bg.wasm,*.br,*.gz}.

set -eu

here=$(CDPATH= cd -- "$(dirname -- "$0")" && pwd)
cd "$here"

die() {
	echo "error: $*" >&2
	exit 1
}

command -v cargo >/dev/null 2>&1 || die "cargo not found (install Rust)"

wasm_bindgen=${WASM_BINDGEN:-}
if [ -z "$wasm_bindgen" ]; then
	if command -v wasm-bindgen >/dev/null 2>&1; then
		wasm_bindgen=$(command -v wasm-bindgen)
	elif [ -x "$HOME/.cargo/bin/wasm-bindgen" ]; then
		wasm_bindgen="$HOME/.cargo/bin/wasm-bindgen"
	else
		die "wasm-bindgen not found (cargo install wasm-bindgen-cli --version 0.2.126)"
	fi
fi

zig=${ZIG:-}
if [ -z "$zig" ]; then
	zig=$(command -v zig || true)
fi
[ -n "$zig" ] || die "zig not found (set ZIG=/path/to/zig)"

tmp=$(mktemp -d)
trap 'rm -rf "$tmp"' EXIT INT TERM

# cargo-cc passes --target=wasm32-unknown-unknown, which Zig does not know.
# The wrappers drop it and select Zig's freestanding wasm target instead.
cat >"$tmp/zigcc" <<EOF
#!/bin/bash
args=()
for a in "\$@"; do
	[ "\$a" = "--target=wasm32-unknown-unknown" ] && continue
	args+=("\$a")
done
exec "$zig" cc -target wasm32-freestanding "\${args[@]}"
EOF
cat >"$tmp/zigar" <<EOF
#!/bin/sh
exec "$zig" ar "\$@"
EOF
chmod +x "$tmp/zigcc" "$tmp/zigar"

echo "building ssh wasm (cargo + zig)"
(
	cd "$here/rust"
	CC_wasm32_unknown_unknown="$tmp/zigcc" \
		AR_wasm32_unknown_unknown="$tmp/zigar" \
		ZIG_GLOBAL_CACHE_DIR="$tmp/zig-global" \
		ZIG_LOCAL_CACHE_DIR="$tmp/zig-local" \
		cargo build --locked --target wasm32-unknown-unknown --release
)

mkdir -p "$here/dist"
"$wasm_bindgen" --out-name ssh --target web --out-dir "$here/dist" \
	"$here/rust/target/wasm32-unknown-unknown/release/ssh.wasm"

wasm="$here/dist/ssh_bg.wasm"

# wasm-opt shrinks the engine by ~40% (Binaryen). Optional: if it is not
# installed the build keeps the larger, unoptimized wasm.
if command -v wasm-opt >/dev/null 2>&1; then
	wasm-opt -Oz "$wasm" -o "$wasm"
fi

rm -f "$wasm.br" "$wasm.gz"
if command -v brotli >/dev/null 2>&1; then
	brotli -q 11 -f -o "$wasm.br" "$wasm"
fi
if command -v gzip >/dev/null 2>&1; then
	# -n keeps the timestamp and filename out of the gzip header so the
	# published artifact is reproducible.
	gzip -9 -n -c "$wasm" >"$wasm.gz"
fi

# Minified single-file ESM bundle for direct browser use. import.meta.url must
# stay live so ssh_bg.wasm resolves next to this file. Skipped without esbuild.
if command -v esbuild >/dev/null 2>&1; then
	esbuild "$here/src/index.mjs" --bundle --minify --format=esm \
		--platform=browser --target=es2022 \
		--outfile="$here/dist/ssh-rs.min.js" --sourcemap >/dev/null
fi

size=$(wc -c <"$wasm" | tr -d ' ')
printf 'ssh_bg.wasm: %s bytes' "$size"
[ -f "$wasm.br" ] && printf ', brotli %s bytes' "$(wc -c <"$wasm.br" | tr -d ' ')"
[ -f "$wasm.gz" ] && printf ', gzip %s bytes' "$(wc -c <"$wasm.gz" | tr -d ' ')"
[ -f "$here/dist/ssh-rs.min.js" ] && printf '; ssh-rs.min.js %s bytes' "$(wc -c <"$here/dist/ssh-rs.min.js" | tr -d ' ')"
printf '\n'
