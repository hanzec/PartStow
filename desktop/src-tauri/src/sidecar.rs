use std::collections::VecDeque;
use std::fs;
use std::io::{BufRead, BufReader};
use std::path::{Path, PathBuf};
use std::process::{Child, ChildStderr, ChildStdout, Command, Stdio};
use std::sync::{Arc, Mutex};
use std::time::{Duration, Instant};

use serde::Serialize;
use tokio::sync::Notify;

use crate::http_uds::{send_http_request, ApiRequestPayload, ApiResponsePayload};

const MAX_LOG_LINES: usize = 100;
const STARTUP_TIMEOUT: Duration = Duration::from_secs(30);

#[derive(Debug, Clone, PartialEq, Eq)]
pub enum BackendStatus {
    Starting,
    Ready,
    Failed(String),
    Stopped,
}

#[derive(Debug, Clone)]
pub enum BackendEndpoint {
    #[cfg(unix)]
    UnixSocket {
        socket_path: PathBuf,
        runtime_dir: PathBuf,
    },
    #[cfg(not(unix))]
    LoopbackTcp { host: String, port: u16 },
}

impl BackendEndpoint {
    pub fn transport_name(&self) -> &'static str {
        match self {
            #[cfg(unix)]
            BackendEndpoint::UnixSocket { .. } => "unix-socket",
            #[cfg(not(unix))]
            BackendEndpoint::LoopbackTcp { .. } => "loopback-tcp",
        }
    }

    pub fn display(&self) -> String {
        match self {
            #[cfg(unix)]
            BackendEndpoint::UnixSocket { socket_path, .. } => socket_path.display().to_string(),
            #[cfg(not(unix))]
            BackendEndpoint::LoopbackTcp { host, port } => format!("{host}:{port}"),
        }
    }
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct DesktopInfo {
    pub is_desktop: bool,
    pub version: String,
    pub transport: String,
    pub endpoint: String,
    pub database_path: String,
    pub config_path: String,
    pub default_sqlite_url: String,
    pub database_backend: String,
    pub database_url_masked: String,
    pub backend_status: String,
    pub backend_error: Option<String>,
    pub backend_pid: Option<u32>,
}

struct RuntimeState {
    generation: u64,
    endpoint: BackendEndpoint,
    status: BackendStatus,
    child: Option<Child>,
    child_pid: Option<u32>,
    logs: VecDeque<String>,
}

struct SidecarInner {
    config_path: PathBuf,
    db_path: PathBuf,
    default_sqlite_url: String,
    runtime: Mutex<RuntimeState>,
    ready_notify: Notify,
}

#[derive(Clone)]
pub struct SidecarManager {
    inner: Arc<SidecarInner>,
}

pub fn sqlite_url_from_path(db_path: &Path) -> String {
    let raw = db_path.to_string_lossy().replace('\\', "/");
    format!("sqlite:///{raw}")
}

pub fn mask_url_credentials(raw: &str) -> String {
    let trimmed = raw.trim();
    let Some(scheme_pos) = trimmed.find("://") else {
        return trimmed.to_string();
    };
    let rest = &trimmed[scheme_pos + 3..];
    let authority_end = rest.find(['/', '?', '#']).unwrap_or(rest.len());
    let authority = &rest[..authority_end];
    let Some(at_pos) = authority.rfind('@') else {
        return trimmed.to_string();
    };
    let userinfo = &authority[..at_pos];
    let host_part = &authority[at_pos + 1..];
    let masked_userinfo = if let Some(colon_pos) = userinfo.find(':') {
        format!("{}:***", &userinfo[..colon_pos])
    } else {
        userinfo.to_string()
    };
    format!(
        "{}://{}@{}{}",
        &trimmed[..scheme_pos],
        masked_userinfo,
        host_part,
        &rest[authority_end..]
    )
}

fn set_private_dir_perms(dir: &Path) -> Result<(), String> {
    #[cfg(unix)]
    {
        use std::os::unix::fs::PermissionsExt;
        fs::set_permissions(dir, fs::Permissions::from_mode(0o700))
            .map_err(|err| format!("Failed setting permissions on {}: {err}", dir.display()))?;
    }
    #[cfg(not(unix))]
    let _ = dir;
    Ok(())
}

