use serde::{Deserialize, Serialize};
use std::{
    collections::{hash_map::DefaultHasher, BTreeSet, HashMap},
    fs::{self, File},
    hash::{Hash, Hasher},
    io::Read as IoRead,
    path::{Path, PathBuf},
    sync::atomic::{AtomicBool, AtomicUsize, Ordering},
    thread,
    time::{Duration, Instant, UNIX_EPOCH},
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
// Only a guard against handing the window an endless list. How many images one scene
// can hold is the frontend's limit (MAX_SHOWN), taken from everything found here: a low
// limit here would leave whole folders out of "random sample" and "newest first".
const MAX_IMAGES: usize = 300_000;
// Threads that read files to hash them. Most of that time is spent waiting for the disk.
const HASH_THREADS: usize = 8;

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
    // hashing the files whose hash is not known yet (total known).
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

// Every image under `dir`, in folder order. `keep_going` is told how many were found
// and says false to stop. Returns false when it was stopped.
fn collect_images(
    dir: &Path,
    depth: usize,
    limit: usize,
    out: &mut Vec<ImageInfo>,
    truncated: &mut bool,
    keep_going: &mut dyn FnMut(usize) -> bool,
) -> bool {
    let Ok(entries) = fs::read_dir(dir) else {
        return true;
    };
    let mut subdirs: Vec<PathBuf> = Vec::new();
    for entry in entries.filter_map(Result::ok) {
        let name = entry.file_name().to_string_lossy().to_string();
        if name.starts_with('.') {
            continue;
        }
        // Windows lists these with the name, so no file has to be asked. Only a link
        // has to be followed to what it points at.
        let metadata = match entry.metadata() {
            Ok(own) if !own.is_symlink() => own,
            _ => match fs::metadata(entry.path()) {
                Ok(target) => target,
                Err(_) => continue,
            },
        };
        let path = entry.path();
        if metadata.is_dir() {
            if depth < MAX_SCAN_DEPTH {
                subdirs.push(path);
            }
            continue;
        }
        if !metadata.is_file() || !is_image_path(&path) {
            continue;
        }
        if out.len() >= limit {
            *truncated = true;
            return true;
        }
        let modified_ms = metadata
            .modified()
            .ok()
            .and_then(|t| t.duration_since(UNIX_EPOCH).ok())
            .map(|d| d.as_millis() as u64)
            .unwrap_or_default();
        out.push(ImageInfo {
            path: path.to_string_lossy().to_string(),
            name,
            modified_ms,
            category: None,
            label: media_labels::Label::default(),
        });
        if !keep_going(out.len()) {
            return false;
        }
    }
    subdirs.sort();
    for sub in subdirs {
        if !collect_images(&sub, depth + 1, limit, out, truncated, keep_going) {
            return false;
        }
        if *truncated {
            break;
        }
    }
    true
}

// The hash of every image the categorizer has met, by its path in the library (forward
// slashes), and when it was first labelled, in seconds. Empty if it never wrote that down.
fn known_files(library: &Path) -> HashMap<String, (String, u64)> {
    let read = || -> rusqlite::Result<HashMap<String, (String, u64)>> {
        let db = rusqlite::Connection::open_with_flags(
            library.join(media_labels::DB_FILE_NAME),
            rusqlite::OpenFlags::SQLITE_OPEN_READ_ONLY | rusqlite::OpenFlags::SQLITE_OPEN_NO_MUTEX,
        )?;
        db.busy_timeout(Duration::from_secs(5))?;
        let mut statement = db.prepare(
            "SELECT files.path, files.hash, COALESCE(CAST(strftime('%s', MIN(labels.at)) AS INTEGER), 0)
             FROM files JOIN labels ON labels.hash = files.hash GROUP BY files.hash",
        )?;
        let rows = statement.query_map([], |row| {
            Ok((row.get(0)?, (row.get(1)?, row.get::<_, i64>(2)?.max(0) as u64)))
        })?;
        rows.collect()
    };
    read().unwrap_or_default()
}

// The hash the categorizer has for this file, unless the file was changed since it was
// labelled: other content under the same name must not get the old labels.
fn known_hash(image: &ImageInfo, library: &Path, known: &HashMap<String, (String, u64)>) -> Option<String> {
    let inside = Path::new(&image.path).strip_prefix(library).ok()?;
    let (hash, labelled) = known.get(&inside.to_string_lossy().replace('\\', "/"))?;
    (image.modified_ms / 1000 < *labelled).then(|| hash.clone())
}

// Reads and hashes files, several at a time. `keep_going` is told how many are done and
// says false to stop; the result is None then.
fn hash_files(paths: &[&Path], keep_going: &mut dyn FnMut(usize) -> bool) -> Option<Vec<Option<String>>> {
    let (next, done, stop) = (AtomicUsize::new(0), AtomicUsize::new(0), AtomicBool::new(false));
    let work = || {
        let mut hashed = Vec::new();
        while !stop.load(Ordering::Relaxed) {
            let i = next.fetch_add(1, Ordering::Relaxed);
            let Some(path) = paths.get(i) else { break };
            let hash = fs::metadata(path).ok().and_then(|meta| categorizer_hash_file(path, meta.len()));
            hashed.push((i, hash));
            done.fetch_add(1, Ordering::Relaxed);
        }
        hashed
    };
    thread::scope(|scope| {
        let workers: Vec<_> = (0..HASH_THREADS.min(paths.len())).map(|_| scope.spawn(&work)).collect();
        while !workers.iter().all(|worker| worker.is_finished()) {
            if !keep_going(done.load(Ordering::Relaxed)) {
                stop.store(true, Ordering::Relaxed);
                return None;
            }
            thread::sleep(Duration::from_millis(5));
        }
        let mut hashes = vec![None; paths.len()];
        for (i, hash) in workers.into_iter().filter_map(|worker| worker.join().ok()).flatten() {
            hashes[i] = hash;
        }
        Some(hashes)
    })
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
// needs no hashes at all.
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
        let whole = collect_images(&root, 0, MAX_IMAGES, &mut images, &mut truncated, &mut |found| {
            pump(&app, &mut last, ScanProgress { phase: "scanning".into(), found, done: 0, total: 0 })
        });
        if !whole || SCAN_CANCEL.load(Ordering::Relaxed) {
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
            // The categorizer knows the hash of nearly every image, so only new and
            // changed ones and second copies have to be read.
            let known = known_files(&library);
            let mut hashes: Vec<Option<String>> =
                images.iter().map(|image| known_hash(image, &library, &known)).collect();
            let unknown: Vec<usize> = (0..images.len()).filter(|i| hashes[*i].is_none()).collect();
            let paths: Vec<&Path> = unknown.iter().map(|i| Path::new(&images[*i].path)).collect();
            let (found, total) = (images.len(), unknown.len());
            let read = hash_files(&paths, &mut |done| {
                pump(&app, &mut last, ScanProgress { phase: "categorizing".into(), found, done, total })
            })
            .ok_or(SCAN_CANCELED)?;
            for (i, hash) in unknown.into_iter().zip(read) {
                hashes[i] = hash;
            }
            for (img, hash) in images.iter_mut().zip(hashes) {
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

    fn folder(name: &str) -> PathBuf {
        let root = std::env::temp_dir().join(format!("mind-palace-{name}-{}", std::process::id()));
        let _ = fs::remove_dir_all(&root);
        fs::create_dir_all(&root).unwrap();
        root
    }

    fn names(root: &Path, limit: usize) -> (Vec<String>, bool) {
        let (mut found, mut truncated) = (Vec::new(), false);
        assert!(collect_images(root, 0, limit, &mut found, &mut truncated, &mut |_| true));
        (found.into_iter().map(|image| image.name).collect(), truncated)
    }

    #[test]
    fn every_image_in_every_folder_is_listed() {
        let root = folder("listing");
        for dir in ["2026-05", "2026-06/inner", ".thumbnails"] {
            fs::create_dir_all(root.join(dir)).unwrap();
        }
        for file in ["a.png", "notes.txt", ".hidden.png", "2026-05/b.JPG", "2026-06/c.webp", "2026-06/inner/d.gif", ".thumbnails/e.jpg"] {
            fs::write(root.join(file), file).unwrap();
        }
        let all = ["a.png", "b.JPG", "c.webp", "d.gif"].map(String::from).to_vec();
        assert_eq!(names(&root, 100), (all.clone(), false));
        assert_eq!(names(&root, 4), (all.clone(), false), "exactly as many as the limit leaves nothing out");
        assert_eq!(names(&root, 2), (all[..2].to_vec(), true));
        let (mut found, mut truncated) = (Vec::new(), false);
        assert!(!collect_images(&root, 0, 100, &mut found, &mut truncated, &mut |count| count < 2));
        assert_eq!((found.len(), truncated), (2, false), "a canceled scan stops at once");
        let _ = fs::remove_dir_all(&root);
    }

    #[test]
    fn files_are_hashed_in_order_and_an_unreadable_one_has_no_hash() {
        let root = folder("hashing");
        let paths: Vec<PathBuf> = (0..40).map(|i| root.join(format!("{i}.png"))).collect();
        for (i, path) in paths.iter().enumerate().filter(|(i, _)| *i != 7) {
            fs::write(path, format!("image {i}")).unwrap();
        }
        let paths: Vec<&Path> = paths.iter().map(PathBuf::as_path).collect();
        let hashes = hash_files(&paths, &mut |_| true).unwrap();
        for (i, path) in paths.iter().enumerate() {
            let expected = fs::metadata(path).ok().and_then(|meta| categorizer_hash_file(path, meta.len()));
            assert_eq!((expected.is_none(), &hashes[i]), (i == 7, &expected));
        }
        assert_eq!(hash_files(&paths, &mut |_| false), None);
        assert_eq!(hash_files(&[], &mut |_| false), Some(Vec::new()));
        let _ = fs::remove_dir_all(&root);
    }

    #[test]
    fn a_file_changed_after_it_was_labelled_does_not_keep_the_labels() {
        let root = folder("known");
        assert!(known_files(&root).is_empty(), "no store");
        let db = rusqlite::Connection::open(root.join(media_labels::DB_FILE_NAME)).unwrap();
        db.execute_batch("CREATE TABLE labels (hash TEXT, field TEXT, value TEXT, decided_by TEXT, at TEXT);").unwrap();
        assert!(known_files(&root).is_empty(), "a store from before paths were written down");
        db.execute_batch(
            "CREATE TABLE files (hash TEXT PRIMARY KEY, path TEXT NOT NULL);
             INSERT INTO files VALUES ('aa', 'x/a.png'), ('bb', 'x/b.png');
             INSERT INTO labels VALUES ('aa', 'type', 'Maps', '', '2026-08-01T10:00:00.500Z'),
                ('aa', 'level', 'safe', '', '2026-12-01T10:00:00.000Z'), ('bb', 'level', 'safe', '', '');",
        )
        .unwrap();
        let known = known_files(&root);
        let hash = |name: &str, modified_ms: u64| {
            let path = root.join("x").join(name).to_string_lossy().to_string();
            let image = ImageInfo { path, name: name.into(), modified_ms, category: None, label: Default::default() };
            known_hash(&image, &root, &known)
        };
        let labelled = 1_785_578_400_000; // 2026-08-01T10:00:00Z
        assert_eq!(hash("a.png", labelled - 1000).as_deref(), Some("aa"));
        assert_eq!(hash("a.png", labelled + 1000), None, "the first label counts, not the latest");
        assert_eq!(hash("b.png", 1), None, "no telling when it was labelled");
        assert_eq!(hash("new.png", 1), None);
        drop(db);
        let _ = fs::remove_dir_all(&root);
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
