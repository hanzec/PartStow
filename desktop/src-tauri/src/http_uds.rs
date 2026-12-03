use std::collections::HashMap;

use base64::{engine::general_purpose::STANDARD, Engine as _};
use serde::{Deserialize, Serialize};
use tokio::io::{AsyncRead, AsyncReadExt, AsyncWrite, AsyncWriteExt};

const MAX_HEADER_BYTES: usize = 128 * 1024;
const MAX_BODY_BYTES: usize = 128 * 1024 * 1024;

#[derive(Debug, Clone, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ApiRequestPayload {
    pub method: String,
    pub path: String,
    #[serde(default)]
    pub headers: HashMap<String, String>,
    pub body_base64: Option<String>,
    pub body_text: Option<String>,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct ApiResponsePayload {
    pub status: u16,
    pub status_text: String,
    pub headers: HashMap<String, String>,
    pub body_base64: String,
}

fn validate_method(method: &str) -> Result<String, String> {
    let upper = method.trim().to_ascii_uppercase();
    match upper.as_str() {
        "GET" | "POST" | "PUT" | "PATCH" | "DELETE" | "HEAD" | "OPTIONS" => Ok(upper),
        _ => Err(format!("Unsupported HTTP method: {method}")),
    }
}

fn validate_path(path: &str) -> Result<String, String> {
    if !path.starts_with('/') {
        return Err("Request path must start with '/'".into());
    }
    if path.bytes().any(|b| b == b'\r' || b == b'\n' || b == 0 || b.is_ascii_control() || b == b' ') {
        return Err("Request path contains invalid characters".into());
    }
    Ok(path.to_string())
}

fn validate_header_part(label: &str, value: &str) -> Result<(), String> {
    if value.bytes().any(|b| b == b'\r' || b == b'\n' || b == 0) {
        return Err(format!("Invalid {label} containing control characters"));
    }
    Ok(())
}

pub fn decode_request_body(payload: &ApiRequestPayload) -> Result<Vec<u8>, String> {
    if let Some(b64) = &payload.body_base64 {
        return STANDARD
            .decode(b64)
            .map_err(|err| format!("Invalid request base64 body: {err}"));
    }
    if let Some(text) = &payload.body_text {
        return Ok(text.as_bytes().to_vec());
    }
    Ok(Vec::new())
}

pub fn encode_http_request(payload: &ApiRequestPayload) -> Result<(String, Vec<u8>), String> {
    let method = validate_method(&payload.method)?;
    let path = validate_path(&payload.path)?;
    let body = decode_request_body(payload)?;

    let mut raw = Vec::with_capacity(256 + body.len());
    raw.extend_from_slice(format!("{method} {path} HTTP/1.1\r\n").as_bytes());
    raw.extend_from_slice(b"Host: localhost\r\n");
    raw.extend_from_slice(b"Connection: close\r\n");

    let mut header_pairs: Vec<(&String, &String)> = payload.headers.iter().collect();
    header_pairs.sort_by(|a, b| a.0.cmp(b.0));

    for (name, value) in header_pairs {
        let lower = name.trim().to_ascii_lowercase();
        if lower.is_empty()
            || matches!(
                lower.as_str(),
                "host" | "connection" | "content-length" | "transfer-encoding"
            )
        {
            continue;
        }
        validate_header_part("header name", name.trim())?;
        validate_header_part("header value", value)?;
        raw.extend_from_slice(format!("{}: {value}\r\n", name.trim()).as_bytes());
    }

    if !body.is_empty() || matches!(method.as_str(), "POST" | "PUT" | "PATCH") {
        raw.extend_from_slice(format!("Content-Length: {}\r\n", body.len()).as_bytes());
    }
    raw.extend_from_slice(b"\r\n");
    raw.extend_from_slice(&body);
    Ok((method, raw))
}

fn find_header_end(buf: &[u8]) -> Option<usize> {
    buf.windows(4).position(|w| w == b"\r\n\r\n")
}

async fn read_http_head<S: AsyncRead + Unpin>(
    stream: &mut S,
) -> Result<(Vec<u8>, Vec<u8>), String> {
    let mut buf = Vec::with_capacity(4096);
    let mut chunk = [0u8; 4096];
    loop {
        if let Some(pos) = find_header_end(&buf) {
            let remainder = buf[pos + 4..].to_vec();
            buf.truncate(pos);
            return Ok((buf, remainder));
        }
        if buf.len() >= MAX_HEADER_BYTES {
            return Err("HTTP response headers exceeded maximum allowed size".into());
        }
        let n = stream
            .read(&mut chunk)
            .await
            .map_err(|err| format!("Failed reading HTTP response headers: {err}"))?;
        if n == 0 {
            return Err("Connection closed before HTTP response headers completed".into());
        }
        buf.extend_from_slice(&chunk[..n]);
    }
}

