// SPDX-License-Identifier: MIT
// Copyright (C) 2026 ssh-rs contributors
//!
//! SSH engine for the browser.
//!
//! JavaScript owns the transport (a Tailscale TCP stream carries bytes); Rust
//! owns SSH via `russh`. The JS stream is adapted to tokio's
//! `AsyncRead`/`AsyncWrite`, so partial reads keep byte order and each client
//! is an independent instance.
//!
//! The wasm-bindgen API is two-phase:
//!
//! 1. [`SshClient::create_transport`] binds the JS byte transport and returns
//!    `push`/`closeTransport` closures.
//! 2. [`SshClient::connect`] runs the SSH handshake, authentication, PTY and
//!    shell channel, and returns `read`/`resize`/`close` closures.
//!
//! Inbound bytes must be pushed while [`SshClient::connect`] is still awaiting
//! the handshake; the JS bridge installs `tcp.onTcpData` before calling it.

use std::cell::RefCell;
use std::collections::{HashMap, VecDeque};
use std::io;
use std::pin::Pin;
use std::sync::{Arc, Mutex};
use std::task::{Context, Poll, Waker};

use base64::engine::general_purpose::STANDARD_NO_PAD as B64;
use base64::Engine as _;
use js_sys::Uint8Array;
use russh::client::{self, AuthResult, Handle, Handler, KeyboardInteractiveAuthResponse};
use russh::keys::{self, PrivateKeyWithHashAlg, PublicKeyBase64, PublicKeyOrCertificate};
use russh::{Channel, ChannelMsg, MethodKind, Sig};
use sha2::{Digest, Sha256};
use tokio::io::{AsyncRead, AsyncWrite, ReadBuf};
use tokio::sync::mpsc;
use wasm_bindgen::prelude::*;
use wasm_bindgen::JsCast;
use wasm_bindgen_futures::{spawn_local, JsFuture};

#[global_allocator]
static ALLOC: lol_alloc::LockedAllocator<lol_alloc::FreeListAllocator> =
    lol_alloc::LockedAllocator::new(lol_alloc::FreeListAllocator::new());

/// Compile-time debug tracing, gated on `SSH_RS_DEBUG` at build time so the
/// release wasm carries no logging code or string literals. Enable with
/// `SSH_RS_DEBUG=1 npm run build`.
macro_rules! debug_log {
    ($($arg:tt)*) => {
        if option_env!("SSH_RS_DEBUG").is_some() {
            web_sys::console::log_1(&wasm_bindgen::JsValue::from_str(&format!($($arg)*)));
        }
    };
}

const MAX_READ_BUFFER: usize = 4 << 20;

type Result<T> = std::result::Result<T, JsError>;

// ---------------------------------------------------------------------------
// JS <-> tokio stream
// ---------------------------------------------------------------------------

/// Ordered inbound chunks plus teardown state. This type deliberately contains
/// no JS handles, so `JsTransport` is `Send` without an unsafe impl.
struct TransportState {
    queue: VecDeque<Vec<u8>>,
    queued: usize,
    waker: Option<Waker>,
    closed: bool,
    failure: Option<String>,
    close_notified: bool,
}

struct TransportCallbacks {
    write: js_sys::Function,
    close: Option<js_sys::Function>,
}

#[derive(Default)]
struct CallbackTable {
    next_id: u64,
    entries: HashMap<u64, TransportCallbacks>,
}

thread_local! {
    static TRANSPORT_CALLBACKS: RefCell<CallbackTable> = RefCell::new(CallbackTable::default());
}

/// Shared state for the JS side (`push`/`closeTransport`) and the tokio
/// adapter. The mutex only protects short, non-awaiting critical sections;
/// JS callbacks are looked up through a thread-local registry.
struct SharedTransport {
    callbacks: u64,
    state: Mutex<TransportState>,
}

/// Adapts the JS byte stream to tokio's AsyncRead/AsyncWrite. The JS side
/// calls `push`/`push_closed`; russh awaits reads and calls `write`.
struct JsTransport {
    shared: Arc<SharedTransport>,
}

impl Unpin for JsTransport {}

impl AsyncRead for JsTransport {
    fn poll_read(
        self: Pin<&mut Self>,
        cx: &mut Context<'_>,
        buf: &mut ReadBuf<'_>,
    ) -> Poll<io::Result<()>> {
        let mut st = self.shared.state.lock().unwrap();
        if let Some(failure) = st.failure.as_deref() {
            return Poll::Ready(Err(io::Error::new(
                io::ErrorKind::Other,
                failure.to_string(),
            )));
        }
        if !st.queue.is_empty() {
            while buf.remaining() > 0 {
                let Some(chunk) = st.queue.pop_front() else {
                    break;
                };
                let n = chunk.len().min(buf.remaining());
                buf.put_slice(&chunk[..n]);
                st.queued -= n;
                if n < chunk.len() {
                    st.queue.push_front(chunk[n..].to_vec());
                }
            }
            return Poll::Ready(Ok(()));
        }
        if st.closed {
            return Poll::Ready(Ok(())); // EOF
        }
        st.waker = Some(cx.waker().clone());
        Poll::Pending
    }
}

