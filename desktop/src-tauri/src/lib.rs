mod http_uds;
mod sidecar;

use std::path::PathBuf;

use base64::{engine::general_purpose::STANDARD, Engine as _};
use serde::Serialize;
use tauri::Manager;
use tauri_plugin_dialog::{DialogExt, FilePath};

use crate::http_uds::{ApiRequestPayload, ApiResponsePayload};
use crate::sidecar::{DesktopInfo, SidecarManager};

#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
struct SaveExportResult {
    saved: bool,
    path: Option<String>,
}

#[tauri::command]
async fn api_request(
    sidecar: tauri::State<'_, SidecarManager>,
    request: ApiRequestPayload,
) -> Result<ApiResponsePayload, String> {
    sidecar.send_api_request(request).await
}

#[tauri::command]
async fn get_desktop_info(
    app: tauri::AppHandle,
    sidecar: tauri::State<'_, SidecarManager>,
) -> Result<DesktopInfo, String> {
    Ok(sidecar.desktop_info(app.package_info().version.to_string()))
}

#[tauri::command]
async fn restart_backend(
    app: tauri::AppHandle,
    sidecar: tauri::State<'_, SidecarManager>,
) -> Result<DesktopInfo, String> {
    sidecar.restart_and_wait(app.package_info().version.to_string()).await
}

#[tauri::command]
async fn save_export_file(
    app: tauri::AppHandle,
    filename: String,
    content_base64: String,
) -> Result<SaveExportResult, String> {
    let bytes = STANDARD
        .decode(content_base64)
        .map_err(|err| format!("Invalid export payload: {err}"))?;
    let safe_name = PathBuf::from(&filename)
        .file_name()
        .map(|s| s.to_string_lossy().to_string())
        .filter(|s| !s.is_empty())
        .unwrap_or_else(|| "partstow-export.csv".into());

    let app_clone = app.clone();
    let picked = tauri::async_runtime::spawn_blocking(move || {
        app_clone
            .dialog()
            .file()
            .set_file_name(&safe_name)
            .blocking_save_file()
    })
    .await
    .map_err(|err| format!("Export dialog task failed: {err}"))?;

    let Some(file_path) = picked else {
        return Ok(SaveExportResult {
            saved: false,
            path: None,
        });
    };

    let dest: PathBuf = match file_path {
        FilePath::Path(p) => p,
        FilePath::Url(url) => url
            .to_file_path()
            .map_err(|_| "Selected export target is not a writable local file path".to_string())?,
    };
    std::fs::write(&dest, &bytes)
        .map_err(|err| format!("Failed writing {}: {err}", dest.display()))?;

    Ok(SaveExportResult {
        saved: true,
        path: Some(dest.display().to_string()),
    })
}

#[cfg_attr(mobile, tauri::mobile_entry_point)]
pub fn run() {
    let app = tauri::Builder::default()
        .plugin(tauri_plugin_dialog::init())
        .plugin(tauri_plugin_fs::init())
        .setup(|app| {
            let app_data_dir = app.path().app_data_dir()?;
            let app_config_dir = app.path().app_config_dir()?;
            let manager =
                SidecarManager::start(app_data_dir, app_config_dir).map_err(std::io::Error::other)?;
            app.manage(manager.clone());

            #[cfg(unix)]
            {
                use tokio::signal::unix::{signal, SignalKind};
                for kind in [SignalKind::terminate(), SignalKind::interrupt()] {
                    let handle = app.handle().clone();
                    let sidecar = manager.clone();
                    tauri::async_runtime::spawn(async move {
                        if let Ok(mut sig) = signal(kind) {
                            sig.recv().await;
                            sidecar.shutdown();
                            handle.exit(0);
                        }
                    });
                }
            }

            Ok(())
        })
        .invoke_handler(tauri::generate_handler![
            api_request,
            get_desktop_info,
            restart_backend,
            save_export_file
        ])
        .build(tauri::generate_context!())
        .expect("error while building PartStow desktop application");

    app.run(|app_handle, event| {
        if matches!(event, tauri::RunEvent::Exit) {
            if let Some(sidecar) = app_handle.try_state::<SidecarManager>() {
                sidecar.shutdown();
            }
        }
    });
}
