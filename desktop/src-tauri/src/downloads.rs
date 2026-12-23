//! Downloads from the desktop main WebView.
//!
//! Wry's WebKit/WebView2 backends cancel a download when the webview has no
//! download handler installed. Tauri only exposes that handler on the window
//! builder, so the main window is created in `setup` from its config entry and
//! gets this handler attached here.

use serde::Serialize;
use std::collections::{HashMap, VecDeque};
use std::path::{Path, PathBuf};
use std::sync::Mutex;

use tauri::webview::DownloadEvent;
use tauri::{Emitter, Manager, Runtime, Webview};

pub const DOWNLOAD_FINISHED_EVENT: &str = "zymail://download-finished";
const MAX_TRACKED_DOWNLOAD_URLS: usize = 64;
const MAX_PENDING_PER_URL: usize = 4;

#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct DownloadFinishedEvent {
    pub schema_version: u8,
    pub success: bool,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub path: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub file_name: Option<String>,
}

/// Keeps the collision-safe destination chosen at request time. On macOS Wry
/// reports no final path in `Finished`, so this bounded in-memory correlation
/// is what lets the WebUI offer "show in folder" without trusting a path from
/// page JavaScript.
#[derive(Default)]
pub struct DownloadTracker {
    destinations: Mutex<HashMap<String, VecDeque<PathBuf>>>,
}

impl DownloadTracker {
    fn remember(&self, url: &str, destination: PathBuf) {
        let mut destinations = self
            .destinations
            .lock()
            .unwrap_or_else(|poisoned| poisoned.into_inner());
        if !destinations.contains_key(url) && destinations.len() >= MAX_TRACKED_DOWNLOAD_URLS {
            if let Some(key) = destinations.keys().next().cloned() {
                destinations.remove(&key);
            }
        }
        let queue = destinations.entry(url.to_string()).or_default();
        if queue.len() >= MAX_PENDING_PER_URL {
            queue.pop_front();
        }
        queue.push_back(destination);
    }

    fn take(&self, url: &str) -> Option<PathBuf> {
        let mut destinations = self
            .destinations
            .lock()
            .unwrap_or_else(|poisoned| poisoned.into_inner());
        let destination = destinations.get_mut(url).and_then(VecDeque::pop_front);
        if destinations.get(url).is_some_and(VecDeque::is_empty) {
            destinations.remove(url);
        }
        destination
    }
}

/// Allows a main-window download and picks a collision-safe destination.
///
/// The webview suggests the user's normal Downloads folder plus the response
/// filename. Keep that location, but never overwrite an existing file.
pub fn handle_main_window_download<R: Runtime>(
    webview: Webview<R>,
    event: DownloadEvent<'_>,
) -> bool {
    match event {
        DownloadEvent::Requested { url, destination } => {
            *destination = available_download_destination(destination);
            if let Some(tracker) = webview.try_state::<DownloadTracker>() {
                tracker.remember(url.as_str(), destination.clone());
            }
            tracing::info!("Desktop download requested");
            true
        }
        DownloadEvent::Finished { url, path, success } => {
            let tracked_path = webview
                .try_state::<DownloadTracker>()
                .and_then(|tracker| tracker.take(url.as_str()));
            let resolved_path = path.or(tracked_path);
            let _ = webview.emit(
                DOWNLOAD_FINISHED_EVENT,
                finished_event(success, resolved_path),
            );
            tracing::info!(success, "Desktop download finished");
            true
        }
        _ => true,
    }
}

fn finished_event(success: bool, resolved_path: Option<PathBuf>) -> DownloadFinishedEvent {
    let file_name = resolved_path
        .as_deref()
        .and_then(Path::file_name)
        .map(|value| value.to_string_lossy().into_owned());
    DownloadFinishedEvent {
        schema_version: 1,
        success,
        path: if success {
            resolved_path
                .as_deref()
                .map(|path| path.to_string_lossy().into_owned())
        } else {
            None
        },
        file_name,
    }
}