impl AsyncWrite for JsTransport {
    fn poll_write(
        self: Pin<&mut Self>,
        _cx: &mut Context<'_>,
        buf: &[u8],
    ) -> Poll<io::Result<usize>> {
        {
            let st = self.shared.state.lock().unwrap();
            if st.closed {
                return Poll::Ready(Err(io::Error::new(io::ErrorKind::BrokenPipe, "closed")));
            }
        }
        match call_transport_write(self.shared.callbacks, buf) {
            Ok(()) => Poll::Ready(Ok(buf.len())),
            Err(message) => Poll::Ready(Err(io::Error::new(io::ErrorKind::Other, message))),
        }
    }

    fn poll_flush(self: Pin<&mut Self>, _cx: &mut Context<'_>) -> Poll<io::Result<()>> {
        Poll::Ready(Ok(()))
    }

    fn poll_shutdown(self: Pin<&mut Self>, _cx: &mut Context<'_>) -> Poll<io::Result<()>> {
        self.shared.close(None);
        Poll::Ready(Ok(()))
    }
}

impl SharedTransport {
    /// Append inbound bytes. An overflow is a fatal stream error, not a
    /// droppable warning: the queue is marked failed and the JS transport is
    /// closed so the SSH session cannot continue with missing bytes.
    fn push(&self, bytes: &[u8]) -> bool {
        let overflowed = {
            let mut st = self.state.lock().unwrap();
            if st.closed {
                return false;
            }
            if st.queued + bytes.len() > MAX_READ_BUFFER {
                st.failure = Some("inbound transport buffer overflow".to_string());
                st.closed = true;
                if let Some(w) = st.waker.take() {
                    w.wake();
                }
                true
            } else {
                if !bytes.is_empty() {
                    st.queue.push_back(bytes.to_vec());
                    st.queued += bytes.len();
                }
                if let Some(w) = st.waker.take() {
                    w.wake();
                }
                false
            }
        };
        if overflowed {
            self.close(Some("inbound transport buffer overflow".to_string()));
        }
        !overflowed
    }

    /// Mark the transport closed, wake a pending read, and invoke the JS close
    /// callback at most once.
    fn close(&self, failure: Option<String>) {
        let should_notify = {
            let mut st = self.state.lock().unwrap();
            if !st.closed {
                st.closed = true;
                if st.failure.is_none() {
                    st.failure = failure;
                }
                if let Some(w) = st.waker.take() {
                    w.wake();
                }
            }
            if st.close_notified {
                false
            } else {
                st.close_notified = true;
                true
            }
        };
        if should_notify {
            call_transport_close(self.callbacks);
        }
    }
}

impl Drop for SharedTransport {
    fn drop(&mut self) {
        TRANSPORT_CALLBACKS.with(|callbacks| {
            callbacks.borrow_mut().entries.remove(&self.callbacks);
        });
    }
}

fn register_transport_callbacks(write: js_sys::Function, close: Option<js_sys::Function>) -> u64 {
    TRANSPORT_CALLBACKS.with(|callbacks| {
        let mut callbacks = callbacks.borrow_mut();
        callbacks.next_id = callbacks.next_id.wrapping_add(1).max(1);
        let id = callbacks.next_id;
        callbacks
            .entries
            .insert(id, TransportCallbacks { write, close });
        id
    })
}

fn call_transport_write(id: u64, bytes: &[u8]) -> std::result::Result<(), String> {
    let write = TRANSPORT_CALLBACKS
        .with(|callbacks| {
            callbacks
                .borrow()
                .entries
                .get(&id)
                .map(|cb| cb.write.clone())
        })
        .ok_or_else(|| "transport callbacks were released".to_string())?;
    let arr = Uint8Array::from(bytes);
    match write.call1(&JsValue::NULL, &arr.into()) {
        Ok(value) if is_thenable(&value) => {
            Err("transport write must enqueue synchronously and return a boolean".to_string())
        }
        Ok(value) if value.as_bool() == Some(false) => Err("transport write failed".to_string()),
        Ok(_) => Ok(()),
        Err(error) => Err(format!("transport write: {}", js_error(&error))),
    }
}

fn is_thenable(value: &JsValue) -> bool {
    value.is_object()
        && js_sys::Reflect::get(value, &JsValue::from_str("then"))
            .ok()
            .is_some_and(|then| then.is_function())
}

