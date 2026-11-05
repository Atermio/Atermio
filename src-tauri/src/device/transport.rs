use std::io;
use std::time::{Duration, Instant};
use replaykit::transport::{Caps, ReadEvent, Transport};
use tokio::io::{AsyncReadExt, AsyncWriteExt};

/// Transport wrapping a Tokio TcpStream for network Telnet connections.
pub struct TokioTcpTransport {
    stream: tokio::net::TcpStream,
    start_time: Instant,
}

impl TokioTcpTransport {
    pub fn new(stream: tokio::net::TcpStream) -> Self {
        Self {
            stream,
            start_time: Instant::now(),
        }
    }
}

impl Transport for TokioTcpTransport {
    fn caps(&self) -> Caps {
        Caps {
            resize: false,
            exec_channel: false,
        }
    }

    fn now_ms(&self) -> u64 {
        self.start_time.elapsed().as_millis() as u64
    }

    async fn read(&mut self, timeout: Duration) -> io::Result<ReadEvent> {
        let mut buf = [0u8; 4096];
        match tokio::time::timeout(timeout, self.stream.read(&mut buf)).await {
            Ok(Ok(0)) => Ok(ReadEvent::Eof),
            Ok(Ok(n)) => Ok(ReadEvent::Data(buf[..n].to_vec())),
            Ok(Err(e)) => Err(e),
            Err(_) => Ok(ReadEvent::Timeout),
        }
    }

    async fn write_all(&mut self, data: &[u8]) -> io::Result<()> {
        self.stream.write_all(data).await?;
        self.stream.flush().await
    }

    async fn resize(&mut self, _cols: u16, _rows: u16) -> io::Result<()> {
        Ok(())
    }

    async fn close(&mut self) -> io::Result<()> {
        self.stream.shutdown().await
    }
}
