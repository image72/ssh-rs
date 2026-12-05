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

// SAFETY: the transport's Mutex<T> state holds only js_sys handles; wasm32 is
// single-threaded, and russh's Send bounds are satisfied vacuously on this
// target.
unsafe impl Send for TransportState {}

use std::collections::VecDeque;
use std::io;
use std::pin::Pin;
use std::sync::{Arc, Mutex};
use std::task::{Context, Poll, Waker};

use base64::engine::general_purpose::STANDARD_NO_PAD as B64;
use base64::Engine as _;
use js_sys::Uint8Array;
use russh::client::{self, AuthResult, Handle, Handler, KeyboardInteractiveAuthResponse};
use russh::keys::{self, PrivateKeyWithHashAlg, PublicKeyBase64, PublicKeyOrCertificate};
use russh::{Channel, ChannelMsg};
use sha2::{Digest, Sha256};
use tokio::io::{AsyncRead, AsyncWrite, ReadBuf};
use tokio::sync::mpsc;
use wasm_bindgen::prelude::*;
use wasm_bindgen::JsCast;
use wasm_bindgen_futures::spawn_local;

const MAX_READ_BUFFER: usize = 4 << 20;

type Result<T> = std::result::Result<T, JsError>;

// ---------------------------------------------------------------------------
// JS <-> tokio stream
// ---------------------------------------------------------------------------

/// Ordered inbound queue plus the JS callbacks used by [`JsTransport`].
struct TransportState {
    write: js_sys::Function,
    close: Option<js_sys::Function>,
    queue: VecDeque<u8>,
    waker: Option<Waker>,
    closed: bool,
}

/// Shared state for the JS side (`push`/`closeTransport`) and the tokio
/// adapter. wasm32 is single-threaded; the mutex only serializes access from
/// closures and futures.
struct SharedTransport {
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
        if !st.queue.is_empty() {
            let n = st.queue.len().min(buf.remaining());
            let chunk: Vec<u8> = st.queue.drain(..n).collect();
            buf.put_slice(&chunk);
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
        let write = {
            let st = self.shared.state.lock().unwrap();
            if st.closed {
                return Poll::Ready(Err(io::Error::new(io::ErrorKind::BrokenPipe, "closed")));
            }
            st.write.clone()
        };
        let arr = Uint8Array::from(buf);
        let result = write.call1(&JsValue::NULL, &arr.into());
        match result {
            Ok(v) if v.as_bool() == Some(false) => {
                Poll::Ready(Err(io::Error::new(io::ErrorKind::Other, "transport write failed")))
            }
            Ok(_) => Poll::Ready(Ok(buf.len())),
            Err(e) => Poll::Ready(Err(io::Error::new(
                io::ErrorKind::Other,
                format!("transport write: {}", js_error(&e)),
            ))),
        }
    }

    fn poll_flush(self: Pin<&mut Self>, _cx: &mut Context<'_>) -> Poll<io::Result<()>> {
        Poll::Ready(Ok(()))
    }

    fn poll_shutdown(self: Pin<&mut Self>, _cx: &mut Context<'_>) -> Poll<io::Result<()>> {
        self.shared.close();
        Poll::Ready(Ok(()))
    }
}

impl SharedTransport {
    /// Append inbound bytes. Returns `false` when the transport is closed or
    /// the 4 MiB buffer would overflow.
    fn push(&self, bytes: &[u8]) -> bool {
        let mut st = self.state.lock().unwrap();
        if st.closed || st.queue.len() + bytes.len() > MAX_READ_BUFFER {
            return false;
        }
        st.queue.extend(bytes);
        if let Some(w) = st.waker.take() {
            w.wake();
        }
        true
    }

    /// Mark the transport closed, wake a pending read, and call the JS
    /// `close` callback once.
    fn close(&self) {
        let close_fn = {
            let mut st = self.state.lock().unwrap();
            if st.closed {
                return;
            }
            st.closed = true;
            if let Some(w) = st.waker.take() {
                w.wake();
            }
            st.close.take()
        };
        if let Some(f) = close_fn {
            let _ = f.call0(&JsValue::NULL);
        }
    }
}