fn call_transport_close(id: u64) {
    let close = TRANSPORT_CALLBACKS.with(|callbacks| {
        callbacks
            .borrow()
            .entries
            .get(&id)
            .and_then(|cb| cb.close.clone())
    });
    if let Some(close) = close {
        let _ = close.call0(&JsValue::NULL);
    }
}

// ---------------------------------------------------------------------------
// russh handler
// ---------------------------------------------------------------------------

/// russh client handler: host-key verification plus exec exit status, both
/// surfaced out of band (not as channel messages).
struct SshHandler {
    on_host_key: Option<js_sys::Function>,
    exit: Arc<Mutex<ExitInfo>>,
}

/// Marks a future `Send` for `Handler::check_server_key`, whose signature
/// requires `+ Send` even though `JsFuture` is single-threaded (`Rc` inside).
///
/// Safety: this crate only compiles for single-threaded
/// `wasm32-unknown-unknown`, where russh-util spawns the session with
/// `spawn_local` and never moves a future across threads. The wrapper must
/// never be used on a multi-threaded target.
struct AssertSend<F>(F);

unsafe impl<F> Send for AssertSend<F> {}

impl<F: std::future::Future> std::future::Future for AssertSend<F> {
    type Output = F::Output;

    fn poll(self: Pin<&mut Self>, cx: &mut Context<'_>) -> Poll<Self::Output> {
        // SAFETY: the wrapper is structural: pinning `self` pins `self.0`,
        // and the field is never moved out.
        let inner = unsafe { self.map_unchecked_mut(|wrapper| &mut wrapper.0) };
        inner.poll(cx)
    }
}

impl Handler for SshHandler {
    type Error = russh::Error;

    fn check_server_key(
        &mut self,
        server_public_key: &PublicKeyOrCertificate,
    ) -> impl std::future::Future<Output = std::result::Result<bool, Self::Error>> + Send {
        // The callback may return a boolean synchronously or a Promise that
        // resolves to one (for a trust dialog). russh drives the session on
        // the single wasm thread through russh-util's local spawn, so
        // awaiting a JsFuture here neither deadlocks nor requires Send.
        let (fp, algorithm) = host_key_info(server_public_key);
        let result = self.on_host_key.as_ref().map(|cb| {
            cb.call2(
                &JsValue::NULL,
                &JsValue::from_str(&fp),
                &JsValue::from_str(&algorithm),
            )
        });
        AssertSend(async move {
            let accepted = match result {
                Some(Ok(value)) if is_thenable(&value) => {
                    let promise = js_sys::Promise::resolve(&value);
                    match JsFuture::from(promise).await {
                        Ok(value) => value.as_bool().unwrap_or(false),
                        Err(_) => false,
                    }
                }
                Some(Ok(value)) => value.as_bool().unwrap_or(false),
                _ => false,
            };
            Ok(accepted)
        })
    }

    fn exit_status(
        &mut self,
        _channel: russh::ChannelId,
        exit_status: u32,
        _session: &mut client::Session,
    ) -> impl std::future::Future<Output = std::result::Result<(), Self::Error>> + Send {
        debug_log!("ssh-rs: exit-status {exit_status}");
        self.exit.lock().unwrap().status = Some(exit_status);
        async { Ok(()) }
    }

    fn exit_signal(
        &mut self,
        _channel: russh::ChannelId,
        signal_name: Sig,
        _core_dumped: bool,
        _error_message: &str,
        _lang_tag: &str,
        _session: &mut client::Session,
    ) -> impl std::future::Future<Output = std::result::Result<(), Self::Error>> + Send {
        debug_log!("ssh-rs: exit-signal {signal_name:?}");
        self.exit.lock().unwrap().signal = Some(SigName::from_sig(&signal_name));
        async { Ok(()) }
    }
}

/// OpenSSH-compatible fingerprint plus the full algorithm name.
fn host_key_info(key: &PublicKeyOrCertificate) -> (String, String) {
    let bytes = key.public_key().public_key_bytes();
    let digest = Sha256::digest(&bytes);
    // Match Go's RawStdEncoding (no '=' padding) and OpenSSH's key type string.
    let encoded = B64.encode(digest);
    let algo = key.public_key().algorithm().to_string();
    let key_type = algo.split_once('-').map(|(_, rest)| rest).unwrap_or(&algo);
    (format!("SHA256:{} {}", encoded, key_type), algo)
}

// ---------------------------------------------------------------------------
// JS API
// ---------------------------------------------------------------------------

fn js_error(e: &JsValue) -> String {
    e.as_string()
        .or_else(|| e.dyn_ref::<js_sys::Error>().map(|e| e.message().into()))
        .unwrap_or_else(|| format!("{:?}", e))
}

