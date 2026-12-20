//! Discord's local RPC socket: framing, handshake and request/response matching.
//!
//! This stands in for `@xhayper/discord-rpc`, of which the Electron app used only the
//! IPC transport, `login()` without scopes, `SET_ACTIVITY` and the READY user.

use serde_json::{json, Value};
use std::collections::HashMap;
use std::io;
use std::time::Duration;
use tokio::io::{AsyncReadExt, AsyncWriteExt};
use tokio::sync::{mpsc, oneshot};

const OP_HANDSHAKE: u32 = 0;
const OP_FRAME: u32 = 1;
const OP_CLOSE: u32 = 2;
const OP_PING: u32 = 3;
const OP_PONG: u32 = 4;

/// How long Discord gets to answer the handshake with READY.
const READY_TIMEOUT: Duration = Duration::from_secs(10);
/// Discord's frames are a few kilobytes; anything near this is a broken stream.
const MAX_FRAME_LEN: usize = 16 * 1024 * 1024;

#[cfg(windows)]
type Pipe = tokio::net::windows::named_pipe::NamedPipeClient;
#[cfg(unix)]
type Pipe = tokio::net::UnixStream;

/// Tries `discord-ipc-0` to `discord-ipc-9`. `prefix` replaces everything before the
/// number; only the tests point it away from Discord.
#[cfg(windows)]
async fn open_pipe(prefix: Option<&str>) -> Option<Pipe> {
    use tokio::net::windows::named_pipe::ClientOptions;
    const ERROR_PIPE_BUSY: i32 = 231;

    let prefix = prefix.unwrap_or(r"\\.\pipe\discord-ipc-");
    for id in 0..10 {
        let path = format!("{prefix}{id}");
        for _ in 0..3 {
            match ClientOptions::new().open(&path) {
                Ok(pipe) => return Some(pipe),
                // every instance of the pipe is taken for a moment; it frees up quickly
                Err(e) if e.raw_os_error() == Some(ERROR_PIPE_BUSY) => {
                    tokio::time::sleep(Duration::from_millis(50)).await;
                }
                Err(_) => break,
            }
        }
    }
    None
}

#[cfg(unix)]
async fn open_pipe(prefix: Option<&str>) -> Option<Pipe> {
    use std::path::PathBuf;

    if let Some(prefix) = prefix {
        for id in 0..10 {
            if let Ok(stream) = Pipe::connect(format!("{prefix}{id}")).await {
                return Some(stream);
            }
        }
        return None;
    }

    let base = ["XDG_RUNTIME_DIR", "TMPDIR", "TMP", "TEMP"]
        .iter()
        .find_map(std::env::var_os)
        .map_or_else(|| PathBuf::from("/tmp"), PathBuf::from);
    let mut dirs = vec![base.clone()];
    if cfg!(target_os = "linux") {
        dirs.push(base.join("snap.discord"));
        dirs.push(base.join("app").join("com.discordapp.Discord"));
    }
    for dir in dirs {
        for id in 0..10 {
            let path = dir.join(format!("discord-ipc-{id}"));
            if !path.exists() {
                continue;
            }
            if let Ok(stream) = Pipe::connect(&path).await {
                return Some(stream);
            }
        }
    }
    None
}

pub(crate) fn encode_frame(op: u32, payload: &Value) -> Vec<u8> {
    let body = serde_json::to_vec(payload).unwrap_or_default();
    let mut frame = Vec::with_capacity(8 + body.len());
    frame.extend_from_slice(&op.to_le_bytes());
    frame.extend_from_slice(&(body.len() as u32).to_le_bytes());
    frame.extend_from_slice(&body);
    frame
}

/// Takes one complete frame off the front of `buf`. `Ok(None)` means "need more bytes".
pub(crate) fn decode_frame(buf: &mut Vec<u8>) -> io::Result<Option<(u32, Vec<u8>)>> {
    if buf.len() < 8 {
        return Ok(None);
    }
    let op = u32::from_le_bytes([buf[0], buf[1], buf[2], buf[3]]);
    let len = u32::from_le_bytes([buf[4], buf[5], buf[6], buf[7]]) as usize;
    if len > MAX_FRAME_LEN {
        return Err(io::Error::new(io::ErrorKind::InvalidData, "oversized frame"));
    }
    if buf.len() < 8 + len {
        return Ok(None);
    }
    let body = buf[8..8 + len].to_vec();
    buf.drain(..8 + len);
    Ok(Some((op, body)))
}