struct BufferedReader<'a, S: AsyncRead + Unpin> {
    stream: &'a mut S,
    buf: Vec<u8>,
    pos: usize,
}

impl<'a, S: AsyncRead + Unpin> BufferedReader<'a, S> {
    fn new(stream: &'a mut S, initial: Vec<u8>) -> Self {
        Self {
            stream,
            buf: initial,
            pos: 0,
        }
    }

    async fn read_line_crlf(&mut self) -> Result<String, String> {
        loop {
            if let Some(rel) = self.buf[self.pos..].windows(2).position(|w| w == b"\r\n") {
                let line = String::from_utf8_lossy(&self.buf[self.pos..self.pos + rel]).to_string();
                self.pos += rel + 2;
                return Ok(line);
            }
            if self.buf.len() - self.pos > 16 * 1024 {
                return Err("Chunked HTTP line exceeded limit".into());
            }
            let mut tmp = [0u8; 4096];
            let n = self
                .stream
                .read(&mut tmp)
                .await
                .map_err(|err| format!("Failed reading chunk line: {err}"))?;
            if n == 0 {
                return Err("Unexpected EOF inside chunked HTTP response".into());
            }
            if self.pos > 0 {
                self.buf.drain(..self.pos);
                self.pos = 0;
            }
            self.buf.extend_from_slice(&tmp[..n]);
        }
    }

    async fn read_exact_bytes(&mut self, len: usize) -> Result<Vec<u8>, String> {
        if len > MAX_BODY_BYTES {
            return Err("HTTP response body exceeded maximum allowed size".into());
        }
        let mut out = Vec::with_capacity(len);
        let available = self.buf.len() - self.pos;
        if available > 0 {
            let take = available.min(len);
            out.extend_from_slice(&self.buf[self.pos..self.pos + take]);
            self.pos += take;
        }
        while out.len() < len {
            let mut tmp = vec![0u8; (len - out.len()).min(16384)];
            let n = self
                .stream
                .read(&mut tmp)
                .await
                .map_err(|err| format!("Failed reading HTTP response body: {err}"))?;
            if n == 0 {
                return Err("Unexpected EOF while reading fixed-length HTTP body".into());
            }
            out.extend_from_slice(&tmp[..n]);
        }
        Ok(out)
    }

    async fn read_to_end_capped(&mut self) -> Result<Vec<u8>, String> {
        let mut out = self.buf[self.pos..].to_vec();
        self.pos = self.buf.len();
        let mut tmp = [0u8; 8192];
        loop {
            let n = self
                .stream
                .read(&mut tmp)
                .await
                .map_err(|err| format!("Failed reading HTTP response body: {err}"))?;
            if n == 0 {
                break;
            }
            if out.len() + n > MAX_BODY_BYTES {
                return Err("HTTP response body exceeded maximum allowed size".into());
            }
            out.extend_from_slice(&tmp[..n]);
        }
        Ok(out)
    }
}

async fn read_chunked_body<S: AsyncRead + Unpin>(
    reader: &mut BufferedReader<'_, S>,
) -> Result<Vec<u8>, String> {
    let mut out = Vec::new();
    loop {
        let size_line = reader.read_line_crlf().await?;
        let hex_part = size_line.split(';').next().unwrap_or("").trim();
        let size = usize::from_str_radix(hex_part, 16)
            .map_err(|err| format!("Invalid HTTP chunk size '{size_line}': {err}"))?;
        if size == 0 {
            loop {
                let trailer = reader.read_line_crlf().await?;
                if trailer.is_empty() {
                    break;
                }
            }
            break;
        }
        if out.len().saturating_add(size) > MAX_BODY_BYTES {
            return Err("Chunked HTTP response exceeded maximum allowed size".into());
        }
        let chunk = reader.read_exact_bytes(size).await?;
        out.extend_from_slice(&chunk);
        let sep = reader.read_exact_bytes(2).await?;
        if sep != b"\r\n" {
            return Err("Malformed chunk delimiter in HTTP response".into());
        }
    }
    Ok(out)
}