fn set_private_file_perms(file: &Path) {
    #[cfg(unix)]
    {
        use std::os::unix::fs::PermissionsExt;
        let _ = fs::set_permissions(file, fs::Permissions::from_mode(0o600));
    }
    #[cfg(not(unix))]
    let _ = file;
}

pub fn ensure_default_server_config(config_path: &Path, default_sqlite_url: &str) -> Result<(), String> {
    if let Some(parent) = config_path.parent() {
        fs::create_dir_all(parent)
            .map_err(|err| format!("Failed creating app config directory {}: {err}", parent.display()))?;
        set_private_dir_perms(parent)?;
    }
    if !config_path.exists() {
        let initial = serde_json::json!({
            "database": {
                "url": default_sqlite_url,
            },
            "auth": {
                "mode": "local",
            }
        });
        let content = serde_json::to_string_pretty(&initial)
            .map_err(|err| format!("Failed serializing default server config: {err}"))?;
        fs::write(config_path, format!("{content}\n"))
            .map_err(|err| format!("Failed writing default config {}: {err}", config_path.display()))?;
    }
    set_private_file_perms(config_path);
    Ok(())
}

pub fn inspect_config_summary(config_path: &Path, fallback_sqlite_url: &str) -> (String, String) {
    let raw_url = fs::read_to_string(config_path)
        .ok()
        .and_then(|text| serde_json::from_str::<serde_json::Value>(&text).ok())
        .and_then(|val| {
            val.get("database")
                .and_then(|db| db.get("url"))
                .or_else(|| val.get("database_url"))
                .and_then(|u| u.as_str())
                .map(|s| s.trim().to_string())
        })
        .filter(|s| !s.is_empty())
        .unwrap_or_else(|| fallback_sqlite_url.to_string());

    let lower = raw_url.to_ascii_lowercase();
    let backend = if lower.starts_with("mysql") {
        "mysql".to_string()
    } else {
        "sqlite".to_string()
    };
    (backend, mask_url_credentials(&raw_url))
}

fn push_log_line(runtime: &Mutex<RuntimeState>, line: String) {
    if let Ok(mut guard) = runtime.lock() {
        if guard.logs.len() >= MAX_LOG_LINES {
            guard.logs.pop_front();
        }
        guard.logs.push_back(line);
    }
}

fn recent_logs_tail(runtime: &Mutex<RuntimeState>) -> String {
    if let Ok(guard) = runtime.lock() {
        let start = guard.logs.len().saturating_sub(15);
        guard.logs.iter().skip(start).cloned().collect::<Vec<_>>().join("\n")
    } else {
        String::new()
    }
}

#[cfg(unix)]
fn create_endpoint(generation: u64) -> Result<BackendEndpoint, String> {
    use std::os::unix::fs::DirBuilderExt;

    let uid = unsafe { libc::getuid() };
    let pid = std::process::id();
    let runtime_dir = std::env::temp_dir().join(format!("ps-{uid}-{pid}-{generation}"));
    if runtime_dir.exists() {
        let _ = fs::remove_dir_all(&runtime_dir);
    }
    fs::DirBuilder::new()
        .mode(0o700)
        .create(&runtime_dir)
        .map_err(|err| format!("Failed creating private UDS runtime directory {}: {err}", runtime_dir.display()))?;
    set_private_dir_perms(&runtime_dir)?;

    let socket_path = runtime_dir.join("api.sock");
    Ok(BackendEndpoint::UnixSocket {
        socket_path,
        runtime_dir,
    })
}

#[cfg(not(unix))]
fn create_endpoint(_generation: u64) -> Result<BackendEndpoint, String> {
    let listener = std::net::TcpListener::bind("127.0.0.1:0")
        .map_err(|err| format!("Failed reserving local loopback port: {err}"))?;
    let port = listener
        .local_addr()
        .map_err(|err| format!("Failed inspecting local loopback address: {err}"))?
        .port();
    drop(listener);
    Ok(BackendEndpoint::LoopbackTcp {
        host: "127.0.0.1".into(),
        port,
    })
}

fn cleanup_endpoint(endpoint: &BackendEndpoint) {
    #[cfg(unix)]
    {
        let BackendEndpoint::UnixSocket {
            socket_path,
            runtime_dir,
        } = endpoint;
        let _ = fs::remove_file(socket_path);
        let _ = fs::remove_dir_all(runtime_dir);
    }
    #[cfg(not(unix))]
    let _ = endpoint;
}