struct Socket {
    pipe: Pipe,
    buf: Vec<u8>,
}

impl Socket {
    /// The next frame, or `None` once the pipe is closed. Safe to drop mid-wait: bytes
    /// already read stay in `buf`.
    async fn next_frame(&mut self) -> Option<(u32, Value)> {
        loop {
            match decode_frame(&mut self.buf) {
                // a frame that is not JSON is skipped, like the original client did
                Ok(Some((op, body))) => match serde_json::from_slice(&body) {
                    Ok(value) => return Some((op, value)),
                    Err(_) => continue,
                },
                Ok(None) => {}
                Err(_) => return None,
            }
            let mut chunk = [0u8; 4096];
            match self.pipe.read(&mut chunk).await {
                Ok(0) | Err(_) => return None,
                Ok(n) => self.buf.extend_from_slice(&chunk[..n]),
            }
        }
    }

    async fn send(&mut self, op: u32, payload: &Value) -> io::Result<()> {
        self.pipe.write_all(&encode_frame(op, payload)).await?;
        self.pipe.flush().await
    }
}

enum Command {
    Request { payload: Value, nonce: String, reply: oneshot::Sender<Result<Value, String>> },
    Close(oneshot::Sender<()>),
}

/// A logged-in connection to the local Discord client.
pub(crate) struct Client {
    commands: mpsc::UnboundedSender<Command>,
    /// The `user` object of the READY event, when Discord sent one.
    user: Option<Value>,
}

impl Client {
    /// Opens the first reachable `discord-ipc-N` pipe, sends the handshake and waits for
    /// READY. The second value resolves when the connection ends, for whatever reason.
    pub(crate) async fn connect(
        client_id: &str,
        pipe_prefix: Option<&str>,
    ) -> Result<(Client, oneshot::Receiver<()>), String> {
        let pipe = open_pipe(pipe_prefix).await.ok_or("Could not connect to Discord client")?;
        let mut socket = Socket { pipe, buf: Vec::new() };
        socket
            .send(OP_HANDSHAKE, &json!({ "v": 1, "client_id": client_id }))
            .await
            .map_err(|_| "Could not connect to Discord client")?;

        let ready = async {
            loop {
                match socket.next_frame().await {
                    Some((OP_FRAME, message)) => {
                        if message["cmd"] == "DISPATCH" && message["evt"] == "READY" {
                            return message["data"]["user"].clone();
                        }
                    }
                    Some((OP_PING, payload)) => {
                        let _ = socket.send(OP_PONG, &payload).await;
                    }
                    Some((OP_CLOSE, reason)) => {
                        // e.g. { code: 4000, message: "Invalid Client ID" }. The original
                        // client had no listener yet at this point and ran into its timeout.
                        log::warn!("[Discord] handshake refused: {reason}");
                        std::future::pending::<()>().await;
                    }
                    Some(_) => {}
                    None => std::future::pending::<()>().await,
                }
            }
        };
        let user = tokio::time::timeout(READY_TIMEOUT, ready)
            .await
            .map_err(|_| "Connection timed out")?;

        let (commands, command_rx) = mpsc::unbounded_channel();
        let (closed_tx, closed_rx) = oneshot::channel();
        crate::spawn(run(socket, command_rx, closed_tx));

        let user = if user.is_object() { Some(user) } else { None };
        Ok((Client { commands, user }, closed_rx))
    }

    pub(crate) fn user(&self) -> Option<&Value> {
        self.user.as_ref()
    }

    /// Sends a command and waits for Discord's answer to it.
    pub(crate) async fn request(&self, cmd: &str, args: Value) -> Result<Value, String> {
        let nonce = uuid::Uuid::new_v4().to_string();
        let payload = json!({ "cmd": cmd, "args": args, "nonce": nonce });
        let (reply, answer) = oneshot::channel();
        self.commands
            .send(Command::Request { payload, nonce, reply })
            .map_err(|_| "Connection ended".to_owned())?;
        answer.await.unwrap_or_else(|_| Err("Connection ended".to_owned()))
    }

