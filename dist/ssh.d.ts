/* tslint:disable */
/* eslint-disable */

/**
 * One browser SSH client. Create a transport with
 * [`SshClient::create_transport`], then connect with [`SshClient::connect`].
 */
export class SshClient {
    free(): void;
    [Symbol.dispose](): void;
    /**
     * Connect, authenticate, then open a PTY + shell, or an exec channel
     * when `command` is non-empty.
     *
     * Option keys and defaults:
     *
     * | Key | Required / default | Meaning |
     * | --- | --- | --- |
     * | `username` | required | remote account |
     * | `password` | optional, `""` | password or keyboard-interactive password |
     * | `privateKey` | optional, `""` | OpenSSH/PEM private key |
     * | `privateKeyPassphrase` | optional, `""` | passphrase for `privateKey` |
     * | `command` | optional, `""` | non-empty opens an exec channel instead of PTY + shell |
     * | `cols` | optional, `80` | PTY columns; non-positive uses 80 |
     * | `rows` | optional, `24` | PTY rows; non-positive uses 24 |
     * | `onHostKey` | optional callback; low-level default rejects | `(fp, algorithm) => bool \| Promise<bool>` |
     * | `onData` | optional callback | PTY/exec stdout; absent discards output |
     * | `onStderr` | optional callback | exec stderr (ext 1); absent folds into `onData`; PTY output stays merged on `onData` |
     * | `onError` | optional, absent | channel/transport errors |
     * | `onDone` | optional, absent | channel closed, at most once, with `{ code, signal }` |
     *
     * `onHostKey` may decide synchronously or return a Promise (for a trust
     * dialog). Either way `false` rejects the server key and makes this call
     * fail with russh's `Unknown server key` (the JS bridge normalizes it to
     * `host key rejected`). The rejected connection is unusable; the caller
     * must open a new transport and retry.
     *
     * `onDone` receives `{ code, signal }`: `code` is the server-reported
     * exit status or `null`, `signal` the exit signal name or `null`.
     *
     * Resolves to `{ read(bytes): bool, resize(rows, cols): void, eof(): void, close(): void }`.
     * `read` accepts a `Uint8Array` and returns `false` when the 64-entry
     * stdin queue is full or the channel is closing. A single writer task
     * serializes stdin, resize, eof and close; `eof` half-closes stdin
     * without closing the channel, and close sends EOF before Close.
     *
     * # Errors
     *
     * Fails without `create_transport`, without credentials, on
     * authentication/host-key rejection, or when the PTY/shell request fails.
     */
    connect(opts: object): Promise<object>;
    /**
     * Bind a JS transport: `{ write(data): boolean, close?(): void }`.
     *
     * Returns `{ push(bytes): bool, closeTransport(): void }`.
     *
     * `write` is called by russh with outbound SSH bytes. It must accept or
     * synchronously enqueue the complete buffer and return `false` (or throw)
     * when the transport cannot accept it; promises are not awaited here.
     * `push` returns `false` once the transport is closed or the 4 MiB
     * inbound buffer would overflow. Overflow is fatal: the transport is
     * closed and the SSH session fails rather than losing bytes.
     * `closeTransport` marks the transport closed, wakes a pending read, and
     * invokes the optional JS `close` callback at most once.
     *
     * # Errors
     *
     * Fails when the object has no callable `write` property.
     */
    create_transport(conn: object): object;
    /**
     * Create an unbound client. Call `create_transport` before `connect`.
     */
    constructor();
}

export type InitInput = RequestInfo | URL | Response | BufferSource | WebAssembly.Module;

export interface InitOutput {
    readonly memory: WebAssembly.Memory;
    readonly __wbg_sshclient_free: (a: number, b: number) => void;
    readonly sshclient_connect: (a: number, b: any) => any;
    readonly sshclient_create_transport: (a: number, b: any) => [number, number, number];
    readonly sshclient_new: () => number;
    readonly ring_core_0_17_14__bn_mul_mont: (a: number, b: number, c: number, d: number, e: number, f: number) => void;
    readonly wasm_bindgen_e338fe062d2237ca___convert__closures_____invoke___wasm_bindgen_e338fe062d2237ca___JsValue__core_ed718c3d60ebd546___result__Result_____wasm_bindgen_e338fe062d2237ca___JsError___true_: (a: number, b: number, c: any) => [number, number];
    readonly wasm_bindgen_e338fe062d2237ca___convert__closures_____invoke___js_sys_3d48bcb1fd4b9e40___Function_fn_wasm_bindgen_e338fe062d2237ca___JsValue_____wasm_bindgen_e338fe062d2237ca___sys__Undefined___js_sys_3d48bcb1fd4b9e40___Function_fn_wasm_bindgen_e338fe062d2237ca___JsValue_____wasm_bindgen_e338fe062d2237ca___sys__Undefined_______true_: (a: number, b: number, c: number, d: number) => void;
    readonly wasm_bindgen_e338fe062d2237ca___convert__closures_____invoke___js_sys_3d48bcb1fd4b9e40___Function_fn_wasm_bindgen_e338fe062d2237ca___JsValue_____wasm_bindgen_e338fe062d2237ca___sys__Undefined___js_sys_3d48bcb1fd4b9e40___Function_fn_wasm_bindgen_e338fe062d2237ca___JsValue_____wasm_bindgen_e338fe062d2237ca___sys__Undefined_______true__7: (a: number, b: number, c: any, d: any) => void;
    readonly wasm_bindgen_e338fe062d2237ca___convert__closures_____invoke___js_sys_3d48bcb1fd4b9e40___Uint8Array__bool__true_: (a: number, b: number, c: any) => number;
    readonly wasm_bindgen_e338fe062d2237ca___convert__closures_____invoke_______true_: (a: number, b: number) => void;
    readonly __wbindgen_malloc: (a: number, b: number) => number;
    readonly __wbindgen_realloc: (a: number, b: number, c: number, d: number) => number;
    readonly __wbindgen_exn_store: (a: number) => void;
    readonly __externref_table_alloc: () => number;
    readonly __wbindgen_externrefs: WebAssembly.Table;
    readonly __wbindgen_destroy_closure: (a: number, b: number) => void;
    readonly __externref_table_dealloc: (a: number) => void;
    readonly __wbindgen_start: () => void;
}

export type SyncInitInput = BufferSource | WebAssembly.Module;

/**
 * Instantiates the given `module`, which can either be bytes or
 * a precompiled `WebAssembly.Module`.
 *
 * @param {{ module: SyncInitInput }} module - Passing `SyncInitInput` directly is deprecated.
 *
 * @returns {InitOutput}
 */
export function initSync(module: { module: SyncInitInput } | SyncInitInput): InitOutput;

/**
 * If `module_or_path` is {RequestInfo} or {URL}, makes a request and
 * for everything else, calls `WebAssembly.instantiate` directly.
 *
 * @param {{ module_or_path: InitInput | Promise<InitInput> }} module_or_path - Passing `InitInput` directly is deprecated.
 *
 * @returns {Promise<InitOutput>}
 */
export default function __wbg_init (module_or_path?: { module_or_path: InitInput | Promise<InitInput> } | InitInput | Promise<InitInput>): Promise<InitOutput>;
