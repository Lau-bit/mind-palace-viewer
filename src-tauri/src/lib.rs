use serde::{Deserialize, Serialize};
use std::{
    collections::{hash_map::DefaultHasher, BTreeSet, HashMap},
    fs::{self, File},
    hash::{Hash, Hasher},
    io::Read as IoRead,
    path::{Path, PathBuf},
    sync::atomic::{AtomicBool, Ordering},
    time::{Instant, UNIX_EPOCH},
};
use tauri::{AppHandle, Emitter, Manager};

// Shared with the other viewers, which also set labels; this one only reads them.
#[allow(dead_code)]
mod media_labels;

// Set by the `cancel_scan` command; polled by the scan loops so a slow scan can
// be aborted from the UI. `list_images` clears it when a new scan starts.
static SCAN_CANCEL: AtomicBool = AtomicBool::new(false);

// How often (at most) the scan emits a progress event, in milliseconds.
const SCAN_PROGRESS_INTERVAL_MS: u128 = 80;

// image-categorizer-tauri writes this sidecar in the root of a categorized
// folder. It maps a content hash of each image to a category. The hash MUST
// match the categorizer's own `hash_file` (size + first 64KB via DefaultHasher),
// so both apps need the same Rust toolchain for the hashes to line up.
const CATEGORIZER_SIDECAR_FILE_NAME: &str = ".image-categorizer.json";
const CATEGORIZER_HASH_SAMPLE_BYTES: usize = 65536;

#[derive(Debug, Default, Deserialize)]
#[serde(rename_all = "camelCase")]
struct CategorizerImageRecord {
    #[serde(default)]
    category: Option<String>,
}

#[derive(Debug, Default, Deserialize)]
#[serde(rename_all = "camelCase")]
struct CategorizerSidecar {
    #[serde(default)]
    categories: Vec<String>,
    #[serde(default)]
    images: HashMap<String, CategorizerImageRecord>,
}

fn categorizer_hash_file(path: &Path, size: u64) -> Option<String> {
    let mut file = File::open(path).ok()?;
    let mut buffer = vec![0u8; CATEGORIZER_HASH_SAMPLE_BYTES.min(size as usize).max(1)];
    let read = file.read(&mut buffer).ok()?;
    let mut hasher = DefaultHasher::new();
    size.hash(&mut hasher);
    buffer[..read].hash(&mut hasher);
    Some(format!("{:016x}", hasher.finish()))
}

#[cfg(windows)]
use tauri::WebviewWindow;
#[cfg(windows)]
use windows_sys::Win32::Graphics::Dwm::DwmSetWindowAttribute;

// DWM attributes (Windows 11 22000+). Overriding the caption/border colours
// replaces the Windows accent ("highlight") colour on the title bar with the
// app's own dark theme.
#[cfg(windows)]
const DWMWA_BORDER_COLOR: u32 = 34;
#[cfg(windows)]
const DWMWA_CAPTION_COLOR: u32 = 35;
#[cfg(windows)]
const DWMWA_TEXT_COLOR: u32 = 36;

// COLORREF values are 0x00BBGGRR.
#[cfg(windows)]
const CAPTION_COLOR: u32 = 0x000D_0705; // #05070D — matches the window background
#[cfg(windows)]
const TEXT_COLOR: u32 = 0x00F2_E2D7; // #D7E2F2 — light caption text

#[cfg(windows)]
fn apply_titlebar_theme(window: &WebviewWindow) {
    let Ok(hwnd) = window.hwnd() else { return };
    let set = |attr: u32, value: u32| unsafe {
        DwmSetWindowAttribute(
            hwnd.0 as _,
            attr,
            (&value as *const u32).cast(),
            std::mem::size_of::<u32>() as u32,
        );
    };
    set(DWMWA_CAPTION_COLOR, CAPTION_COLOR);
    set(DWMWA_BORDER_COLOR, CAPTION_COLOR);
    set(DWMWA_TEXT_COLOR, TEXT_COLOR);
}

const IMAGE_EXTS: &[&str] = &[
    "jpg", "jpeg", "png", "gif", "bmp", "webp", "svg", "ico", "avif", "tif", "tiff",
];
// Cap recursion so a folder picked at C:\ doesn't walk the whole disk.
const MAX_SCAN_DEPTH: usize = 6;
// Cap total images so a giant library doesn't exhaust GPU memory in the scene.
// Textures stream in lazily on the frontend, so the structure itself can be huge.
const MAX_IMAGES: usize = 10000;