pub async fn send_http_request<S: AsyncRead + AsyncWrite + Unpin>(
    mut stream: S,
    payload: &ApiRequestPayload,
) -> Result<ApiResponsePayload, String> {
    let (method, raw_request) = encode_http_request(payload)?;
    stream
        .write_all(&raw_request)
        .await
        .map_err(|err| format!("Failed writing HTTP request to backend socket: {err}"))?;
    stream
        .flush()
        .await
        .map_err(|err| format!("Failed flushing HTTP request to backend socket: {err}"))?;

    let (head_bytes, remainder) = read_http_head(&mut stream).await?;
    let head_str = String::from_utf8_lossy(&head_bytes);
    let mut lines = head_str.split("\r\n");
    let status_line = lines
        .next()
        .ok_or_else(|| "Empty HTTP status line".to_string())?;
    let mut status_parts = status_line.splitn(3, ' ');
    let version = status_parts.next().unwrap_or("");
    if !version.starts_with("HTTP/1.") {
        return Err(format!("Unexpected HTTP protocol version: {status_line}"));
    }
    let status: u16 = status_parts
        .next()
        .ok_or_else(|| format!("Missing HTTP status code in: {status_line}"))?
        .parse()
        .map_err(|err| format!("Invalid HTTP status code in '{status_line}': {err}"))?;
    let status_text = status_parts.next().unwrap_or("").trim().to_string();

    let mut headers = HashMap::new();
    for line in lines {
        if let Some((name, value)) = line.split_once(':') {
            let key = name.trim().to_ascii_lowercase();
            let val = value.trim().to_string();
            headers
                .entry(key)
                .and_modify(|existing: &mut String| {
                    existing.push_str(", ");
                    existing.push_str(&val);
                })
                .or_insert(val);
        }
    }

    let no_body = status < 200 || status == 204 || status == 304 || method == "HEAD";
    let body_bytes = if no_body {
        Vec::new()
    } else {
        let mut reader = BufferedReader::new(&mut stream, remainder);
        let is_chunked = headers
            .get("transfer-encoding")
            .map(|v| v.to_ascii_lowercase().contains("chunked"))
            .unwrap_or(false);
        if is_chunked {
            read_chunked_body(&mut reader).await?
        } else if let Some(len_str) = headers.get("content-length") {
            let len: usize = len_str
                .trim()
                .parse()
                .map_err(|err| format!("Invalid Content-Length '{len_str}': {err}"))?;
            reader.read_exact_bytes(len).await?
        } else {
            reader.read_to_end_capped().await?
        }
    };

    Ok(ApiResponsePayload {
        status,
        status_text,
        headers,
        body_base64: STANDARD.encode(body_bytes),
    })
}

#[cfg(test)]
mod tests {
    use super::*;
    use tokio::io::{AsyncReadExt, AsyncWriteExt};

    #[test]
    fn validates_paths_and_blocks_header_injection() {
        let mut bad_headers = HashMap::new();
        bad_headers.insert("X-Test".into(), "ok\r\nEvil: 1".into());
        let bad = ApiRequestPayload {
            method: "GET".into(),
            path: "/health".into(),
            headers: bad_headers,
            body_base64: None,
            body_text: None,
        };
        assert!(encode_http_request(&bad).is_err());

        let bad_path = ApiRequestPayload {
            method: "GET".into(),
            path: "http://evil.example/health".into(),
            headers: HashMap::new(),
            body_base64: None,
            body_text: None,
        };
        assert!(encode_http_request(&bad_path).is_err());
    }