fn resolve_sidecar_executable() -> Result<PathBuf, String> {
    let binary_name = if cfg!(windows) {
        "partstow-server.exe"
    } else {
        "partstow-server"
    };
    if let Ok(current_exe) = std::env::current_exe() {
        if let Some(dir) = current_exe.parent() {
            let sibling = dir.join(binary_name);
            if sibling.is_file() {
                return Ok(sibling);
            }
        }
    }

    #[cfg(debug_assertions)]
    {
        let binaries_dir = Path::new(env!("CARGO_MANIFEST_DIR")).join("binaries");
        if binaries_dir.is_dir() {
            if let Ok(entries) = fs::read_dir(&binaries_dir) {
                for entry in entries.flatten() {
                    let path = entry.path();
                    if let Some(name) = path.file_name().and_then(|s| s.to_str()) {
                        if name.starts_with("partstow-server") && path.is_file() {
                            return Ok(path);
                        }
                    }
                }
            }
        }
    }

    Err("Bundled backend binary 'partstow-server' not found next to the application executable".into())
}

fn terminate_child(child: &mut Child) {
    #[cfg(unix)]
    {
        let pid = child.id() as libc::pid_t;
        unsafe {
            libc::kill(pid, libc::SIGTERM);
        }
        let deadline = Instant::now() + Duration::from_secs(3);
        while Instant::now() < deadline {
            if let Ok(Some(_)) = child.try_wait() {
                return;
            }
            std::thread::sleep(Duration::from_millis(50));
        }
    }
    let _ = child.kill();
    let _ = child.wait();
}

impl Drop for SidecarInner {
    fn drop(&mut self) {
        if let Ok(mut guard) = self.runtime.lock() {
            guard.status = BackendStatus::Stopped;
            if let Some(mut child) = guard.child.take() {
                terminate_child(&mut child);
            }
            cleanup_endpoint(&guard.endpoint);
        }
    }
}

async fn send_over_endpoint(
    endpoint: &BackendEndpoint,
    payload: &ApiRequestPayload,
) -> Result<ApiResponsePayload, String> {
    #[cfg(unix)]
    {
        let BackendEndpoint::UnixSocket { socket_path, .. } = endpoint;
        let stream = tokio::net::UnixStream::connect(socket_path)
            .await
            .map_err(|err| format!("Cannot connect to backend Unix socket {}: {err}", socket_path.display()))?;
        send_http_request(stream, payload).await
    }
    #[cfg(not(unix))]
    {
        let BackendEndpoint::LoopbackTcp { host, port } = endpoint;
        let stream = tokio::net::TcpStream::connect((host.as_str(), *port))
            .await
            .map_err(|err| format!("Cannot connect to backend loopback socket {host}:{port}: {err}"))?;
        send_http_request(stream, payload).await
    }
}

fn spawn_sidecar_process(
    sidecar_exe: &Path,
    config_path: &Path,
    endpoint: &BackendEndpoint,
) -> Result<(Child, u32, Option<ChildStdout>, Option<ChildStderr>), String> {
    let mut cmd = Command::new(sidecar_exe);
    cmd.args(["serve", "--config"]).arg(config_path);
    match endpoint {
        #[cfg(unix)]
        BackendEndpoint::UnixSocket { socket_path, .. } => {
            cmd.arg("--uds").arg(socket_path);
        }
        #[cfg(not(unix))]
        BackendEndpoint::LoopbackTcp { host, port } => {
            cmd.args(["--host", host, "--port", &port.to_string()]);
        }
    }
    cmd.env_remove("PARTSTOW_DATABASE_URL")
        .env_remove("PARTSTOW_CONFIG")
        .env_remove("PARTSTOW_AUTH_MODE")
        .stdout(Stdio::piped())
        .stderr(Stdio::piped());

    #[cfg(target_os = "linux")]
    {
        use std::os::unix::process::CommandExt;
        unsafe {
            cmd.pre_exec(|| {
                libc::prctl(libc::PR_SET_PDEATHSIG, libc::SIGTERM);
                Ok(())
            });
        }
    }

    let mut child = cmd
        .spawn()
        .map_err(|err| format!("Failed spawning sidecar {}: {err}", sidecar_exe.display()))?;
    let pid = child.id();
    let stdout = child.stdout.take();
    let stderr = child.stderr.take();
    Ok((child, pid, stdout, stderr))
}