fn is_image_path(path: &Path) -> bool {
    path.extension()
        .and_then(|ext| ext.to_str())
        .map(|ext| IMAGE_EXTS.iter().any(|c| c.eq_ignore_ascii_case(ext)))
        .unwrap_or(false)
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
struct ImageInfo {
    path: String,
    name: String,
    // Folder of the file relative to the chosen root ("" for the root itself).
    // Used to group images into floors/wings of the tower.
    rel_dir: String,
    modified_ms: u64,
    // The type it is listed under (`media_labels::Labels::of`), if the folder is
    // categorized. None = the categorizer has not sorted it at all.
    category: Option<String>,
    // NSFW level, people, amount of text...; "not checked" outside a library.
    #[serde(flatten)]
    label: media_labels::Label,
}

#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
struct ScanResult {
    images: Vec<ImageInfo>,
    // True when the folder has more images than MAX_IMAGES; the rest are not read.
    truncated: bool,
    // Categories present among the scanned images (sidecar order first).
    categories: Vec<String>,
    // True in categorized mode when the folder is in a categorized library.
    categorized: bool,
    // True when at least one image has no category (offer an "Uncategorized" filter).
    has_uncategorized: bool,
    // The categorizer's types once its new sorting is in use; empty before that.
    types: Vec<String>,
    // Names a type had before (`media_labels::Labels::came_from`).
    came_from: HashMap<String, Vec<String>>,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
struct ScanProgress {
    // "scanning" while walking the tree (total unknown), "categorizing" while
    // hashing files against the sidecar (total known).
    phase: String,
    found: usize,
    done: usize,
    total: usize,
}

// Throttled progress emit + cancel poll, shared by both scan phases. Returns
// true if the scan should keep going, false if cancellation was requested.
fn pump(app: &AppHandle, last: &mut Instant, progress: ScanProgress) -> bool {
    if last.elapsed().as_millis() >= SCAN_PROGRESS_INTERVAL_MS {
        *last = Instant::now();
        let _ = app.emit("scan-progress", progress);
        if SCAN_CANCEL.load(Ordering::Relaxed) {
            return false;
        }
    }
    true
}

fn collect_images(
    root: &Path,
    dir: &Path,
    depth: usize,
    out: &mut Vec<ImageInfo>,
    app: &AppHandle,
    last: &mut Instant,
    truncated: &mut bool,
) {
    if *truncated || SCAN_CANCEL.load(Ordering::Relaxed) {
        return;
    }
    let Ok(entries) = fs::read_dir(dir) else {
        return;
    };
    let mut subdirs: Vec<PathBuf> = Vec::new();
    for entry in entries.filter_map(Result::ok) {
        let path = entry.path();
        let name = path
            .file_name()
            .map(|v| v.to_string_lossy().to_string())
            .unwrap_or_default();
        if name.starts_with('.') {
            continue;
        }
        if path.is_dir() {
            if depth < MAX_SCAN_DEPTH {
                subdirs.push(path);
            }
            continue;
        }
        if !path.is_file() || !is_image_path(&path) {
            continue;
        }
        if out.len() >= MAX_IMAGES {
            *truncated = true;
            return;
        }
        let metadata = fs::metadata(&path).ok();
        let modified_ms = metadata
            .as_ref()
            .and_then(|m| m.modified().ok())
            .and_then(|t| t.duration_since(UNIX_EPOCH).ok())
            .map(|d| d.as_millis() as u64)
            .unwrap_or_default();
        let rel_dir = dir
            .strip_prefix(root)
            .ok()
            .map(|p| p.to_string_lossy().replace('\\', "/"))
            .unwrap_or_default();
        out.push(ImageInfo {
            path: path.to_string_lossy().to_string(),
            name,
            rel_dir,
            modified_ms,
            category: None,
            label: media_labels::Label::default(),
        });
        if !pump(
            app,
            last,
            ScanProgress { phase: "scanning".into(), found: out.len(), done: 0, total: 0 },
        ) {
            return;
        }
    }
    subdirs.sort();
    for sub in subdirs {
        if SCAN_CANCEL.load(Ordering::Relaxed) {
            return;
        }
        collect_images(root, &sub, depth + 1, out, app, last, truncated);
    }
}

// The categorized library a folder is in: the folder itself or one above it.
fn library_of(folder: &Path) -> Option<PathBuf> {
    folder
        .ancestors()
        .find(|dir| {
            dir.join(CATEGORIZER_SIDECAR_FILE_NAME).is_file()
                || dir.join(media_labels::DB_FILE_NAME).is_file()
        })
        .map(Path::to_path_buf)
}

// Empty if the library has none. One that cannot be read is an error: its images
// would otherwise look like nobody had ever checked them.
fn read_sidecar(root: &Path) -> Result<CategorizerSidecar, String> {
    let path = root.join(CATEGORIZER_SIDECAR_FILE_NAME);
    if !path.is_file() {
        return Ok(CategorizerSidecar::default());
    }
    fs::read_to_string(&path)
        .map_err(|e| e.to_string())
        .and_then(|raw| serde_json::from_str(&raw).map_err(|e| e.to_string()))
        .map_err(|e| format!("The image categories cannot be read: {e}"))
}

// What an image is listed under. None = never sorted ("Uncategorized").
fn listed_under(kind: String, sorted: bool, filed: bool) -> Option<String> {
    (sorted || filed).then_some(kind)
}

// `categorized` selects the mode: in categorized mode each image is tagged with
// its type and labels, from the library `folder` is the root or a part of. In
// folder mode there are no types, but images of a categorized library still get
// their labels, so the NSFW levels count there too; a folder outside any library
// skips the per-file hashing entirely.
// The string returned when the user cancels a scan; the frontend treats this
// specially (quiet revert) instead of showing it as an error.
const SCAN_CANCELED: &str = "__scan_canceled__";

#[tauri::command]
fn cancel_scan() {
    SCAN_CANCEL.store(true, Ordering::Relaxed);
}

#[tauri::command]
async fn list_images(
    app: AppHandle,
    folder: String,
    categorized: bool,
) -> Result<ScanResult, String> {
    // Clear any leftover request before starting this scan.
    SCAN_CANCEL.store(false, Ordering::Relaxed);
    tauri::async_runtime::spawn_blocking(move || {
        let root = PathBuf::from(&folder);
        if !root.is_dir() {
            return Err(format!("Not a folder: {folder}"));
        }
        let mut images = Vec::new();
        let mut last = Instant::now();
        let mut truncated = false;
        collect_images(&root, &root, 0, &mut images, &app, &mut last, &mut truncated);
        if SCAN_CANCEL.load(Ordering::Relaxed) {
            return Err(SCAN_CANCELED.to_string());
        }

        let mut categories: Vec<String> = Vec::new();
        let mut types: Vec<String> = Vec::new();
        let mut came_from = HashMap::new();
        let mut categorized_ok = false;
        let mut has_uncategorized = false;

        if let Some(library) = library_of(&root) {
            let labels = media_labels::load(&library)?;
            // Sorted by type, the library does not need its older label file.
            let sidecar = if labels.sorted() { CategorizerSidecar::default() } else { read_sidecar(&library)? };
            categorized_ok = categorized;
            let mut present: BTreeSet<String> = BTreeSet::new();
            let total = images.len();
            let mut last = Instant::now();
            for (i, img) in images.iter_mut().enumerate() {
                let path = Path::new(&img.path);
                let hash = fs::metadata(path)
                    .ok()
                    .and_then(|meta| categorizer_hash_file(path, meta.len()));
                let filed = hash
                    .as_ref()
                    .and_then(|hash| sidecar.images.get(hash))
                    .and_then(|record| record.category.as_deref());
                let (kind, label) = labels.of(hash.as_deref(), filed);
                img.label = label;
                if categorized {
                    img.category = listed_under(kind, labels.sorted(), filed.is_some());
                    match &img.category {
                        Some(kind) => {
                            present.insert(kind.clone());
                        }
                        None => has_uncategorized = true,
                    }
                }
                if !pump(
                    &app,
                    &mut last,
                    ScanProgress { phase: "categorizing".into(), found: total, done: i + 1, total },
                ) {
                    return Err(SCAN_CANCELED.to_string());
                }
            }
            // Keep the categorizer's order, then any extras alphabetically.
            for cat in labels.list(&sidecar.categories) {
                if present.remove(&cat) {
                    categories.push(cat);
                }
            }
            // An older category that only named an NSFW level is no type to choose:
            // the levels decide about those images.
            if !labels.sorted() {
                present.remove(media_labels::NO_TYPE);
            }
            categories.extend(present);
            if categorized {
                types = labels.types;
                came_from = labels.came_from;
            }
        }

        Ok(ScanResult {
            images,
            truncated,
            categories,
            categorized: categorized_ok,
            has_uncategorized,
            types,
            came_from,
        })
    })
    .await
    .map_err(|e| format!("Scan failed: {e}"))?
}

// Reveal a file in the OS file manager with the file itself selected. On
// Windows `explorer /select,<path>` highlights the file; explorer exits with a
// non-zero status even on success, so we only fail if it can't be spawned.
#[tauri::command]
fn show_in_folder(path: String) -> Result<(), String> {
    let target = PathBuf::from(&path);
    if !target.exists() {
        return Err(format!("File not found: {path}"));
    }
    #[cfg(windows)]
    {
        use std::os::windows::process::CommandExt;
        // explorer wants `/select,"<path>"` with only the path quoted. Command's
        // normal arg quoting would wrap the whole `/select,<path>` token in one
        // pair of quotes, which explorer can't parse — it then silently falls
        // back to opening a default folder (e.g. Documents). raw_arg appends the
        // exact, unescaped command line we need instead.
        let arg = format!("/select,\"{}\"", path.replace('/', "\\"));
        std::process::Command::new("explorer")
            .raw_arg(arg)
            .spawn()
            .map_err(|e| format!("Failed to open file manager: {e}"))?;
    }
    #[cfg(target_os = "macos")]
    {
        std::process::Command::new("open")
            .args(["-R", &path])
            .spawn()
            .map_err(|e| format!("Failed to open file manager: {e}"))?;
    }
    #[cfg(all(unix, not(target_os = "macos")))]
    {
        // No universal "select file" on Linux; open the containing folder.
        let dir = target.parent().unwrap_or(&target).to_string_lossy().to_string();
        std::process::Command::new("xdg-open")
            .arg(dir)
            .spawn()
            .map_err(|e| format!("Failed to open file manager: {e}"))?;
    }
    Ok(())
}

fn settings_path(app: &AppHandle) -> Result<PathBuf, String> {
    Ok(app
        .path()
        .app_data_dir()
        .map_err(|e| format!("Failed to resolve app data dir: {e}"))?
        .join("settings.json"))
}

#[tauri::command]
fn load_settings(app: AppHandle) -> serde_json::Value {
    settings_path(&app)
        .ok()
        .and_then(|p| fs::read_to_string(p).ok())
        .and_then(|d| serde_json::from_str::<serde_json::Value>(&d).ok())
        .unwrap_or_else(|| serde_json::json!({}))
}

#[tauri::command]
fn save_settings(app: AppHandle, settings: serde_json::Value) -> Result<(), String> {
    let path = settings_path(&app)?;
    if let Some(parent) = path.parent() {
        fs::create_dir_all(parent)
            .map_err(|e| format!("Failed to create settings dir: {e}"))?;
    }
    let data = serde_json::to_string_pretty(&settings)
        .map_err(|e| format!("Failed to serialize settings: {e}"))?;
    write_whole(&path, &data).map_err(|e| format!("Failed to save settings: {e}"))
}

// Written beside the file and then put in its place, so that a crash or a full disk
// halfway leaves the old settings instead of a broken file, which reads as none.
fn write_whole(path: &Path, data: &str) -> std::io::Result<()> {
    let unfinished = path.with_extension("json.tmp");
    fs::write(&unfinished, data)?;
    fs::rename(&unfinished, path)
}

#[cfg_attr(mobile, tauri::mobile_entry_point)]
pub fn run() {
    tauri::Builder::default()
        .plugin(tauri_plugin_dialog::init())
        .setup(|_app| {
            #[cfg(windows)]
            if let Some(window) = _app.get_webview_window("main") {
                apply_titlebar_theme(&window);
            }
            Ok(())
        })
        .invoke_handler(tauri::generate_handler![
            list_images,
            cancel_scan,
            show_in_folder,
            load_settings,
            save_settings
        ])
        .run(tauri::generate_context!())
        .expect("error while running tauri application");
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn only_images_nobody_sorted_are_uncategorized() {
        assert_eq!(listed_under("Low Text".into(), false, true).as_deref(), Some("Low Text"));
        assert_eq!(listed_under(media_labels::NO_TYPE.into(), false, false), None);
        assert_eq!(
            listed_under(media_labels::NO_TYPE.into(), true, false).as_deref(),
            Some(media_labels::NO_TYPE)
        );
    }

    #[test]
    fn settings_are_replaced_whole() {
        let root = std::env::temp_dir().join(format!("mind-palace-settings-{}", std::process::id()));
        fs::create_dir_all(&root).unwrap();
        let path = root.join("settings.json");
        write_whole(&path, "a longer first version").unwrap();
        write_whole(&path, "second").unwrap();
        assert_eq!(fs::read_to_string(&path).unwrap(), "second");
        assert_eq!(fs::read_dir(&root).unwrap().count(), 1, "nothing is left beside it");
        let _ = fs::remove_dir_all(&root);
    }

    #[test]
    fn a_folder_inside_a_library_finds_it_and_a_broken_sidecar_is_an_error() {
        let root = std::env::temp_dir().join(format!("mind-palace-library-{}", std::process::id()));
        let inner = root.join("2026").join("12");
        fs::create_dir_all(&inner).unwrap();
        assert_eq!(library_of(&inner), None);
        assert!(read_sidecar(&root).unwrap().images.is_empty());
        fs::write(root.join(CATEGORIZER_SIDECAR_FILE_NAME), "{ broken").unwrap();
        assert_eq!(library_of(&inner), Some(root.clone()));
        assert!(read_sidecar(&root).is_err());
        let _ = fs::remove_dir_all(&root);
    }
}
