use serde::{Deserialize, Serialize};
use std::{
    collections::{hash_map::DefaultHasher, BTreeSet, HashMap},
    fs::{self, File},
    hash::{Hash, Hasher},
    io::Read as IoRead,
    path::{Path, PathBuf},
    time::UNIX_EPOCH,
};
use tauri::{AppHandle, Manager};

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
    // Category from the categorizer sidecar, if the folder is categorized.
    category: Option<String>,
}

#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
struct ScanResult {
    images: Vec<ImageInfo>,
    // Categories present among the scanned images (sidecar order first).
    categories: Vec<String>,
    // True when a categorizer sidecar was found and parsed.
    categorized: bool,
    // True when at least one image has no category (offer an "Uncategorized" filter).
    has_uncategorized: bool,
}

fn collect_images(
    root: &Path,
    dir: &Path,
    depth: usize,
    out: &mut Vec<ImageInfo>,
) {
    if out.len() >= MAX_IMAGES {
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
        });
    }
    subdirs.sort();
    for sub in subdirs {
        collect_images(root, &sub, depth + 1, out);
    }
}

// `categorized` selects the mode: in categorized mode we read the
// .image-categorizer.json sidecar at `folder` (the categorizer's root) and tag
// each image with its category; in folder mode we skip the sidecar (and the
// per-file hashing) entirely.
#[tauri::command]
async fn list_images(folder: String, categorized: bool) -> Result<ScanResult, String> {
    tauri::async_runtime::spawn_blocking(move || {
        let root = PathBuf::from(&folder);
        if !root.is_dir() {
            return Err(format!("Not a folder: {folder}"));
        }
        let mut images = Vec::new();
        collect_images(&root, &root, 0, &mut images);

        // Apply categorizer categories only in categorized mode, and only if the
        // chosen root actually has a sidecar.
        let sidecar = if categorized {
            fs::read_to_string(root.join(CATEGORIZER_SIDECAR_FILE_NAME))
                .ok()
                .and_then(|raw| serde_json::from_str::<CategorizerSidecar>(&raw).ok())
        } else {
            None
        };

        let mut categories: Vec<String> = Vec::new();
        let mut categorized_ok = false;
        let mut has_uncategorized = false;

        if let Some(sidecar) = sidecar {
            categorized_ok = true;
            let mut present: BTreeSet<String> = BTreeSet::new();
            for img in images.iter_mut() {
                let path = Path::new(&img.path);
                let category = fs::metadata(path)
                    .ok()
                    .and_then(|meta| categorizer_hash_file(path, meta.len()))
                    .and_then(|hash| sidecar.images.get(&hash))
                    .and_then(|record| record.category.clone());
                match category {
                    Some(cat) => {
                        present.insert(cat.clone());
                        img.category = Some(cat);
                    }
                    None => has_uncategorized = true,
                }
            }
            // Preserve the sidecar's category order, then any extras alphabetically.
            for cat in &sidecar.categories {
                if present.remove(cat) {
                    categories.push(cat.clone());
                }
            }
            categories.extend(present.into_iter());
        }

        Ok(ScanResult {
            images,
            categories,
            categorized: categorized_ok,
            has_uncategorized,
        })
    })
    .await
    .map_err(|e| format!("Scan failed: {e}"))?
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
    fs::write(path, data).map_err(|e| format!("Failed to save settings: {e}"))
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
            load_settings,
            save_settings
        ])
        .run(tauri::generate_context!())
        .expect("error while running tauri application");
}