fn attach_log_readers(
    inner: &Arc<SidecarInner>,
    stdout: Option<ChildStdout>,
    stderr: Option<ChildStderr>,
) {
    if let Some(out) = stdout {
        let log_inner = Arc::clone(inner);
        std::thread::spawn(move || {
            let reader = BufReader::new(out);
            for line in reader.lines().map_while(Result::ok) {
                if cfg!(debug_assertions) {
                    eprintln!("[partstow-server] {line}");
                }
                push_log_line(&log_inner.runtime, line);
            }
        });
    }
    if let Some(err) = stderr {
        let log_inner = Arc::clone(inner);
        std::thread::spawn(move || {
            let reader = BufReader::new(err);
            for line in reader.lines().map_while(Result::ok) {
                if cfg!(debug_assertions) {
                    eprintln!("[partstow-server] {line}");
                }
                push_log_line(&log_inner.runtime, line);
            }
        });
    }
}

impl SidecarManager {
    pub fn start(app_data_dir: PathBuf, app_config_dir: PathBuf) -> Result<Self, String> {
        fs::create_dir_all(&app_data_dir)
            .map_err(|err| format!("Failed creating app data directory {}: {err}", app_data_dir.display()))?;
        let db_path = app_data_dir.join("partstow.db");
        let default_sqlite_url = sqlite_url_from_path(&db_path);
        let config_path = app_config_dir.join("server.json");
        ensure_default_server_config(&config_path, &default_sqlite_url)?;

        let generation = 1u64;
        let endpoint = create_endpoint(generation)?;
        let sidecar_exe = match resolve_sidecar_executable() {
            Ok(exe) => exe,
            Err(err) => {
                cleanup_endpoint(&endpoint);
                return Err(err);
            }
        };

        let (child, pid, stdout, stderr) = match spawn_sidecar_process(&sidecar_exe, &config_path, &endpoint) {
            Ok(spawned) => spawned,
            Err(err) => {
                cleanup_endpoint(&endpoint);
                return Err(err);
            }
        };

        let inner = Arc::new(SidecarInner {
            config_path,
            db_path,
            default_sqlite_url,
            runtime: Mutex::new(RuntimeState {
                generation,
                endpoint,
                status: BackendStatus::Starting,
                child: Some(child),
                child_pid: Some(pid),
                logs: VecDeque::with_capacity(MAX_LOG_LINES),
            }),
            ready_notify: Notify::new(),
        });

        attach_log_readers(&inner, stdout, stderr);

        let poller = Self {
            inner: Arc::clone(&inner),
        };
        tauri::async_runtime::spawn(async move {
            poller.poll_until_ready(generation).await;
        });

        Ok(Self { inner })
    }

    async fn poll_until_ready(&self, generation: u64) {
        let deadline = Instant::now() + STARTUP_TIMEOUT;
        let health_req = ApiRequestPayload {
            method: "GET".into(),
            path: "/health".into(),
            headers: Default::default(),
            body_base64: None,
            body_text: None,
        };

        while Instant::now() < deadline {
            let endpoint_snapshot = {
                let mut guard = match self.inner.runtime.lock() {
                    Ok(g) => g,
                    Err(_) => return,
                };
                if guard.generation != generation
                    || matches!(guard.status, BackendStatus::Stopped | BackendStatus::Failed(_))
                {
                    return;
                }
                if let Some(child) = guard.child.as_mut() {
                    match child.try_wait() {
                        Ok(Some(exit_status)) => {
                            let tail = if guard.logs.is_empty() {
                                String::new()
                            } else {
                                let start = guard.logs.len().saturating_sub(15);
                                format!(
                                    "\n{}",
                                    guard.logs.iter().skip(start).cloned().collect::<Vec<_>>().join("\n")
                                )
                            };
                            guard.status = BackendStatus::Failed(format!(
                                "Local backend exited early with {exit_status}{tail}"
                            ));
                            self.inner.ready_notify.notify_waiters();
                            return;
                        }
                        Ok(None) => {}
                        Err(err) => {
                            guard.status = BackendStatus::Failed(format!("Failed monitoring backend: {err}"));
                            self.inner.ready_notify.notify_waiters();
                            return;
                        }
                    }
                }
                guard.endpoint.clone()
            };

            if let Ok(resp) = send_over_endpoint(&endpoint_snapshot, &health_req).await {
                if resp.status == 200 {
                    if let Ok(mut guard) = self.inner.runtime.lock() {
                        if guard.generation == generation && matches!(guard.status, BackendStatus::Starting) {
                            guard.status = BackendStatus::Ready;
                        }
                    }
                    self.inner.ready_notify.notify_waiters();
                    return;
                }
            }

            tokio::time::sleep(Duration::from_millis(50)).await;
        }

        let tail = recent_logs_tail(&self.inner.runtime);
        if let Ok(mut guard) = self.inner.runtime.lock() {
            if guard.generation == generation && matches!(guard.status, BackendStatus::Starting) {
                guard.status = BackendStatus::Failed(format!(
                    "Timed out waiting for local backend socket after {}s{}",
                    STARTUP_TIMEOUT.as_secs(),
                    if tail.is_empty() {
                        String::new()
                    } else {
                        format!("\n{tail}")
                    }
                ));
            }
        }
        self.inner.ready_notify.notify_waiters();
    }