    /// Closes the pipe and waits until it is closed.
    pub(crate) async fn destroy(&self) {
        let (done, closed) = oneshot::channel();
        if self.commands.send(Command::Close(done)).is_ok() {
            let _ = closed.await;
        }
    }
}

async fn run(mut socket: Socket, mut commands: mpsc::UnboundedReceiver<Command>, closed: oneshot::Sender<()>) {
    let mut pending: HashMap<String, oneshot::Sender<Result<Value, String>>> = HashMap::new();
    let mut close_ack = None;

    let reason = loop {
        tokio::select! {
            frame = socket.next_frame() => match frame {
                None => break "Closed by Discord".to_owned(),
                Some((OP_FRAME, message)) => {
                    let Some(reply) = message["nonce"].as_str().and_then(|nonce| pending.remove(nonce)) else {
                        continue;
                    };
                    let _ = reply.send(if message["evt"] == "ERROR" {
                        Err(message["data"]["message"].as_str().unwrap_or("Unknown error").to_owned())
                    } else {
                        Ok(message)
                    });
                }
                Some((OP_CLOSE, reason)) => {
                    break reason["message"].as_str().unwrap_or("Connection ended").to_owned();
                }
                Some((OP_PING, payload)) => {
                    if socket.send(OP_PONG, &payload).await.is_err() {
                        break "Closed by Discord".to_owned();
                    }
                }
                Some(_) => {}
            },
            command = commands.recv() => match command {
                // every handle is gone
                None => break "Closed by client".to_owned(),
                Some(Command::Close(done)) => {
                    close_ack = Some(done);
                    break "Closed by client".to_owned();
                }
                Some(Command::Request { payload, nonce, reply }) => {
                    pending.insert(nonce, reply);
                    if socket.send(OP_FRAME, &payload).await.is_err() {
                        break "Closed by Discord".to_owned();
                    }
                }
            },
        }
    };

    drop(socket);
    commands.close();
    for (_, reply) in pending.drain() {
        let _ = reply.send(Err(reason.clone()));
    }
    while let Ok(command) = commands.try_recv() {
        match command {
            Command::Request { reply, .. } => {
                let _ = reply.send(Err(reason.clone()));
            }
            Command::Close(done) => {
                let _ = done.send(());
            }
        }
    }
    let _ = closed.send(());
    if let Some(done) = close_ack {
        let _ = done.send(());
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn frames_are_opcode_length_json() {
        let frame = encode_frame(OP_HANDSHAKE, &json!({ "v": 1 }));
        assert_eq!(&frame[..4], &[0, 0, 0, 0]);
        assert_eq!(&frame[4..8], &[7, 0, 0, 0]);
        assert_eq!(&frame[8..], br#"{"v":1}"#);
    }

    #[test]
    fn decodes_frames_that_arrive_in_pieces_or_together() {
        let mut bytes = encode_frame(OP_FRAME, &json!({ "a": 1 }));
        bytes.extend(encode_frame(OP_PING, &json!("x")));
        let expected = vec![(OP_FRAME, br#"{"a":1}"#.to_vec()), (OP_PING, br#""x""#.to_vec())];

        // one byte at a time
        let (mut buf, mut frames) = (Vec::new(), Vec::new());
        for byte in &bytes {
            buf.push(*byte);
            while let Some(frame) = decode_frame(&mut buf).unwrap() {
                frames.push(frame);
            }
        }
        assert_eq!(frames, expected);
        assert!(buf.is_empty());

        // both in one read
        let (mut buf, mut frames) = (bytes, Vec::new());
        while let Some(frame) = decode_frame(&mut buf).unwrap() {
            frames.push(frame);
        }
        assert_eq!(frames, expected);
    }

    #[test]
    fn refuses_absurd_lengths() {
        let mut buf = vec![1, 0, 0, 0, 0xFF, 0xFF, 0xFF, 0xFF];
        assert!(decode_frame(&mut buf).is_err());
    }
}