fn get_string(opts: &js_sys::Object, key: &str) -> String {
    js_sys::Reflect::get(opts, &JsValue::from_str(key))
        .ok()
        .and_then(|v| v.as_string())
        .unwrap_or_default()
}

fn get_u32(opts: &js_sys::Object, key: &str, default: u32) -> u32 {
    js_sys::Reflect::get(opts, &JsValue::from_str(key))
        .ok()
        .and_then(|v| v.as_f64())
        .map(|n| n as u32)
        .filter(|n| *n > 0)
        .unwrap_or(default)
}

fn get_fn(opts: &js_sys::Object, key: &str) -> Option<js_sys::Function> {
    js_sys::Reflect::get(opts, &JsValue::from_str(key))
        .ok()
        .and_then(|v| v.dyn_into::<js_sys::Function>().ok())
}

/// Emit a data chunk and return a Promise when the JS callback returned one
/// (a backpressure signal). The reader loop awaits it before pulling the next
/// channel message, so a slow consumer pauses the channel read and lets SSH
/// flow control push back on the server. A non-Promise return applies no
/// backpressure and resolves immediately.
fn emit_flow(fn_opt: &Option<js_sys::Function>, bytes: &[u8]) -> Option<js_sys::Promise> {
    let f = fn_opt.as_ref()?;
    let arr = Uint8Array::from(bytes);
    match f.call1(&JsValue::NULL, &arr.into()) {
        Ok(value) if is_thenable(&value) => Some(js_sys::Promise::resolve(&value)),
        _ => None,
    }
}

fn emit_str(fn_opt: &Option<js_sys::Function>, message: &str) {
    if let Some(f) = fn_opt {
        let _ = f.call1(&JsValue::NULL, &JsValue::from_str(message));
    }
}

/// A short label for a channel message, for build-gated debug tracing. The
/// data payloads are never formatted, so a debug build does not dump PTY
/// bytes to the console.
fn channel_msg_name(msg: &Option<ChannelMsg>) -> String {
    match msg {
        Some(ChannelMsg::Data { data }) => format!("Data({}B)", data.len()),
        Some(ChannelMsg::ExtendedData { data, ext }) => {
            format!("ExtendedData(ext={ext}, {}B)", data.len())
        }
        Some(ChannelMsg::ExitStatus { exit_status }) => format!("ExitStatus({exit_status})"),
        Some(ChannelMsg::ExitSignal { signal_name, .. }) => format!("ExitSignal({signal_name:?})"),
        Some(ChannelMsg::Eof) => "Eof".to_string(),
        Some(ChannelMsg::Close) => "Close".to_string(),
        Some(ChannelMsg::WindowAdjusted { new_size }) => format!("WindowAdjusted({new_size})"),
        Some(ChannelMsg::Success) => "Success".to_string(),
        Some(ChannelMsg::Failure) => "Failure".to_string(),
        Some(_) => "Other".to_string(),
        None => "None".to_string(),
    }
}

enum WriterCommand {
    Resize { rows: u32, cols: u32 },
    Close,
}

/// Stdin stream payload, in order with the EOF that can follow it. Data and
/// EOF share one FIFO so a queued write is always flushed before the EOF.
enum StdinMsg {
    Data(Vec<u8>),
    Eof,
}

/// Server-reported termination for an exec/shell channel.
#[derive(Clone, Copy, Default)]
struct ExitInfo {
    status: Option<u32>,
    signal: Option<SigName>,
}

/// A signal name that is cheap to copy and compare; `Custom` names are rare
/// enough that only the first 32 bytes are kept.
#[derive(Clone, Copy)]
struct SigName([u8; 32], u8);

impl SigName {
    fn from_sig(sig: &Sig) -> SigName {
        // russh keeps Sig::name() private, so the variant table is spelled
        // out here; a Debug fallback would leak the `Custom("...")` wrapper.
        let name = match sig {
            Sig::ABRT => "ABRT",
            Sig::ALRM => "ALRM",
            Sig::FPE => "FPE",
            Sig::HUP => "HUP",
            Sig::ILL => "ILL",
            Sig::INT => "INT",
            Sig::KILL => "KILL",
            Sig::PIPE => "PIPE",
            Sig::QUIT => "QUIT",
            Sig::SEGV => "SEGV",
            Sig::TERM => "TERM",
            Sig::USR1 => "USR1",
            Sig::Custom(name) => name.as_str(),
        };
        let mut bytes = [0u8; 32];
        let len = name.len().min(32);
        bytes[..len].copy_from_slice(&name.as_bytes()[..len]);
        SigName(bytes, len as u8)
    }