    pub async fn wait_ready(&self) -> Result<(), String> {
        loop {
            let notified = self.inner.ready_notify.notified();
            {
                let guard = self
                    .inner
                    .runtime
                    .lock()
                    .map_err(|_| "Sidecar state lock poisoned".to_string())?;
                match &guard.status {
                    BackendStatus::Ready => return Ok(()),
                    BackendStatus::Failed(msg) => return Err(msg.clone()),
                    BackendStatus::Stopped => return Err("Local backend has stopped".into()),
                    BackendStatus::Starting => {}
                }
            }
            notified.await;
        }
    }

    pub async fn restart_and_wait(&self, version: String) -> Result<DesktopInfo, String> {
        ensure_default_server_config(&self.inner.config_path, &self.inner.default_sqlite_url)?;
        let (old_child, old_endpoint, next_generation) = {
            let mut guard = self
                .inner
                .runtime
                .lock()
                .map_err(|_| "Sidecar state lock poisoned".to_string())?;
            guard.status = BackendStatus::Stopped;
            let child = guard.child.take();
            guard.child_pid = None;
            let endpoint = guard.endpoint.clone();
            guard.generation = guard.generation.saturating_add(1);
            (child, endpoint, guard.generation)
        };
        self.inner.ready_notify.notify_waiters();

        tokio::task::spawn_blocking(move || {
            if let Some(mut c) = old_child {
                terminate_child(&mut c);
            }
            cleanup_endpoint(&old_endpoint);
        })
        .await
        .map_err(|err| format!("Failed stopping previous backend task: {err}"))?;

        let new_endpoint = create_endpoint(next_generation)?;
        let sidecar_exe = match resolve_sidecar_executable() {
            Ok(exe) => exe,
            Err(err) => {
                cleanup_endpoint(&new_endpoint);
                return Err(err);
            }
        };

        let (child, pid, stdout, stderr) =
            match spawn_sidecar_process(&sidecar_exe, &self.inner.config_path, &new_endpoint) {
                Ok(spawned) => spawned,
                Err(err) => {
                    cleanup_endpoint(&new_endpoint);
                    return Err(err);
                }
            };

        {
            let mut guard = self
                .inner
                .runtime
                .lock()
                .map_err(|_| "Sidecar state lock poisoned".to_string())?;
            guard.endpoint = new_endpoint;
            guard.status = BackendStatus::Starting;
            guard.child = Some(child);
            guard.child_pid = Some(pid);
            guard.logs.clear();
        }
        attach_log_readers(&self.inner, stdout, stderr);

        let poller = self.clone();
        tauri::async_runtime::spawn(async move {
            poller.poll_until_ready(next_generation).await;
        });

        self.wait_ready().await?;
        Ok(self.desktop_info(version))
    }

