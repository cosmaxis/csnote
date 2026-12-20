#![allow(dead_code)]

use lattis_core::types::AI_STATUS_RAW;
use lattis_core::{Note, NoteCategory, NoteSecurityMeta};
use serde_json::{json, Value};
use std::io::{Read, Write};
use std::net::{TcpListener, TcpStream};
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::{Arc, Mutex};
use std::thread::JoinHandle;
use std::time::Duration;

pub fn test_note(id: &str, title: &str, content: &str, updated_at: i64) -> Note {
    Note {
        id: id.to_string(),
        title: title.to_string(),
        content: content.to_string(),
        summary: String::new(),
        category: NoteCategory::Uncategorized,
        tags: Vec::new(),
        pinned: false,
        created_at: updated_at,
        updated_at,
        deleted_at: None,
        sort_rank: None,
        sync_version: None,
        sync_account_uid: None,
        sync_content_incomplete: None,
        ai_status: AI_STATUS_RAW.to_string(),
        security: NoteSecurityMeta::default(),
    }
}

pub fn wire_note(id: &str, title: &str, content: &str, version: i64, updated_at: &str) -> Value {
    json!({
        "id": id,
        "title": title,
        "content": content,
        "summary": "",
        "category": "Uncategorized",
        "tags": [],
        "pinned": false,
        "aiStatus": "raw",
        "sortRank": null,
        "sealed": false,
        "contentDigest": null,
        "blobKey": null,
        "blobTier": "postgres_inline",
        "createdAt": updated_at,
        "updatedAt": updated_at,
        "deletedAt": null,
        "version": version
    })
}

pub fn disable_keyring_for_process() {
    std::env::set_var("LATTIS_KEYRING", "off");
}

#[derive(Clone, Debug)]
pub struct RecordedRequest {
    pub method: String,
    pub path: String,
    pub headers: Vec<(String, String)>,
    pub body: String,
}

impl RecordedRequest {
    pub fn header(&self, name: &str) -> Option<&str> {
        self.headers
            .iter()
            .find(|(header, _)| header.eq_ignore_ascii_case(name))
            .map(|(_, value)| value.as_str())
    }
}

pub struct MockResponse {
    pub status: u16,
    pub body: String,
}

impl MockResponse {
    pub fn json(status: u16, value: Value) -> Self {
        Self {
            status,
            body: value.to_string(),
        }
    }
}

pub struct MockServer {
    pub base_url: String,
    requests: Arc<Mutex<Vec<RecordedRequest>>>,
    stop: Arc<AtomicBool>,
    handle: Option<JoinHandle<()>>,
}

impl MockServer {
    pub fn start<F>(handler: F) -> Self
    where
        F: Fn(&RecordedRequest) -> MockResponse + Send + Sync + 'static,
    {
        let listener = TcpListener::bind("127.0.0.1:0").expect("bind mock server");
        let addr = listener.local_addr().expect("mock server address");
        listener
            .set_nonblocking(true)
            .expect("configure mock listener");
        let requests = Arc::new(Mutex::new(Vec::new()));
        let stop = Arc::new(AtomicBool::new(false));
        let thread_requests = Arc::clone(&requests);
        let thread_stop = Arc::clone(&stop);
        let handler = Arc::new(handler);
        let handle = std::thread::spawn(move || loop {
            if thread_stop.load(Ordering::SeqCst) {
                break;
            }
            match listener.accept() {
                Ok((stream, _)) => {
                    let handler = Arc::clone(&handler);
                    handle_connection(stream, handler, &thread_requests);
                }
                Err(error) if error.kind() == std::io::ErrorKind::WouldBlock => {
                    std::thread::sleep(Duration::from_millis(3));
                }
                Err(_) => break,
            }
        });
        Self {
            base_url: format!("http://{addr}"),
            requests,
            stop,
            handle: Some(handle),
        }
    }

    pub fn requests(&self) -> Vec<RecordedRequest> {
        self.requests.lock().expect("request log poisoned").clone()
    }
}

impl Drop for MockServer {
    fn drop(&mut self) {
        self.stop.store(true, Ordering::SeqCst);
        let _ = TcpStream::connect(self.base_url.trim_start_matches("http://"));
        if let Some(handle) = self.handle.take() {
            let _ = handle.join();
        }
    }
}

fn handle_connection(
    mut stream: TcpStream,
    handler: Arc<dyn Fn(&RecordedRequest) -> MockResponse + Send + Sync>,
    requests: &Arc<Mutex<Vec<RecordedRequest>>>,
) {
    let _ = stream.set_read_timeout(Some(Duration::from_secs(5)));
    let request = match read_request(&mut stream) {
        Some(request) => request,
        None => return,
    };
    requests
        .lock()
        .expect("request log poisoned")
        .push(request.clone());
    let response = handler(&request);
    let reason = match response.status {
        200 => "OK",
        201 => "Created",
        400 => "Bad Request",
        409 => "Conflict",
        410 => "Gone",
        500 => "Internal Server Error",
        _ => "Response",
    };
    let wire = format!(
        "HTTP/1.1 {} {}\r\ncontent-type: application/json\r\ncontent-length: {}\r\nconnection: close\r\n\r\n{}",
        response.status,
        reason,
        response.body.len(),
        response.body
    );
    let _ = stream.write_all(wire.as_bytes());
    let _ = stream.flush();
}

fn read_request(stream: &mut TcpStream) -> Option<RecordedRequest> {
    let mut data = Vec::new();
    let mut buffer = [0u8; 8192];
    let mut header_end = None;
    let mut content_length = 0usize;

    loop {
        if let Some(end) = header_end {
            if data.len() >= end + 4 + content_length {
                break;
            }
        }
        let read = stream.read(&mut buffer).ok()?;
        if read == 0 {
            return None;
        }
        data.extend_from_slice(&buffer[..read]);
        if header_end.is_none() {
            header_end = find_header_end(&data);
            if let Some(end) = header_end {
                let header = String::from_utf8_lossy(&data[..end]);
                content_length = header
                    .lines()
                    .find_map(|line| {
                        let (name, value) = line.split_once(':')?;
                        if name.eq_ignore_ascii_case("content-length") {
                            value.trim().parse::<usize>().ok()
                        } else {
                            None
                        }
                    })
                    .unwrap_or(0);
            }
        }
        if data.len() > 2 * 1024 * 1024 {
            return None;
        }
    }

    let end = header_end?;
    let header = String::from_utf8_lossy(&data[..end]).to_string();
    let mut lines = header.lines();
    let request_line = lines.next()?;
    let mut parts = request_line.split_whitespace();
    let method = parts.next()?.to_string();
    let path = parts.next()?.to_string();
    let headers = lines
        .filter_map(|line| {
            let (name, value) = line.split_once(':')?;
            Some((name.trim().to_string(), value.trim().to_string()))
        })
        .collect();
    let body_start = end + 4;
    let body = if data.len() >= body_start + content_length {
        String::from_utf8_lossy(&data[body_start..body_start + content_length]).to_string()
    } else {
        String::new()
    };
    Some(RecordedRequest {
        method,
        path,
        headers,
        body,
    })
}

fn find_header_end(data: &[u8]) -> Option<usize> {
    data.windows(4).position(|window| window == b"\r\n\r\n")
}