/// Returns `destination` when it is free, otherwise the first numbered
/// `<stem> (n)<ext>` sibling that does not exist.
fn available_download_destination(destination: &Path) -> PathBuf {
    if !destination.exists() {
        return destination.to_path_buf();
    }
    let parent = destination.parent().unwrap_or_else(|| Path::new(""));
    let stem = destination
        .file_stem()
        .map(|value| value.to_string_lossy().into_owned())
        .unwrap_or_else(|| "download".to_string());
    let extension = destination
        .extension()
        .map(|value| format!(".{}", value.to_string_lossy()))
        .unwrap_or_default();
    let mut index = 1_u32;
    loop {
        let candidate = parent.join(format!("{stem} ({index}){extension}"));
        if !candidate.exists() {
            return candidate;
        }
        index += 1;
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::fs;

    #[test]
    fn keeps_the_suggested_destination_when_it_is_free() {
        let dir = tempfile::tempdir().unwrap();
        let destination = dir.path().join("invoice.pdf");
        assert_eq!(available_download_destination(&destination), destination);
    }

    #[test]
    fn adds_a_numbered_suffix_instead_of_overwriting_an_existing_file() {
        let dir = tempfile::tempdir().unwrap();
        let first = dir.path().join("invoice.pdf");
        let second = dir.path().join("invoice (1).pdf");
        fs::write(&first, b"existing").unwrap();
        fs::write(&second, b"existing").unwrap();

        assert_eq!(
            available_download_destination(&first),
            dir.path().join("invoice (2).pdf")
        );
    }

    #[test]
    fn preserves_multi_part_extensions_and_extensionless_names() {
        let dir = tempfile::tempdir().unwrap();
        let archive = dir.path().join("backup.tar.gz");
        let notes = dir.path().join("README");
        fs::write(&archive, b"existing").unwrap();
        fs::write(&notes, b"existing").unwrap();

        assert_eq!(
            available_download_destination(&archive),
            dir.path().join("backup.tar (1).gz")
        );
        assert_eq!(
            available_download_destination(&notes),
            dir.path().join("README (1)")
        );
    }

    #[test]
    fn tracker_pairs_each_request_with_its_finished_destination() {
        let tracker = DownloadTracker::default();
        tracker.remember("https://mail.example/a", PathBuf::from("/Downloads/a.pdf"));
        tracker.remember(
            "https://mail.example/a",
            PathBuf::from("/Downloads/a (1).pdf"),
        );
        tracker.remember("https://mail.example/b", PathBuf::from("/Downloads/b.pdf"));

        assert_eq!(
            tracker.take("https://mail.example/a"),
            Some(PathBuf::from("/Downloads/a.pdf"))
        );
        assert_eq!(
            tracker.take("https://mail.example/a"),
            Some(PathBuf::from("/Downloads/a (1).pdf"))
        );
        assert_eq!(tracker.take("https://mail.example/a"), None);
        assert_eq!(
            tracker.take("https://mail.example/b"),
            Some(PathBuf::from("/Downloads/b.pdf"))
        );
    }

    #[test]
    fn finished_event_exposes_a_file_name_but_omits_the_path_on_failure() {
        let failed = finished_event(false, Some(PathBuf::from("/Downloads/report.pdf")));
        assert_eq!(failed.schema_version, 1);
        assert!(!failed.success);
        assert_eq!(failed.file_name.as_deref(), Some("report.pdf"));
        assert_eq!(failed.path, None);

        let delivered = finished_event(true, Some(PathBuf::from("/Downloads/report.pdf")));
        assert_eq!(delivered.path.as_deref(), Some("/Downloads/report.pdf"));
        let json = serde_json::to_string(&delivered).unwrap();
        assert!(json.contains("\"schemaVersion\":1"));
        assert!(json.contains("\"fileName\":\"report.pdf\""));
    }
}
