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
     * Connect, authenticate, open a PTY + shell.
     *
     * Option keys:
     *
     * | Key | Type | Meaning |
     * | --- | --- | --- |
     * | `username` | string | remote account |
     * | `password` | string | password or keyboard-interactive password |
     * | `privateKey` | string | OpenSSH/PEM private key |
     * | `privateKeyPassphrase` | string | optional key passphrase |
     * | `cols`, `rows` | number | initial PTY size (default 80×24) |
     * | `onHostKey` | `(fp) => boolean` | synchronous host-key decision |
     * | `onData` | `(bytes) => void` | PTY output |
     * | `onError` | `(message) => void` | channel/transport errors |
     * | `onDone` | `() => void` | channel closed |
     *
     * `onHostKey` must return synchronously: returning `false` rejects the
     * server key and makes this call fail with russh's `Unknown server key`
     * (the JS bridge normalizes it to `host key rejected`). The rejected
     * connection is unusable; the caller must open a new transport and retry.
     *
     * Resolves to `{ read(s): bool, resize(rows, cols): void, close(): void }`.
     * `read` returns `false` when the 64-entry stdin queue is full.
     *
     * # Errors
     *
     * Fails without `create_transport`, without credentials, on
     * authentication/host-key rejection, or when the PTY/shell request fails.
     */
    connect(opts: object): Promise<object>;
    /**
     * Bind a JS transport: `{ write(data): void, close?(): void }`.
     *
     * Returns `{ push(bytes): bool, closeTransport(): void }`.
     *
     * `write` is called by russh with outbound SSH bytes and must return
     * `false` (or throw) to signal a failed transport. `push` returns `false`
     * when the transport is closed or the 4 MiB inbound buffer would
     * overflow; the caller may drop those bytes, after which the SSH session
     * will fail. `closeTransport` marks the transport closed, wakes a pending
     * read, and invokes the optional JS `close` callback.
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
    readonly wasm_bindgen_e338fe062d2237ca___convert__closures_____invoke___alloc_508e33bd5656020b___string__String__bool__true_: (a: number, b: number, c: number, d: number) => number;
    readonly wasm_bindgen_e338fe062d2237ca___convert__closures_____invoke___wasm_bindgen_e338fe062d2237ca___JsValue__core_ed718c3d60ebd546___result__Result_____wasm_bindgen_e338fe062d2237ca___JsError___true_: (a: number, b: number, c: any) => [number, number];
    readonly wasm_bindgen_e338fe062d2237ca___convert__closures_____invoke___js_sys_3d48bcb1fd4b9e40___Function_fn_wasm_bindgen_e338fe062d2237ca___JsValue_____wasm_bindgen_e338fe062d2237ca___sys__Undefined___js_sys_3d48bcb1fd4b9e40___Function_fn_wasm_bindgen_e338fe062d2237ca___JsValue_____wasm_bindgen_e338fe062d2237ca___sys__Undefined_______true_: (a: number, b: number, c: number, d: number) => void;
    readonly wasm_bindgen_e338fe062d2237ca___convert__closures_____invoke___js_sys_3d48bcb1fd4b9e40___Function_fn_wasm_bindgen_e338fe062d2237ca___JsValue_____wasm_bindgen_e338fe062d2237ca___sys__Undefined___js_sys_3d48bcb1fd4b9e40___Function_fn_wasm_bindgen_e338fe062d2237ca___JsValue_____wasm_bindgen_e338fe062d2237ca___sys__Undefined_______true__8: (a: number, b: number, c: any, d: any) => void;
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