    pub async fn send_api_request(&self, payload: ApiRequestPayload) -> Result<ApiResponsePayload, String> {
        self.wait_ready().await?;
        let endpoint = {
            let guard = self
                .inner
                .runtime
                .lock()
                .map_err(|_| "Sidecar state lock poisoned".to_string())?;
            guard.endpoint.clone()
        };

        let res = tokio::time::timeout(
            Duration::from_secs(30),
            send_over_endpoint(&endpoint, &payload),
        )
        .await
        .map_err(|_| "Timed out waiting for response from local backend".to_string())?;

        if res.is_err() {
            let mut crashed_msg = None;
            if let Ok(mut guard) = self.inner.runtime.lock() {
                if let Some(child) = guard.child.as_mut() {
                    if let Ok(Some(exit_status)) = child.try_wait() {
                        let msg = format!("Local backend terminated unexpectedly ({exit_status})");
                        guard.status = BackendStatus::Failed(msg.clone());
                        crashed_msg = Some(msg);
                    }
                }
            }
            if let Some(msg) = crashed_msg {
                return Err(msg);
            }
        }
        res
    }

    pub fn desktop_info(&self, version: String) -> DesktopInfo {
        let (database_backend, database_url_masked) =
            inspect_config_summary(&self.inner.config_path, &self.inner.default_sqlite_url);
        let guard = self.inner.runtime.lock();
        let (transport, endpoint, backend_status, backend_error, backend_pid) = match guard {
            Ok(g) => {
                let (st, err) = match &g.status {
                    BackendStatus::Starting => ("starting".to_string(), None),
                    BackendStatus::Ready => ("connected".to_string(), None),
                    BackendStatus::Failed(err) => ("error".to_string(), Some(err.clone())),
                    BackendStatus::Stopped => ("stopped".to_string(), Some("Backend stopped".into())),
                };
                (
                    g.endpoint.transport_name().to_string(),
                    g.endpoint.display(),
                    st,
                    err,
                    g.child_pid,
                )
            }
            Err(_) => (
                "unknown".to_string(),
                String::new(),
                "error".to_string(),
                Some("Lock poisoned".into()),
                None,
            ),
        };
        DesktopInfo {
            is_desktop: true,
            version,
            transport,
            endpoint,
            database_path: self.inner.db_path.display().to_string(),
            config_path: self.inner.config_path.display().to_string(),
            default_sqlite_url: self.inner.default_sqlite_url.clone(),
            database_backend,
            database_url_masked,
            backend_status,
            backend_error,
            backend_pid,
        }
    }

    pub fn shutdown(&self) {
        if let Ok(mut guard) = self.inner.runtime.lock() {
            guard.status = BackendStatus::Stopped;
            if let Some(mut child) = guard.child.take() {
                terminate_child(&mut child);
            }
            guard.child_pid = None;
            cleanup_endpoint(&guard.endpoint);
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn builds_valid_sqlalchemy_sqlite_urls() {
        let unix_like = Path::new("/tmp/partstow data/partstow.db");
        assert_eq!(
            sqlite_url_from_path(unix_like),
            "sqlite:////tmp/partstow data/partstow.db"
        );
    }

    #[test]
    fn masks_passwords_in_database_urls() {
        assert_eq!(
            mask_url_credentials("mysql+pymysql://alice:s3cr3t@127.0.0.1:3306/partstow?charset=utf8mb4"),
            "mysql+pymysql://alice:***@127.0.0.1:3306/partstow?charset=utf8mb4"
        );
        assert_eq!(
            mask_url_credentials("sqlite:////home/user/partstow.db"),
            "sqlite:////home/user/partstow.db"
        );
    }

    #[test]
    fn bootstraps_and_inspects_server_config_in_app_config_dir() {
        let dir = std::env::temp_dir().join(format!("ps-cfg-test-{}", std::process::id()));
        let _ = fs::remove_dir_all(&dir);
        let cfg_path = dir.join("server.json");
        let default_url = "sqlite:////tmp/default.db";
        ensure_default_server_config(&cfg_path, default_url).unwrap();

        assert!(cfg_path.is_file());
        let (backend, masked) = inspect_config_summary(&cfg_path, default_url);
        assert_eq!(backend, "sqlite");
        assert_eq!(masked, default_url);

        fs::write(
            &cfg_path,
            r#"{"database":{"url":"mysql+pymysql://dev:pass123@db.host:3306/partstow"}}"#,
        )
        .unwrap();
        let (backend2, masked2) = inspect_config_summary(&cfg_path, default_url);
        assert_eq!(backend2, "mysql");
        assert_eq!(masked2, "mysql+pymysql://dev:***@db.host:3306/partstow");

        let _ = fs::remove_dir_all(&dir);
    }
}
