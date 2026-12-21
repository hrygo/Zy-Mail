//! Downloads from the desktop main WebView.
//!
//! Wry's WebKit/WebView2 backends cancel a download when the webview has no
//! download handler installed. Tauri only exposes that handler on the window
//! builder, so the main window is created in `setup` from its config entry and
//! gets this handler attached here.

use std::path::{Path, PathBuf};

use tauri::webview::DownloadEvent;
use tauri::{Runtime, Webview};

/// Allows a main-window download and picks a collision-safe destination.
///
/// The webview suggests the user's normal Downloads folder plus the response
/// filename. Keep that location, but never overwrite an existing file.
pub fn handle_main_window_download<R: Runtime>(
    _webview: Webview<R>,
    event: DownloadEvent<'_>,
) -> bool {
    match event {
        DownloadEvent::Requested { destination, .. } => {
            *destination = available_download_destination(destination);
            tracing::info!("Desktop download requested");
            true
        }
        DownloadEvent::Finished { success, .. } => {
            tracing::info!(success, "Desktop download finished");
            true
        }
        _ => true,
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
}