    fn as_str(&self) -> &str {
        std::str::from_utf8(&self.0[..self.1 as usize]).unwrap_or("")
    }
}

impl ExitInfo {
    fn into_js(self) -> JsValue {
        let info = js_sys::Object::new();
        let code = match self.status {
            Some(status) => JsValue::from_f64(f64::from(status)),
            None => JsValue::NULL,
        };
        let signal = match self.signal {
            Some(name) => JsValue::from_str(name.as_str()),
            None => JsValue::NULL,
        };
        let _ = js_sys::Reflect::set(&info, &JsValue::from_str("code"), &code);
        let _ = js_sys::Reflect::set(&info, &JsValue::from_str("signal"), &signal);
        info.into()
    }
}

struct Completion {
    finished: bool,
    on_done: Option<js_sys::Function>,
    on_error: Option<js_sys::Function>,
}

/// Emit `onError` (when present) and `onDone` at most once across the reader
/// and writer tasks. `onDone` receives `{ code, signal }`: `code` is the
/// exit status or null, `signal` the server signal name or null. The exit
/// info is read out of the shared cell that the russh handler fills in,
/// because russh reports exit status out of band (Handler callbacks), not as
/// channel messages.
fn finish_session(
    completion: &Arc<Mutex<Completion>>,
    exit: &Arc<Mutex<ExitInfo>>,
    error: Option<String>,
) {
    let (on_error, on_done, exit_info) = {
        let mut completion = completion.lock().unwrap();
        if completion.finished {
            return;
        }
        completion.finished = true;
        (
            if error.is_some() {
                completion.on_error.take()
            } else {
                None
            },
            completion.on_done.take(),
            *exit.lock().unwrap(),
        )
    };
    if let Some(message) = error {
        emit_str(&on_error, &message);
    }
    if let Some(done) = on_done {
        let _ = done.call1(&JsValue::NULL, &exit_info.into_js());
    }
}

#[wasm_bindgen]
/// One browser SSH client. Create a transport with
/// [`SshClient::create_transport`], then connect with [`SshClient::connect`].
pub struct SshClient {
    shared: Option<Arc<SharedTransport>>,
}

#[wasm_bindgen]
impl SshClient {
    /// Create an unbound client. Call `create_transport` before `connect`.
    #[wasm_bindgen(constructor)]
    pub fn new() -> SshClient {
        SshClient { shared: None }
    }

    /// Bind a JS transport: `{ write(data): boolean, close?(): void }`.
    ///
    /// Returns `{ push(bytes): bool, closeTransport(): void }`.
    ///
    /// `write` is called by russh with outbound SSH bytes. It must accept or
    /// synchronously enqueue the complete buffer and return `false` (or throw)
    /// when the transport cannot accept it; promises are not awaited here.
    /// `push` returns `false` once the transport is closed or the 4 MiB
    /// inbound buffer would overflow. Overflow is fatal: the transport is
    /// closed and the SSH session fails rather than losing bytes.
    /// `closeTransport` marks the transport closed, wakes a pending read, and
    /// invokes the optional JS `close` callback at most once.
    ///
    /// # Errors
    ///
    /// Fails when the object has no callable `write` property.
    pub fn create_transport(&mut self, conn: js_sys::Object) -> Result<js_sys::Object> {
        let write = js_sys::Reflect::get(&conn, &JsValue::from_str("write"))
            .map_err(|_| JsError::new("transport has no write()"))?
            .dyn_into::<js_sys::Function>()
            .map_err(|_| JsError::new("transport has no write()"))?;
        let close = js_sys::Reflect::get(&conn, &JsValue::from_str("close"))
            .ok()
            .and_then(|v| v.dyn_into::<js_sys::Function>().ok());

        let callbacks = register_transport_callbacks(write, close);
        let shared = Arc::new(SharedTransport {
            callbacks,
            state: Mutex::new(TransportState {
                queue: VecDeque::new(),
                queued: 0,
                waker: None,
                closed: false,
                failure: None,
                close_notified: false,
            }),
        });
        self.shared = Some(shared.clone());

        let push = Closure::wrap(Box::new(move |data: Uint8Array| -> bool {
            let mut buf = vec![0u8; data.length() as usize];
            data.copy_to(&mut buf);
            shared.push(&buf)
        }) as Box<dyn FnMut(Uint8Array) -> bool>);

        let shared2 = self.shared.clone().unwrap();
        let close_transport = Closure::wrap(Box::new(move || {
            shared2.close(None);
        }) as Box<dyn FnMut()>);

        let api = js_sys::Object::new();
        let _ = js_sys::Reflect::set(&api, &JsValue::from_str("push"), &push.into_js_value());
        let _ = js_sys::Reflect::set(
            &api,
            &JsValue::from_str("closeTransport"),
            &close_transport.into_js_value(),
        );
        Ok(api)
    }