    #[tokio::test]
    async fn parses_content_length_utf8_and_204_responses() {
        let (client_stream, mut server_stream) = tokio::io::duplex(4096);
        let server_task = tokio::spawn(async move {
            let mut req_buf = vec![0u8; 1024];
            let n = server_stream.read(&mut req_buf).await.unwrap();
            let req_text = String::from_utf8_lossy(&req_buf[..n]);
            assert!(req_text.starts_with("POST /api/parts HTTP/1.1\r\n"));
            assert!(req_text.contains("Host: localhost\r\n"));
            assert!(req_text.contains("idempotency-key: abc-123\r\n") || req_text.contains("Idempotency-Key: abc-123\r\n"));

            let payload = "{\"name\":\"陶瓷电容\"}";
            let resp = format!(
                "HTTP/1.1 201 Created\r\nContent-Type: application/json\r\nContent-Length: {}\r\n\r\n{}",
                payload.len(),
                payload
            );
            server_stream.write_all(resp.as_bytes()).await.unwrap();
        });

        let mut headers = HashMap::new();
        headers.insert("Idempotency-Key".into(), "abc-123".into());
        headers.insert("Host".into(), "evil.example".into());
        let resp = send_http_request(
            client_stream,
            &ApiRequestPayload {
                method: "POST".into(),
                path: "/api/parts".into(),
                headers,
                body_base64: None,
                body_text: Some("{\"sku\":\"C42\"}".into()),
            },
        )
        .await
        .unwrap();
        server_task.await.unwrap();

        assert_eq!(resp.status, 201);
        assert_eq!(resp.status_text, "Created");
        let decoded = STANDARD.decode(resp.body_base64).unwrap();
        assert_eq!(String::from_utf8(decoded).unwrap(), "{\"name\":\"陶瓷电容\"}");

        let (c2, mut s2) = tokio::io::duplex(1024);
        tokio::spawn(async move {
            let mut buf = [0u8; 512];
            let _ = s2.read(&mut buf).await.unwrap();
            s2.write_all(b"HTTP/1.1 204 No Content\r\n\r\n").await.unwrap();
        });
        let r2 = send_http_request(
            c2,
            &ApiRequestPayload {
                method: "DELETE".into(),
                path: "/api/auth/plugin-tokens/1".into(),
                headers: HashMap::new(),
                body_base64: None,
                body_text: None,
            },
        )
        .await
        .unwrap();
        assert_eq!(r2.status, 204);
        assert!(r2.body_base64.is_empty());
    }

    #[tokio::test]
    async fn parses_chunked_response_across_partial_writes() {
        let (client_stream, mut server_stream) = tokio::io::duplex(1024);
        tokio::spawn(async move {
            let mut buf = [0u8; 512];
            let _ = server_stream.read(&mut buf).await.unwrap();
            server_stream
                .write_all(b"HTTP/1.1 200 OK\r\nTransfer-Encoding: chunked\r\n\r\n5\r\nhello\r\n")
                .await
                .unwrap();
            tokio::time::sleep(std::time::Duration::from_millis(10)).await;
            server_stream
                .write_all(b"6;ext=1\r\n world\r\n0\r\n\r\n")
                .await
                .unwrap();
        });

        let resp = send_http_request(
            client_stream,
            &ApiRequestPayload {
                method: "GET".into(),
                path: "/health".into(),
                headers: HashMap::new(),
                body_base64: None,
                body_text: None,
            },
        )
        .await
        .unwrap();
        assert_eq!(resp.status, 200);
        let decoded = STANDARD.decode(resp.body_base64).unwrap();
        assert_eq!(decoded, b"hello world");
    }

    #[cfg(unix)]
    #[tokio::test]
    async fn communicates_over_real_unix_domain_socket() {
        let dir = std::env::temp_dir().join(format!("ps-rust-uds-{}", std::process::id()));
        std::fs::create_dir_all(&dir).unwrap();
        let sock_path = dir.join("test.sock");
        let _ = std::fs::remove_file(&sock_path);
        let listener = tokio::net::UnixListener::bind(&sock_path).unwrap();

        let srv = tokio::spawn(async move {
            let (mut conn, _) = listener.accept().await.unwrap();
            let mut buf = [0u8; 1024];
            let n = conn.read(&mut buf).await.unwrap();
            let req = String::from_utf8_lossy(&buf[..n]);
            assert!(req.contains("GET /health HTTP/1.1"));
            conn.write_all(b"HTTP/1.1 200 OK\r\nContent-Length: 15\r\n\r\n{\"status\":\"ok\"}")
                .await
                .unwrap();
        });

        let stream = tokio::net::UnixStream::connect(&sock_path).await.unwrap();
        let resp = send_http_request(
            stream,
            &ApiRequestPayload {
                method: "GET".into(),
                path: "/health".into(),
                headers: HashMap::new(),
                body_base64: None,
                body_text: None,
            },
        )
        .await
        .unwrap();
        srv.await.unwrap();
        let _ = std::fs::remove_dir_all(&dir);

        assert_eq!(resp.status, 200);
        let decoded = STANDARD.decode(resp.body_base64).unwrap();
        assert_eq!(decoded, b"{\"status\":\"ok\"}");
    }
}