// ---------------------------------------------------------------------------
// russh handler
// ---------------------------------------------------------------------------

/// russh client handler: only host-key verification is exposed to JS.
struct SshHandler {
    on_host_key: Option<js_sys::Function>,
}

impl Handler for SshHandler {
    type Error = russh::Error;

    fn check_server_key(
        &mut self,
        server_public_key: &PublicKeyOrCertificate,
    ) -> impl std::future::Future<Output = std::result::Result<bool, Self::Error>> + Send {
        // Sync JS callback: accepted decides before this future is awaited.
        let fp = fingerprint(server_public_key);
        let accepted = match &self.on_host_key {
            Some(cb) => {
                let result = cb.call1(&JsValue::NULL, &JsValue::from_str(&fp));
                result.ok().and_then(|v| v.as_bool()).unwrap_or(false)
            }
            None => false,
        };
        async move { Ok(accepted) }
    }
}

/// OpenSSH-compatible fingerprint: `SHA256:<base64-no-pad> <key type>`.
fn fingerprint(key: &PublicKeyOrCertificate) -> String {
    let bytes = key.public_key().public_key_bytes();
    let digest = Sha256::digest(&bytes);
    // Match Go's RawStdEncoding (no '=' padding) and OpenSSH's key type string.
    let encoded = B64.encode(digest);
    let algo = key.public_key().algorithm().to_string();
    let key_type = algo.split_once('-').map(|(_, rest)| rest).unwrap_or(&algo);
    format!("SHA256:{} {}", encoded, key_type)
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

fn emit(fn_opt: &Option<js_sys::Function>, bytes: &[u8]) {
    if let Some(f) = fn_opt {
        let arr = Uint8Array::from(bytes);
        let _ = f.call1(&JsValue::NULL, &arr.into());
    }
}

fn emit_str(fn_opt: &Option<js_sys::Function>, message: &str) {
    if let Some(f) = fn_opt {
        let _ = f.call1(&JsValue::NULL, &JsValue::from_str(message));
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

    /// Bind a JS transport: `{ write(data): void, close?(): void }`.
    ///
    /// Returns `{ push(bytes): bool, closeTransport(): void }`.
    ///
    /// `write` is called by russh with outbound SSH bytes and must return
    /// `false` (or throw) to signal a failed transport. `push` returns `false`
    /// when the transport is closed or the 4 MiB inbound buffer would
    /// overflow; the caller may drop those bytes, after which the SSH session
    /// will fail. `closeTransport` marks the transport closed, wakes a pending
    /// read, and invokes the optional JS `close` callback.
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

        let shared = Arc::new(SharedTransport {
            state: Mutex::new(TransportState {
                write,
                close,
                queue: VecDeque::new(),
                waker: None,
                closed: false,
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
            shared2.close();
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

    /// Connect, authenticate, open a PTY + shell.
    ///
    /// Option keys:
    ///
    /// | Key | Type | Meaning |
    /// | --- | --- | --- |
    /// | `username` | string | remote account |
    /// | `password` | string | password or keyboard-interactive password |
    /// | `privateKey` | string | OpenSSH/PEM private key |
    /// | `privateKeyPassphrase` | string | optional key passphrase |
    /// | `cols`, `rows` | number | initial PTY size (default 80×24) |
    /// | `onHostKey` | `(fp) => boolean` | synchronous host-key decision |
    /// | `onData` | `(bytes) => void` | PTY output |
    /// | `onError` | `(message) => void` | channel/transport errors |
    /// | `onDone` | `() => void` | channel closed |
    ///
    /// `onHostKey` must return synchronously: returning `false` rejects the
    /// server key and makes this call fail with russh's `Unknown server key`
    /// (the JS bridge normalizes it to `host key rejected`). The rejected
    /// connection is unusable; the caller must open a new transport and retry.
    ///
    /// Resolves to `{ read(s): bool, resize(rows, cols): void, close(): void }`.
    /// `read` returns `false` when the 64-entry stdin queue is full.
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
        let rows = get_u32(&opts, "rows", 24);
        let cols = get_u32(&opts, "cols", 80);
        let on_host_key = get_fn(&opts, "onHostKey");
        let on_data = get_fn(&opts, "onData");
        let on_error = get_fn(&opts, "onError");
        let on_done = get_fn(&opts, "onDone");

        if password.is_empty() && private_key.is_empty() {
            return Err(JsError::new("no credentials: password or private key required"));
        }

        let config = Arc::new(client::Config::default());
        let handler = SshHandler { on_host_key };
        let mut handle: Handle<SshHandler> =
            client::connect_stream(config, JsTransport { shared }, handler)
                .await
                .map_err(|e| { JsError::new(&format!("ssh connect: {}", e)) })?;

        let mut authenticated = false;
        if !password.is_empty() {
            let r = handle
                .authenticate_password(username.clone(), password.clone())
                .await
                .map_err(|e| JsError::new(&format!("auth password: {}", e)))?;
            authenticated = matches!(r, AuthResult::Success);
            if !authenticated {
                authenticated = keyboard_interactive(&mut handle, &username, &password).await?;
            }
        }
        if !authenticated && !private_key.is_empty() {
            let key = keys::decode_secret_key(
                &private_key,
                if passphrase.is_empty() { None } else { Some(&passphrase) },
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
        channel
            .request_pty(true, "xterm-256color", cols, rows, 0, 0, &[])
            .await
            .map_err(|e| JsError::new(&format!("pty: {}", e)))?;
        channel
            .request_shell(true)
            .await
            .map_err(|e| JsError::new(&format!("shell: {}", e)))?;

        // The channel is not cloneable; split it and share the write half
        // behind a mutex so stdin, resize and close can all send on it.
        let (mut reader, writer) = channel.split();
        let writer = Arc::new(Mutex::new(writer));

        let (stdin_tx, mut stdin_rx) = mpsc::channel::<Vec<u8>>(64);
        let writer_loop = writer.clone();
        let on_done2 = on_done.clone();
        let on_error2 = on_error.clone();
        spawn_local(async move {
            loop {
                tokio::select! {
                    msg = reader.wait() => {
                        match msg {
                            Some(ChannelMsg::Data { data }) => emit(&on_data, &data),
                            Some(ChannelMsg::ExtendedData { data, .. }) => emit(&on_data, &data),
                            Some(ChannelMsg::Eof) | Some(ChannelMsg::Close) | None => break,
                            _ => {}
                        }
                    }
                    data = stdin_rx.recv() => {
                        match data {
                            Some(bytes) => {
                                if let Err(e) = writer_loop.lock().unwrap().data_bytes(bytes).await {
                                    emit_str(&on_error2, &format!("ssh stdin: {}", e));
                                    break;
                                }
                            }
                            None => break,
                        }
                    }
                }
            }
            let _ = writer_loop.lock().unwrap().close().await;
            emit_str(&on_done2, "");
        });

        let read = Closure::wrap(Box::new(move |s: String| -> bool {
            stdin_tx.try_send(s.into_bytes()).is_ok()
        }) as Box<dyn FnMut(String) -> bool>);

        let writer2 = writer.clone();
        let resize = Closure::wrap(Box::new(move |rows: u32, cols: u32| {
            let writer3 = writer2.clone();
            spawn_local(async move {
                let _ = writer3.lock().unwrap().window_change(cols, rows, 0, 0).await;
            });
        }) as Box<dyn FnMut(u32, u32)>);

        let writer4 = writer.clone();
        let close = Closure::wrap(Box::new(move || {
            let writer5 = writer4.clone();
            spawn_local(async move {
                let _ = writer5.lock().unwrap().close().await;
            });
        }) as Box<dyn FnMut()>);

        let api = js_sys::Object::new();
        let _ = js_sys::Reflect::set(&api, &JsValue::from_str("read"), &read.into_js_value());
        let _ = js_sys::Reflect::set(&api, &JsValue::from_str("resize"), &resize.into_js_value());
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