    /// Connect, authenticate, then open a PTY + shell, or an exec channel
    /// when `command` is non-empty.
    ///
    /// Option keys and defaults:
    ///
    /// | Key | Required / default | Meaning |
    /// | --- | --- | --- |
    /// | `username` | required | remote account |
    /// | `password` | optional, `""` | password or keyboard-interactive password |
    /// | `privateKey` | optional, `""` | OpenSSH/PEM private key |
    /// | `privateKeyPassphrase` | optional, `""` | passphrase for `privateKey` |
    /// | `command` | optional, `""` | non-empty opens an exec channel instead of PTY + shell |
    /// | `cols` | optional, `80` | PTY columns; non-positive uses 80 |
    /// | `rows` | optional, `24` | PTY rows; non-positive uses 24 |
    /// | `onHostKey` | optional callback; low-level default rejects | `(fp, algorithm) => bool \| Promise<bool>` |
    /// | `onData` | optional callback | PTY/exec stdout; absent discards output |
    /// | `onStderr` | optional callback | exec stderr (ext 1); absent folds into `onData`; PTY output stays merged on `onData` |
    /// | `onError` | optional, absent | channel/transport errors |
    /// | `onDone` | optional, absent | channel closed, at most once, with `{ code, signal }` |
    ///
    /// `onHostKey` may decide synchronously or return a Promise (for a trust
    /// dialog). Either way `false` rejects the server key and makes this call
    /// fail with russh's `Unknown server key` (the JS bridge normalizes it to
    /// `host key rejected`). The rejected connection is unusable; the caller
    /// must open a new transport and retry.
    ///
    /// `onDone` receives `{ code, signal }`: `code` is the server-reported
    /// exit status or `null`, `signal` the exit signal name or `null`.
    ///
    /// Resolves to `{ read(bytes): bool, resize(rows, cols): void, eof(): void, close(): void }`.
    /// `read` accepts a `Uint8Array` and returns `false` when the 64-entry
    /// stdin queue is full or the channel is closing. A single writer task
    /// serializes stdin, resize, eof and close; `eof` half-closes stdin
    /// without closing the channel, and close sends EOF before Close.
    ///
    /// # Errors
    ///
    /// Fails without `create_transport`, without credentials, on
    /// authentication/host-key rejection, or when the PTY/shell request fails.
    pub async fn connect(&self, opts: js_sys::Object) -> Result<js_sys::Object> {
        let shared = self
            .shared
            .clone()
            .ok_or_else(|| JsError::new("createTransport must be called before connect"))?;

        let username = get_string(&opts, "username");
        let password = get_string(&opts, "password");
        let private_key = get_string(&opts, "privateKey");
        let passphrase = get_string(&opts, "privateKeyPassphrase");
        let command = get_string(&opts, "command");
        let rows = get_u32(&opts, "rows", 24);
        let cols = get_u32(&opts, "cols", 80);
        let on_host_key = get_fn(&opts, "onHostKey");
        let on_data = get_fn(&opts, "onData");
        let on_stderr = get_fn(&opts, "onStderr");
        let on_error = get_fn(&opts, "onError");
        let on_done = get_fn(&opts, "onDone");

        if password.is_empty() && private_key.is_empty() {
            return Err(JsError::new(
                "no credentials: password or private key required",
            ));
        }

        let exit = Arc::new(Mutex::new(ExitInfo::default()));
        let config = Arc::new(client::Config::default());
        let handler = SshHandler {
            on_host_key,
            exit: exit.clone(),
        };
        let mut handle: Handle<SshHandler> =
            client::connect_stream(config, JsTransport { shared }, handler)
                .await
                .map_err(|e| JsError::new(&format!("ssh connect: {}", e)))?;

        let mut authenticated = false;
        if !password.is_empty() {
            let r = handle
                .authenticate_password(username.clone(), password.clone())
                .await
                .map_err(|e| JsError::new(&format!("auth password: {}", e)))?;
            let mut try_keyboard_interactive = false;
            match r {
                AuthResult::Success => authenticated = true,
                AuthResult::Failure {
                    remaining_methods, ..
                } => {
                    // Some servers keep the socket open after a wrong password
                    // and wait for another method. Only try keyboard-interactive
                    // when password authentication is no longer offered, so a
                    // plain password rejection fails immediately.
                    try_keyboard_interactive = remaining_methods
                        .contains(&MethodKind::KeyboardInteractive)
                        && !remaining_methods.contains(&MethodKind::Password);
                }
            }
            if !authenticated && try_keyboard_interactive {
                authenticated = keyboard_interactive(&mut handle, &username, &password).await?;
            }
        }
        if !authenticated && !private_key.is_empty() {
            let key = keys::decode_secret_key(
                &private_key,
                if passphrase.is_empty() {
                    None
                } else {
                    Some(&passphrase)
                },
            )
            .map_err(|e| JsError::new(&format!("private key: {}", e)))?;
            let key = PrivateKeyWithHashAlg::new(Arc::new(key), None);
            let r = handle
                .authenticate_publickey(username.clone(), key)
                .await
                .map_err(|e| JsError::new(&format!("auth publickey: {}", e)))?;
            authenticated = matches!(r, AuthResult::Success);
        }
        if !authenticated {
            return Err(JsError::new("authentication failed"));
        }

        let channel: Channel<russh::client::Msg> = handle
            .channel_open_session()
            .await
            .map_err(|e| JsError::new(&format!("open channel: {}", e)))?;
        if command.is_empty() {
            debug_log!("ssh-rs: request_pty + shell");
            channel
                .request_pty(true, "xterm-256color", cols, rows, 0, 0, &[])
                .await
                .map_err(|e| JsError::new(&format!("pty: {}", e)))?;
            channel
                .request_shell(true)
                .await
                .map_err(|e| JsError::new(&format!("shell: {}", e)))?;
        } else {
            debug_log!("ssh-rs: exec {:?}", command);
            channel
                .exec(true, command.as_bytes())
                .await
                .map_err(|e| JsError::new(&format!("exec: {}", e)))?;
        }

        // Split the channel and give the write half to one task. Data, resize
        // and close are ordered there, so no synchronous mutex is held across
        // an await and no two tasks race to write the channel.
        let (mut reader, writer) = channel.split();
        let (stdin_tx, mut stdin_rx) = mpsc::channel::<StdinMsg>(64);
        let (control_tx, mut control_rx) = mpsc::channel::<WriterCommand>(8);
        let closing = Arc::new(Mutex::new(false));
        let completion = Arc::new(Mutex::new(Completion {
            finished: false,
            on_done,
            on_error,
        }));

        let completion_writer = completion.clone();
        let exit_writer = exit.clone();
        spawn_local(async move {
            loop {
                tokio::select! {
                    biased;
                    command = control_rx.recv() => {
                        match command {
                            Some(WriterCommand::Resize { rows, cols }) => {
                                if let Err(error) = writer.window_change(cols, rows, 0, 0).await {
                                    finish_session(
                                        &completion_writer,
                                        &exit_writer,
                                        Some(format!("ssh resize: {}", error)),
                                    );
                                    return;
                                }
                            }
                            Some(WriterCommand::Close) | None => {
                                let _ = writer.eof().await;
                                let _ = writer.close().await;
                                finish_session(&completion_writer, &exit_writer, None);
                                return;
                            }
                        }
                    }
                    data = stdin_rx.recv() => {
                        match data {
                            Some(StdinMsg::Data(bytes)) => {
                                if let Err(error) = writer.data_bytes(bytes).await {
                                    finish_session(
                                        &completion_writer,
                                        &exit_writer,
                                        Some(format!("ssh stdin: {}", error)),
                                    );
                                    return;
                                }
                            }
                            Some(StdinMsg::Eof) => {
                                if let Err(error) = writer.eof().await {
                                    finish_session(
                                        &completion_writer,
                                        &exit_writer,
                                        Some(format!("ssh stdin eof: {}", error)),
                                    );
                                    return;
                                }
                            }
                            None => {
                                let _ = writer.eof().await;
                                let _ = writer.close().await;
                                finish_session(&completion_writer, &exit_writer, None);
                                return;
                            }
                        }
                    }
                }
            }
        });

        let completion_reader = completion.clone();
        let exit_reader = exit.clone();
        let control_reader = control_tx.clone();
        let on_data_reader = on_data.clone();
        let is_exec = !command.is_empty();
        spawn_local(async move {
            // An exec channel ends Data/ExitStatus/Eof/Close: the EOF only
            // marks the output streams finished, so it must not end the read
            // loop (the exit status would be missed). A PTY shell, however,
            // reports its end with EOF and the server keeps the channel open,
            // so EOF is the shell's terminal message. Only Close (or the
            // transport dropping, None) finishes an exec session.
            loop {
                if completion_reader.lock().unwrap().finished {
                    break;
                }
                let msg = reader.wait().await;
                debug_log!("ssh-rs: channel msg {}", channel_msg_name(&msg));
                // A data chunk may carry a JS backpressure Promise; awaiting it
                // before the next reader.wait() throttles the channel to the
                // consumer's pace. A rejected Promise is treated as a closed
                // consumer and does not fail the channel.
                let flow = match msg {
                    Some(ChannelMsg::Data { data }) => Some(emit_flow(&on_data_reader, &data)),
                    Some(ChannelMsg::ExtendedData { data, ext }) => {
                        // ext == 1 is SSH_EXTENDED_DATA_STDERR. On an exec
                        // channel it goes to `onStderr` (falling back to
                        // `onData`); on a PTY the streams are merged already,
                        // so everything stays on `onData`.
                        if is_exec && ext == 1 {
                            match &on_stderr {
                                Some(callback) => Some(emit_flow(&Some(callback.clone()), &data)),
                                None => Some(emit_flow(&on_data_reader, &data)),
                            }
                        } else {
                            Some(emit_flow(&on_data_reader, &data))
                        }
                    }
                    Some(ChannelMsg::Eof) if !is_exec => break,
                    Some(ChannelMsg::Close) | None => break,
                    _ => None,
                };
                if let Some(Some(promise)) = flow {
                    let _ = JsFuture::from(promise).await;
                }
            }
            debug_log!("ssh-rs: read loop ended, closing");
            let _ = control_reader.send(WriterCommand::Close).await;
            finish_session(&completion_reader, &exit_reader, None);
        });

        let closing_read = closing.clone();
        let stdin_read = stdin_tx.clone();
        let read = Closure::wrap(Box::new(move |data: Uint8Array| -> bool {
            if *closing_read.lock().unwrap() {
                return false;
            }
            let mut bytes = vec![0u8; data.length() as usize];
            data.copy_to(&mut bytes);
            stdin_read.try_send(StdinMsg::Data(bytes)).is_ok()
        }) as Box<dyn FnMut(Uint8Array) -> bool>);

        let closing_resize = closing.clone();
        let control_resize = control_tx.clone();
        let resize = Closure::wrap(Box::new(move |rows: u32, cols: u32| {
            if *closing_resize.lock().unwrap() {
                return;
            }
            let _ = control_resize.try_send(WriterCommand::Resize { rows, cols });
        }) as Box<dyn FnMut(u32, u32)>);

        let closing_eof = closing.clone();
        let stdin_eof = stdin_tx.clone();
        let eof = Closure::wrap(Box::new(move || {
            if *closing_eof.lock().unwrap() {
                return;
            }
            let stdin = stdin_eof.clone();
            if stdin.try_send(StdinMsg::Eof).is_err() {
                spawn_local(async move {
                    let _ = stdin.send(StdinMsg::Eof).await;
                });
            }
        }) as Box<dyn FnMut()>);

        let closing_close = closing.clone();
        let control_close = control_tx.clone();
        let close = Closure::wrap(Box::new(move || {
            {
                let mut closing = closing_close.lock().unwrap();
                if *closing {
                    return;
                }
                *closing = true;
            }
            let control = control_close.clone();
            if control.try_send(WriterCommand::Close).is_err() {
                spawn_local(async move {
                    let _ = control.send(WriterCommand::Close).await;
                });
            }
        }) as Box<dyn FnMut()>);

        let api = js_sys::Object::new();
        let _ = js_sys::Reflect::set(&api, &JsValue::from_str("read"), &read.into_js_value());
        let _ = js_sys::Reflect::set(&api, &JsValue::from_str("resize"), &resize.into_js_value());
        let _ = js_sys::Reflect::set(&api, &JsValue::from_str("eof"), &eof.into_js_value());
        let _ = js_sys::Reflect::set(&api, &JsValue::from_str("close"), &close.into_js_value());
        Ok(api)
    }
}

/// Answer keyboard-interactive prompts with the password.
///
/// Prompts whose text contains `password` (case-insensitive) get the
/// password; every other prompt gets an empty string. This matches the common
/// PAM/OpenSSH flow used by the demo's remote account.
async fn keyboard_interactive(
    handle: &mut Handle<SshHandler>,
    username: &str,
    password: &str,
) -> Result<bool> {
    let mut result = handle
        .authenticate_keyboard_interactive_start(username, None::<String>)
        .await
        .map_err(|e| JsError::new(&format!("keyboard-interactive: {}", e)))?;
    loop {
        match result {
            KeyboardInteractiveAuthResponse::Success => return Ok(true),
            KeyboardInteractiveAuthResponse::Failure { .. } => return Ok(false),
            KeyboardInteractiveAuthResponse::InfoRequest { prompts, .. } => {
                let answers: Vec<String> = prompts
                    .iter()
                    .map(|p| {
                        if p.prompt.to_lowercase().contains("password") {
                            password.to_string()
                        } else {
                            String::new()
                        }
                    })
                    .collect();
                result = handle
                    .authenticate_keyboard_interactive_respond(answers)
                    .await
                    .map_err(|e| JsError::new(&format!("keyboard-interactive: {}", e)))?;
            }
        }
    }
}
