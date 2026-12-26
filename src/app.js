'use strict';

import * as THREE from './lib/three.module.js';
import { api, SCAN_CANCELED } from './api.js';
import { TowerControls } from './controls.js';
import { Palace } from './palace.js';
import { UI } from './ui.js';

// Loaded before this module (index.html); the same file in every viewer.
const { mediaFilter } = globalThis;

const DEFAULTS = {
  // What to open on launch: 'empty' (no folder, scene paused), 'folder'
  // (reopen last folder, uncategorized), or 'categorized' (reopen last root).
  startupMode: 'empty',
  folder: null,           // last folder-mode folder
  categorizedRoot: null,  // last categorized-mode root
  segments: 9,
  ringRadius: 16,
  floorHeight: 9,
  gap: 0.2,
  imagesOutside: true,
  imagesInside: true,
  arrangement: 'line',
  towerCount: 1,
  towerDistance: 2.6,
  imagesPerTower: 1000,
  sampleMode: true,
  sampleSize: 1000,
  sortOrder: 'name',
  excludedCategories: [],
  // The view to open with (mediaFilter.normalize); null = its default, only Safe.
  view: null,
  // The excluded categories were carried over to the categorizer's new types.
  typesTicked: false,
  // The list of types as last seen, to tell a renamed one from a new one.
  typesKnown: [],
  // Browse outer-only towers by spinning the tower to bring each image to the
  // front (camera only moves up/down for floors), instead of orbiting the camera
  // around — less disorienting. Ignored when inner faces are also shown.
  rotateTower: true,
  // When focused on an image, clicking another image: true = zoom to fit it,
  // false = recenter on it keeping the current zoom level.
  zoomOnImageChange: false,
  showGrid: true,
  showCore: false,
  showFloors: true,
  showFrames: true,
  ambient: 0.5,
  // Random-1000 default: load the whole sampled tower (budget == sample size,
  // distance culling off) so "load fully before pan" populates everything.
  // Lower the budget if texture memory becomes a concern when testing.
  budgetEnabled: true,
  textureBudget: 1000,
  viewDistanceEnabled: false,
  viewDistance: 120,
  fpsCap: 0,
};

const BG_COLOR = 0x000000;

class App {
  constructor() {
    this.cfg = { ...DEFAULTS };
    this.allImages = [];
    this.view = mediaFilter.normalize(null);
    this.categorized = false;
    this.categories = [];
    this.layout = null;
    this.mode = 'empty';   // 'empty' | 'folder' | 'categorized'
    this.idle = true;      // when true the render loop is paused (empty mode)
    this.focusedTower = null; // tower index the camera is focused on, or null
    this.imageView = false;   // true while zoomed into a single image
    this.savedView = null;    // orbit goal to restore when leaving image view
    this.loading = false;
    this.busy = false;        // true while a folder scan is in flight (blocks actions)
    this._lastTexUpdate = 0;
    this._lastRender = 0;
    this._hoverPending = false;
    this._mouse = new THREE.Vector2();
    this._raycaster = new THREE.Raycaster();

    this._initThree();
    this._initInput();

    this.ui = new UI(this.cfg, {
      onStruct: () => this._rebuild(),
      onLive: (key) => this._applyLive(key),
      onSwitch: () => this._rebuild(),
      onCamera: (id) => this._onCamera(id),
      onView: (changes) => { this.view = mediaFilter.change(this.view, changes); this._syncView(); },
      onSaveView: () => { this.cfg.view = this.view; this._save(); this._syncView(); },
    });

    this._wireOverlayAndButtons();
    this._loop();
    this._boot();
  }

  _initThree() {
    this.canvas = document.getElementById('scene');
    // logarithmicDepthBuffer keeps the placeholder fill and its frame from
    // z-fighting (flicker) when viewed from far away across the wide near/far range.
    this.renderer = new THREE.WebGLRenderer({ canvas: this.canvas, antialias: true, logarithmicDepthBuffer: true });
    this.renderer.setPixelRatio(Math.min(window.devicePixelRatio, 2));
    this.renderer.setSize(window.innerWidth, window.innerHeight);

    this.scene = new THREE.Scene();
    this.scene.background = new THREE.Color(BG_COLOR);
    // No fog — images must not darken with distance.

    // Far clip must sit comfortably beyond the ground grid's fade distance
    // (1600) so the grid fades smoothly to black instead of being hard-cut by
    // the far plane — that hard cut otherwise reads as a "black veil" sweeping
    // across the ground as the camera moves. logarithmicDepthBuffer keeps depth
    // precision fine across this wider near/far range.
    this.camera = new THREE.PerspectiveCamera(55, window.innerWidth / window.innerHeight, 0.05, 2600);

    this.ambient = new THREE.AmbientLight(0xffffff, this.cfg.ambient);
    this.scene.add(this.ambient);
    const hemi = new THREE.HemisphereLight(0x6f9bd6, 0x0a0e16, 0.5);
    this.scene.add(hemi);
    const dir = new THREE.DirectionalLight(0xcfe2ff, 0.7);
    dir.position.set(8, 20, 12);
    this.scene.add(dir);

    // "Data grid" ground: a shader grid on a huge ground plane that fades to the
    // black background with distance, so it reads as infinite (no visible edge).
    this.grid = this._makeInfiniteGrid(14, 0x3a7bff, 1600);
    this.scene.add(this.grid);

    // Clickable centre pads: ground (centre view) and sky (sky view).
    const makePad = (color, kind) => {
      const m = new THREE.Mesh(
        new THREE.CircleGeometry(1, 48),
        new THREE.MeshBasicMaterial({ color, transparent: true, opacity: 0.32, side: THREE.DoubleSide, depthWrite: false })
      );
      m.rotation.x = -Math.PI / 2; // lie flat in the XZ plane
      m.visible = false;
      m.userData.kind = kind;
      this.scene.add(m);
      return m;
    };
    this.groundCircle = makePad(0x3a7bff, 'ground');
    this.skyCircle = makePad(0x8fd0ff, 'sky');

    this.controls = new TowerControls(this.camera, this.canvas);
    this.palace = new Palace(this.scene);

    window.addEventListener('resize', () => this._onResize());
  }

  // Infinite-looking ground grid: a large horizontal plane whose lines are drawn
  // analytically in the fragment shader and fade to transparent past `fade`
  // units from the camera, so the edge of the plane is never visible. `cell` is
  // the world-space spacing between grid lines. Includes three's log-depth chunks
  // to stay consistent with the renderer's logarithmicDepthBuffer.
  _makeInfiniteGrid(cell, color, fade) {
    const material = new THREE.ShaderMaterial({
      transparent: true,
      depthWrite: false,
      side: THREE.DoubleSide,
      extensions: { derivatives: true },
      uniforms: {
        uCell: { value: cell },
        uColor: { value: new THREE.Color(color) },
        uFade: { value: fade },
      },
      vertexShader: `
        #include <common>
        #include <logdepthbuf_pars_vertex>
        varying vec3 vWorld;
        void main() {
          vec4 wp = modelMatrix * vec4(position, 1.0);
          vWorld = wp.xyz;
          gl_Position = projectionMatrix * viewMatrix * wp;
          #include <logdepthbuf_vertex>
        }
      `,
      fragmentShader: `
        #include <common>
        #include <logdepthbuf_pars_fragment>
        varying vec3 vWorld;
        uniform float uCell;
        uniform vec3 uColor;
        uniform float uFade;
        void main() {
          #include <logdepthbuf_fragment>
          vec2 coord = vWorld.xz / uCell;
          vec2 g = abs(fract(coord - 0.5) - 0.5) / fwidth(coord);
          float line = min(g.x, g.y);
          float alpha = 1.0 - min(line, 1.0);
          float dist = length(vWorld.xz - cameraPosition.xz);
          alpha *= clamp(1.0 - dist / uFade, 0.0, 1.0);
          if (alpha <= 0.001) discard;
          gl_FragColor = vec4(uColor, alpha);
        }
      `,
    });
    const mesh = new THREE.Mesh(new THREE.PlaneGeometry(40000, 40000), material);
    mesh.rotation.x = -Math.PI / 2; // lie flat, just below the tower bases
    // Sit slightly below y = 0 so the plane isn't coplanar with the lowest floor
    // slabs / rims (also at y = 0). Coincident geometry there z-fights and shows
    // up as intermittent horizontal line artifacts near the centre of the ground.
    mesh.position.y = -0.5;
    mesh.frustumCulled = false;
    return mesh;
  }

  _initInput() {
    window.addEventListener('keydown', (e) => {
      if (e.key === 'Q' && e.shiftKey) { this.ui.toggleUI(); e.preventDefault(); return; }
      if (e.target && /input|select|textarea/i.test(e.target.tagName)) return;
      if (e.key === 'f' || e.key === 'F') this._resetView();
      else if (e.key === 'Escape') { if (this.imageView) this._exitImageView(); else this._resetView(); }
      else if (this.imageView && (e.key === 'ArrowLeft' || e.key === 'ArrowRight')) {
        this._navigateImage(e.key === 'ArrowRight' ? 1 : -1);
        e.preventDefault();
      }
      else if (this.imageView && /^[xc]$/i.test(e.key)) {
        this._resetImageFraming();
        e.preventDefault();
      }
    });

    // Distinguish a single click from a drag/orbit: only a press that didn't move
    // counts as a click. The same movement test on the right button separates a
    // context-menu click from a right-drag pan.
    this.canvas.addEventListener('pointerdown', (e) => {
      if (e.button === 0) { this._downX = e.clientX; this._downY = e.clientY; this._downMoved = false; }
      else if (e.button === 2) { this._rcDownX = e.clientX; this._rcDownY = e.clientY; this._rcMoved = false; }
    });
    this.canvas.addEventListener('click', (e) => {
      if (!this._downMoved) this._onCanvasClick(e.clientX, e.clientY);
    });

    // Right-click (no drag) on an opened image shows its context menu. After a
    // right-drag pan `_rcMoved` is set, so the menu is suppressed and panning is
    // unaffected. contextmenu fires after pointerup, by which point movement is
    // known. (controls.js already preventDefaults the native menu.)
    this.canvas.addEventListener('contextmenu', (e) => {
      e.preventDefault();
      const moved = this._rcMoved;
      this._rcDownX = null;
      const menu = document.getElementById('image-menu');
      // A right-drag pan dismisses the menu and never opens one.
      if (moved) { this._hideImageMenu(); return; }
      // Otherwise right-click toggles: open at the cursor, or close if already open.
      if (!menu.hidden) this._hideImageMenu();
      else if (this.imageView && this._imagePanel) this._showImageMenu(e.clientX, e.clientY);
    });

    // Dismiss the menu on any press outside it. Right-button presses are left to
    // the contextmenu handler above so it can toggle cleanly.
    window.addEventListener('pointerdown', (e) => {
      if (e.button === 2) return;
      const menu = document.getElementById('image-menu');
      if (!menu.hidden && !menu.contains(e.target)) this._hideImageMenu();
    }, true);

    // Run a menu action against the opened image.
    document.getElementById('image-menu').addEventListener('click', (e) => {
      const btn = e.target.closest('[data-action]');
      if (!btn) return;
      const panel = this._imagePanel;
      this._hideImageMenu();
      if (!panel) return;
      if (btn.dataset.action === 'copy') this._copyImage(panel);
      else if (btn.dataset.action === 'reveal') this._revealImage(panel);
    });

    this.canvas.addEventListener('pointermove', (e) => {
      this._mouse.x = (e.clientX / window.innerWidth) * 2 - 1;
      this._mouse.y = -(e.clientY / window.innerHeight) * 2 + 1;
      this._lastMouse = { x: e.clientX, y: e.clientY };
      this._hoverPending = true;
      if (this._downX != null &&
          (Math.abs(e.clientX - this._downX) > 4 || Math.abs(e.clientY - this._downY) > 4)) {
        this._downMoved = true;
      }
      if (this._rcDownX != null &&
          (Math.abs(e.clientX - this._rcDownX) > 4 || Math.abs(e.clientY - this._rcDownY) > 4)) {
        this._rcMoved = true;
      }
    });
  }

  _wireOverlayAndButtons() {
    document.getElementById('overlay-folder').onclick = () => this._openFolder();
    document.getElementById('overlay-categorized').onclick = () => this._openCategorized();
    document.getElementById('overlay-last-folder').onclick = () => this._openLast('folder');
    document.getElementById('overlay-last-categorized').onclick = () => this._openLast('categorized');
    document.getElementById('settings-last-folder').onclick = () => this._openLast('folder');
    document.getElementById('settings-last-categorized').onclick = () => this._openLast('categorized');
    document.getElementById('btn-folder').onclick = () => this._openFolder();
    document.getElementById('btn-categorized').onclick = () => this._openCategorized();
    document.getElementById('settings-rebuild').onclick = () => this._rebuild();
    document.getElementById('settings-rescan').onclick = () => this._rescan();
    document.getElementById('loading-cancel').onclick = () => this._cancelBuild();
    document.getElementById('loading-rebuild').onclick = () => this._rebuild();
    document.getElementById('scan-cancel').onclick = () => this._cancelScan();
    document.getElementById('btn-zoom-toggle').onclick = () => {
      this.cfg.zoomOnImageChange = !this.cfg.zoomOnImageChange;
      this._updateZoomToggle();
      this._save();
    };
  }

  _updateZoomToggle() {
    const btn = document.getElementById('btn-zoom-toggle');
    if (!btn) return;
    const on = !!this.cfg.zoomOnImageChange;
    btn.classList.toggle('on', on);
    btn.setAttribute('aria-pressed', on ? 'true' : 'false');
  }

  // `imageView` is the image-lock state; route it through an accessor so the
  // bottom-left lock indicator always reflects it, wherever it's toggled.
  get imageView() { return this._imageView; }
  set imageView(v) {
    this._imageView = v;
    const el = document.getElementById('lock-indicator');
    if (el) el.classList.toggle('on', !!v);
  }

  async _boot() {
    try {
      const saved = await api.loadSettings();
      if (saved && typeof saved === 'object') {
        for (const k of Object.keys(DEFAULTS)) {
          if (saved[k] !== undefined) this.cfg[k] = saved[k];
        }
      }
    } catch (e) { console.warn('Failed to load settings', e); }

    // Reflect loaded values in the freshly built form.
    this.ui.cfg = this.cfg;
    this.ui._buildForm();
    this.view = mediaFilter.normalize(this.cfg.view);
    this._syncView();
    this._applyStreaming();
    this.grid.visible = this.cfg.showGrid;
    this._updateLastButtons();
    this._updateZoomToggle();

    // Startup behavior: open empty (paused), the last folder, or the last root.
    if (this.cfg.startupMode === 'categorized' && this.cfg.categorizedRoot) {
      this.mode = 'categorized';
      await this._loadFolder(this.cfg.categorizedRoot, true, false);
    } else if (this.cfg.startupMode === 'folder' && this.cfg.folder) {
      this.mode = 'folder';
      await this._loadFolder(this.cfg.folder, false, false);
    } else {
      this._enterEmpty();
    }
  }

  _syncView() {
    this.ui.syncView(this.view, this.cfg.view, this.categorized);
  }

  // The first time the categorizer's new types are there: untick the types that
  // stand for what was unticked among the older categories.
  // Afterwards the ticks follow the list when types are renamed, merged or split.
  _noteTypes(types, cameFrom) {
    const known = this.cfg.typesKnown || [];
    if (!types || !types.length || known.join('\n') === types.join('\n')) return;
    this.cfg.typesKnown = types;
    const excluded = new Set(this.cfg.excludedCategories || []);
    if (this.cfg.typesTicked) {
      if (known.length) {
        const ticked = mediaFilter.followTypes(known.filter((name) => !excluded.has(name)), known, types, cameFrom);
        this.cfg.excludedCategories = types.filter((name) => !ticked.includes(name));
      }
      this._save();
      return;
    }
    if (excluded.size) {
      const older = ['Low Text', 'High Text', 'K-pop', 'Mosaic'];
      const now = mediaFilter.carryOver(older.filter((name) => !excluded.has(name)), types);
      const unsorted = excluded.has('__uncategorized__') ? 'Not sorted yet' : null;
      this.cfg.excludedCategories = types.filter((name) => name === unsorted || !now.names.includes(name));
      if (now.text) {
        this.view = mediaFilter.change(this.view, { text: now.text });
        this.cfg.view = mediaFilter.change(mediaFilter.normalize(this.cfg.view), { text: now.text });
      }
    }
    this.cfg.typesTicked = true;
    this._save();
  }

  async _save() {
    try { await api.saveSettings(this.cfg); } catch (e) { console.warn('save failed', e); }
  }

  // Empty mode: no folder, scene disposed, render loop paused to save CPU/GPU.
  _enterEmpty() {
    this.mode = 'empty';
    this.idle = true;
    this.focusedTower = null;
    this.imageView = false;
    this.savedView = null;
    this.palace.dispose();
    this.layout = null;
    this.groundCircle.visible = false;
    this.skyCircle.visible = false;
    this.allImages = [];
    this.categorized = false;
    this._syncView();
    this.ui.setCategories(false, [], false);
    this.ui.setTowers(0);
    this.ui.setStatus('No folder open · paused');
    this._showOverlay('Open a folder of images, or a categorized root.');
  }

  async _openFolder() {
    if (this.busy) return;
    const folder = await api.chooseFolder();
    if (!folder) return;
    this.cfg.folder = folder;
    this.mode = 'folder';
    await this._loadFolder(folder, false, true);
  }

  async _openCategorized() {
    if (this.busy) return;
    const root = await api.chooseFolder();
    if (!root) return;
    this.cfg.categorizedRoot = root;
    this.mode = 'categorized';
    await this._loadFolder(root, true, true);
  }

  // Reopen the remembered folder / categorized root without the picker.
  async _openLast(mode) {
    if (this.busy) return;
    const categorized = mode === 'categorized';
    const path = categorized ? this.cfg.categorizedRoot : this.cfg.folder;
    if (!path) return;
    this.mode = mode;
    await this._loadFolder(path, categorized, false);
  }

  async _loadFolder(folder, categorized, save) {
    if (this.busy) return;
    this.idle = false; // resume rendering for the scan/build
    // Reveal the scene so the user can orbit / open panels while scanning, but
    // lock out data-changing actions until the scan finishes or is canceled.
    this._hideOverlay();
    this._setBusy(true);
    this._startScan();

    let result = null;
    let unlisten = () => {};
    try {
      unlisten = await api.onScanProgress((p) => this._onScanProgress(p));
      result = await api.listImages(folder, categorized);
    } catch (e) {
      unlisten();
      this._finishScan();
      this._setBusy(false);
      if (String(e).includes(SCAN_CANCELED)) {
        // User canceled: keep any existing scene; otherwise return to start.
        this.ui.setStatus('Scan canceled');
        if (!this.layout) this._enterEmpty();
      } else {
        this.ui.setStatus('');
        if (!this.layout) this.idle = true; // nothing to render
        this._showOverlay(`Could not read folder:\n${e}`);
      }
      return;
    }
    unlisten();
    this._finishScan();
    this._setBusy(false);

    const images = result ? result.images : null;
    if (!images || images.length === 0) {
      this._showOverlay('No images found in that folder.');
      this.ui.setStatus('');
      this.allImages = [];
      this.categorized = false;
      this.idle = true; // nothing to render
      this._syncView();
      this.ui.setCategories(false, [], false);
      return;
    }
    this.allImages = images;
    this.categorized = categorized && !!result.categorized;
    this.categories = result.categories || [];
    this._noteTypes(result.types, result.cameFrom);
    this._syncView();
    this.ui.setCategories(this.categorized, this.categories, !!result.hasUncategorized);
    if (save) await this._save();
    this._rebuild();
    this._hideOverlay();
    this._updateLastButtons();
  }

  async _rescan() {
    if (this.busy) return;
    if (this.mode === 'categorized' && this.cfg.categorizedRoot) {
      await this._loadFolder(this.cfg.categorizedRoot, true, false);
    } else if (this.mode === 'folder' && this.cfg.folder) {
      await this._loadFolder(this.cfg.folder, false, false);
    }
  }

  // Whether the view allows an image. In a plain folder only a known NSFW level
  // leaves one out. A picture on a wall cannot be blurred, so "blur" does too.
  _allowed(image) {
    if (this.categorized) return mediaFilter.decide(image, this.view) === 'show';
    return mediaFilter.levelOf(image) === 'not checked' || mediaFilter.byLevel(image, this.view) === 'show';
  }

  _selectImages() {
    let imgs = this.allImages.filter((image) => this._allowed(image));

    // Category filter (categorized folders only): drop unchecked categories.
    if (this.categorized && this.cfg.excludedCategories && this.cfg.excludedCategories.length) {
      const excluded = new Set(this.cfg.excludedCategories);
      imgs = imgs.filter((im) => !excluded.has(im.category || '__uncategorized__'));
    }
    this.available = imgs.length;

    // Total holders available across all towers.
    const towers = Math.max(1, Math.min(8, this.cfg.towerCount | 0 || 1));
    const capacity = towers * Math.max(1, this.cfg.imagesPerTower | 0 || 1);

    // Random-sample mode (default): pick up to min(sampleSize, capacity) images
    // at random. Partial Fisher-Yates grabs an unbiased sample without shuffling
    // the whole (possibly huge) list.
    if (this.cfg.sampleMode) {
      const n = Math.min(Math.max(1, this.cfg.sampleSize | 0), capacity);
      if (imgs.length > n) {
        for (let i = 0; i < n; i++) {
          const j = i + Math.floor(Math.random() * (imgs.length - i));
          [imgs[i], imgs[j]] = [imgs[j], imgs[i]];
        }
        imgs = imgs.slice(0, n);
      }
    }

    switch (this.cfg.sortOrder) {
      case 'newest': imgs.sort((a, b) => b.modifiedMs - a.modifiedMs); break;
      case 'oldest': imgs.sort((a, b) => a.modifiedMs - b.modifiedMs); break;
      case 'random':
        for (let i = imgs.length - 1; i > 0; i--) {
          const j = Math.floor(Math.random() * (i + 1));
          [imgs[i], imgs[j]] = [imgs[j], imgs[i]];
        }
        break;
      case 'name':
      default:
        imgs.sort((a, b) => a.name.localeCompare(b.name, undefined, { numeric: true }));
    }

    // Never build more holders than the towers can show.
    if (imgs.length > capacity) imgs = imgs.slice(0, capacity);
    return imgs;
  }

  // Disabling a limit sets it to Infinity, which the streamer treats as "no cap"
  // (still bounded by per-cycle concurrency, so it fills in gradually).
  _applyStreaming() {
    this.palace.maxLoaded = this.cfg.budgetEnabled ? this.cfg.textureBudget : Infinity;
    this.palace.viewDistance = this.cfg.viewDistanceEnabled ? this.cfg.viewDistance : Infinity;
  }

  _rebuild() {
    if (this.busy) return;
    if (this.allImages.length === 0) return;
    this._applyStreaming();
    const images = this._selectImages();
    if (images.length === 0) {
      this.palace.dispose();
      this.layout = null;
      this.ui.clearPending();
      this.ui.setStatus('No images match the categories and the view settings');
      return;
    }
    this.layout = this.palace.build(images, this.cfg);
    this.focusedTower = null;
    this.imageView = false;
    this.savedView = null;
    this.controls.setVerticalLimits(this.layout.minY, this.layout.maxY);
    this.controls.targetGoal.set(0, (this.layout.minY + this.layout.maxY) / 2, 0);
    this._frameAll();
    this._updateMarkers();
    this._updateStats();
    this._startLoading();
    this.ui.clearPending();
    this._save();
  }

  // Position/show the centre pads for the current scene bounds.
  _updateMarkers() {
    if (!this.layout) { this.groundCircle.visible = false; this.skyCircle.visible = false; return; }
    const b = this.palace.bounds;
    const c = b.getCenter(new THREE.Vector3());
    const r = Math.max(3, this.layout.radius * 0.7);
    this.groundCircle.scale.set(r, r, 1);
    this.groundCircle.position.set(c.x, 0.2, c.z);
    this.groundCircle.visible = true;
    this.skyCircle.scale.set(r, r, 1);
    this.skyCircle.position.set(c.x, b.max.y + Math.max(4, this.layout.radius * 0.5), c.z);
    this.skyCircle.visible = true;
  }

  // Enable/disable the data-changing actions. Navigation (orbit, panels, camera
  // presets, live appearance tweaks) stays available; only actions that would
  // start another load/rebuild are locked out while busy.
  _setBusy(busy) {
    this.busy = busy;
    for (const id of ['btn-folder', 'btn-categorized', 'overlay-folder',
                      'overlay-categorized', 'overlay-last-folder', 'overlay-last-categorized',
                      'settings-last-folder', 'settings-last-categorized',
                      'settings-rebuild', 'settings-rescan']) {
      const el = document.getElementById(id);
      if (el) el.disabled = busy;
    }
    this.ui.setBusy(busy);
  }

  _startScan() {
    this._scanCanceling = false;
    this._scanBar = document.getElementById('scan-bar');
    this._scanText = document.getElementById('scan-text');
    this._scanText.textContent = 'Scanning…';
    this._scanBar.style.width = '0%';
    document.getElementById('scan-cancel').hidden = false;
    document.getElementById('scan-spinner').hidden = false;
    this.ui.setStatus('Scanning…');
  }

  // Drive the scan pill. During discovery the total is unknown, so the bar is
  // approximate: an asymptotic curve on the found-count that approaches but
  // never reaches 100%. Category hashing reports a real done/total fraction.
  _onScanProgress(p) {
    if (!p || !this._scanBar || this._scanCanceling) return;
    if (p.phase === 'categorizing' && p.total > 0) {
      const pct = Math.min(100, Math.round((p.done / p.total) * 100));
      this._scanBar.style.width = pct + '%';
      this._scanText.textContent = `Reading categories… ${p.done} / ${p.total}`;
    } else {
      const found = p.found || 0;
      const pct = Math.min(95, Math.round((1 - 1 / (1 + found / 800)) * 100));
      this._scanBar.style.width = pct + '%';
      this._scanText.textContent = `Scanning… ${found} image${found === 1 ? '' : 's'} found`;
    }
  }

  _finishScan() {
    document.getElementById('scan-spinner').hidden = true;
  }

  _cancelScan() {
    this._scanCanceling = true;
    document.getElementById('scan-cancel').hidden = true;
    this._scanText.textContent = 'Canceling…';
    api.cancelScan();
  }

  // Lock navigation and show the spinner until the initial texture set is in.
  _startLoading() {
    this.loading = true;
    this.controls.enabled = false;
    clearTimeout(this._cancelTimer);
    const spinner = document.getElementById('loading-spinner');
    spinner.classList.remove('canceled');
    spinner.hidden = false;
    document.getElementById('loading-text').textContent = 'Building palace…';
    document.getElementById('loading-cancel').hidden = false;
    document.getElementById('loading-rebuild').hidden = true;
  }

  _finishLoading() {
    this.loading = false;
    this.controls.enabled = true;
    clearTimeout(this._cancelTimer);
    document.getElementById('loading-spinner').hidden = true;
  }

  // Cancel: stop all texture loading and unlock navigation, but keep the pill on
  // screen showing "Build canceled". After a short delay the Cancel button is
  // replaced by a Rebuild button in the same spot.
  _cancelBuild() {
    this.palace.cancelStreaming();
    this.loading = false;
    this.controls.enabled = true;
    document.getElementById('loading-spinner').classList.add('canceled');
    document.getElementById('loading-text').textContent = 'Build canceled';
    clearTimeout(this._cancelTimer);
    this._cancelTimer = setTimeout(() => {
      document.getElementById('loading-cancel').hidden = true;
      document.getElementById('loading-rebuild').hidden = false;
    }, 700);
    this.ui.setStatus(`${this.layout ? this.layout.total : 0} images · build canceled`);
  }

  _frameAll() {
    if (this.layout) this.controls.frame(this.palace.bounds);
  }

  // Camera preset views. Each just repositions the orbit centre + camera; pan
  // and zoom keep working normally afterward.
  _onCamera(id) {
    if (!this.layout) return;
    // Any preset leaves image close-up (without restoring — the preset is the new view).
    this.imageView = false;
    this.savedView = null;
    this._imagePanel = null;
    this._hideImageMenu();
    this.palace.resetTowerAngles();

    const box = this.palace.bounds;
    const center = box.getCenter(new THREE.Vector3());
    const size = box.getSize(new THREE.Vector3());
    const span = Math.max(size.x, size.z);

    if (id === 'center') {
      this.focusedTower = null;
      this.controls.frame(box);
    } else if (id === 'ground') {
      // Stand near the centre at ground level and look up the towers.
      this.controls.setView({
        target: new THREE.Vector3(center.x, box.max.y * 0.95, center.z),
        phi: Math.PI * 0.95,
        radius: Math.max(size.y * 0.9, 12),
      });
    } else if (id === 'sky') {
      // High above the centre, looking straight down on the arrangement.
      this.focusedTower = null;
      this.controls.setView({
        target: center.clone(),
        phi: 0.12,
        radius: Math.max(span, size.y) * 1.1,
      });
    } else if (id.startsWith('tower:')) {
      const index = parseInt(id.slice(6), 10);
      const t = this.palace.towerInfos[index];
      if (!t) return;
      this.focusedTower = index;
      const height = t.topY - t.baseY;
      const maxDim = Math.max(this.layout.radius * 2 * 1.4, height);
      const fov = (this.camera.fov * Math.PI) / 180;
      this.controls.setView({
        target: new THREE.Vector3(t.x, (t.baseY + t.topY) / 2, t.z),
        radius: (maxDim / (2 * Math.tan(fov / 2))) * 1.15,
      });
    }
  }

  // Single-click on the canvas: centre pads, tower focus, or image close-up.
  _onCanvasClick(clientX, clientY) {
    if (this.idle || !this.layout) return;
    // While zoomed into an image: clicking a *different* image focuses it;
    // clicking the same image or empty space pulls back and releases the lock.
    if (this.imageView) {
      const hit = this._pickAny(clientX, clientY);
      const panel = hit ? this.palace.panels[hit.object.userData.panelIndex] : null;
      if (panel && panel !== this._imagePanel) {
        // Toggle decides: zoom to fit the new image, or just recenter on it at
        // the current zoom level.
        this._enterImageView(panel, !this.cfg.zoomOnImageChange);
      } else {
        this._zoomOutAndRelease();
      }
      return;
    }

    const hit = this._pickAny(clientX, clientY);
    if (!hit) return;
    const kind = hit.object.userData.kind;
    if (kind === 'ground') { this._onCamera('center'); return; }
    if (kind === 'sky') { this._onCamera('sky'); return; }

    const panel = this.palace.panels[hit.object.userData.panelIndex];
    if (!panel) return;
    if (this.focusedTower === panel.towerIndex) {
      // Already focused → lock onto the clicked image (zoom to fit, or keep the
      // current zoom, per the toggle).
      this._enterImageView(panel, !this.cfg.zoomOnImageChange);
    } else {
      this._onCamera('tower:' + panel.towerIndex); // focus the clicked tower
    }
  }

  _pickAny(clientX, clientY) {
    this._mouse.x = (clientX / window.innerWidth) * 2 - 1;
    this._mouse.y = -(clientY / window.innerHeight) * 2 + 1;
    this._raycaster.setFromCamera(this._mouse, this.camera);
    const targets = [this.groundCircle, this.skyCircle]
      .filter((m) => m.visible)
      .concat(this.palace.raycastTargets());
    const hits = this._raycaster.intersectObjects(targets, false);
    return hits.length ? hits[0] : null;
  }

  // Zoom to view a single image head-on, filling ~90% of the window. Saves the
  // pre-click orbit so a click/Esc can restore it.
  _enterImageView(panel, keepZoom = false) {
    // Capture the pre-zoom orbit and (rotate mode) the viewing azimuth only on the
    // first entry. Re-focusing another image or arrowing keeps both, so Esc still
    // returns all the way out and the tower spins to a stable front.
    const fresh = !this.imageView;
    if (fresh) this.savedView = this.controls.getView();
    this.imageView = true;
    this._imagePanel = panel; // target for the right-click context menu
    this._hideImageMenu();
    if (fresh && this._towerRotationActive()) this._frontAz = Math.atan2(panel.normal.x, panel.normal.z);
    // keepZoom: just lock onto / centre the image at the current zoom; otherwise
    // fit it to ~90%, centred, head-on.
    const radius = keepZoom ? this.controls.radiusGoal : this._imageFitRadius(panel);
    this._applyImageFraming(panel, { radius, offsetY: 0 });
  }

  // Rotate-tower browsing applies only to outer-only builds (see Palace.build).
  _towerRotationActive() {
    return !!(this.cfg.rotateTower && this.layout && this.layout.outsideOnly);
  }

  // Camera radius that fits the panel to ~90% of the viewport when head-on.
  _imageFitRadius(panel) {
    const t = Math.tan((this.camera.fov * Math.PI / 180) / 2);
    const dH = panel.mesh.scale.y / (2 * 0.9 * t);
    const dW = panel.mesh.scale.x / (2 * 0.9 * t * this.camera.aspect);
    return Math.max(dH, dW);
  }

  _applyImageFraming(panel, framing) {
    if (this._towerRotationActive()) this._frameImageRotating(panel, framing);
    else this._frameImage(panel, framing);
  }

  // Default framing: orbit the camera to view a panel head-on at a given zoom
  // (radius) and vertical pan offset. Used for inner faces / both-display builds.
  _frameImage(panel, { radius, offsetY }) {
    const N = panel.normal;
    this.controls.setView({
      target: new THREE.Vector3(panel.center.x, panel.center.y + offsetY, panel.center.z),
      radius,
      theta: Math.atan2(N.x, N.z),
      phi: Math.PI / 2,
    });
  }

  // Rotate-tower framing: keep the camera at the fixed front azimuth and only
  // move it up/down for the panel's floor; spin the tower so the panel rotates
  // to that front. Zoom + vertical pan offset persist as in the default mode.
  _frameImageRotating(panel, { radius, offsetY }) {
    const ti = this.palace.towerInfos[panel.towerIndex];
    if (!ti) { this._frameImage(panel, { radius, offsetY }); return; }
    const R = this.layout.radius;
    const front = this._frontAz;
    // Where the panel will sit once rotated to the front (fixed XZ, panel's Y).
    this.controls.setView({
      target: new THREE.Vector3(
        ti.x + Math.sin(front) * R,
        panel.center.y + offsetY,
        ti.z + Math.cos(front) * R,
      ),
      radius,
      theta: front,
      phi: Math.PI / 2,
    });
    // Spin the tower so this panel's outward normal aligns with the front azimuth.
    const panelAngle = Math.atan2(panel.normal.x, panel.normal.z);
    this.palace.setTowerAngle(panel.towerIndex, front - panelAngle);
  }

  // X / C while zoomed in: snap the current image back to the default framing.
  _resetImageFraming() {
    if (!this.imageView || !this._imagePanel) return;
    this._applyImageFraming(this._imagePanel, { radius: this._imageFitRadius(this._imagePanel), offsetY: 0 });
  }

  // Left/right arrow while zoomed in: step to the adjacent image (panels are in
  // tower placement order), wrapping at the ends. The current zoom and vertical
  // pan offset carry over so browsing keeps the same framing image to image.
  _navigateImage(dir) {
    if (!this.imageView || !this._imagePanel) return;
    const panels = this.palace.panels;
    const i = panels.indexOf(this._imagePanel);
    if (i < 0 || panels.length === 0) return;
    const radius = this.controls.radiusGoal;
    const offsetY = this.controls.targetGoal.y - this._imagePanel.center.y;
    const next = panels[(i + dir + panels.length) % panels.length];
    this._imagePanel = next;
    this._hideImageMenu();
    this._applyImageFraming(next, { radius, offsetY });
  }

  _exitImageView() {
    if (!this.imageView) return;
    this.imageView = false;
    this._imagePanel = null;
    this._hideImageMenu();
    this.palace.resetTowerAngles(); // un-spin the tower on the way out
    if (this.savedView) this.controls.setView(this.savedView);
    this.savedView = null;
  }

  // Click-out: instead of snapping back to the pre-focus orbit, pull the camera
  // straight back in front of the current image (zoomed out a bit) and release
  // the image lock, leaving you free-orbiting from there.
  _zoomOutAndRelease() {
    const panel = this._imagePanel;
    if (!panel) { this.imageView = false; this.savedView = null; this._hideImageMenu(); return; }
    // Pull back to the default exit distance — but if already zoomed out further
    // than that, keep the current distance rather than zooming back in.
    const radius = Math.max(this.controls.radiusGoal, this._imageFitRadius(panel) * 2.2);
    if (this._towerRotationActive()) {
      // Tower stays spun where it is; just dolly back along the fixed front.
      const ti = this.palace.towerInfos[panel.towerIndex];
      const R = this.layout.radius;
      const front = this._frontAz;
      this.controls.setView({
        target: new THREE.Vector3(ti.x + Math.sin(front) * R, panel.center.y, ti.z + Math.cos(front) * R),
        radius, theta: front, phi: Math.PI / 2,
      });
    } else {
      const N = panel.normal;
      this.controls.setView({
        target: panel.center.clone(),
        radius, theta: Math.atan2(N.x, N.z), phi: Math.PI / 2,
      });
    }
    this.imageView = false;
    this._imagePanel = null;
    this.savedView = null;
    this._hideImageMenu();
  }

  // F / Esc when not in image view: drop focus and frame the whole scene.
  _resetView() {
    this.imageView = false;
    this.savedView = null;
    this.focusedTower = null;
    this._imagePanel = null;
    this._hideImageMenu();
    this.palace.resetTowerAngles();
    this._frameAll();
  }

  // Position the context menu at the cursor, clamped inside the viewport.
  _showImageMenu(x, y) {
    const menu = document.getElementById('image-menu');
    menu.hidden = false;
    const rect = menu.getBoundingClientRect();
    menu.style.left = Math.min(x, window.innerWidth - rect.width - 8) + 'px';
    menu.style.top = Math.min(y, window.innerHeight - rect.height - 8) + 'px';
  }

  _hideImageMenu() {
    const menu = document.getElementById('image-menu');
    if (menu) menu.hidden = true;
  }

  // Copy the opened image to the clipboard. The file is a local asset the
  // webview can fetch directly; the clipboard wants PNG, so re-encode anything
  // that isn't already PNG via a canvas.
  async _copyImage(panel) {
    try {
      const resp = await fetch(api.fileUrl(panel.path));
      let blob = await resp.blob();
      if (blob.type !== 'image/png') {
        const bmp = await createImageBitmap(blob);
        const canvas = document.createElement('canvas');
        canvas.width = bmp.width;
        canvas.height = bmp.height;
        canvas.getContext('2d').drawImage(bmp, 0, 0);
        blob = await new Promise((res) => canvas.toBlob(res, 'image/png'));
      }
      await navigator.clipboard.write([new ClipboardItem({ 'image/png': blob })]);
      this.ui.setStatus(`Copied ${panel.name}`);
    } catch (e) {
      console.warn('Copy image failed', e);
      this.ui.setStatus('Copy failed');
    }
  }

  async _revealImage(panel) {
    try {
      await api.showInFolder(panel.path);
    } catch (e) {
      console.warn('Show in folder failed', e);
      this.ui.setStatus('Could not open folder');
    }
  }

  // Refresh spinner progress; finish once every wanted panel has a texture.
  _updateLoading() {
    const total = this.palace.desiredCount;
    const loaded = total - this.palace.pendingLoads;
    const text = document.getElementById('loading-text');
    if (text) text.textContent = `Loading images… ${loaded} / ${total}`;
    if (this.palace.pendingLoads === 0 && this.palace.inFlight === 0) this._finishLoading();
  }

  _applyLive(key) {
    if (key === 'ambient') this.ambient.intensity = this.cfg.ambient;
    else if (key === 'textureBudget' || key === 'budgetEnabled' ||
             key === 'viewDistance' || key === 'viewDistanceEnabled') this._applyStreaming();
    else if (key === 'showGrid') this.grid.visible = this.cfg.showGrid;
    else if (key === 'rotateTower') {
      // Un-spin if turning the mode off, then re-frame the current image in the
      // now-appropriate mode so the change takes effect immediately.
      if (!this.cfg.rotateTower) this.palace.resetTowerAngles();
      if (this.imageView && this._imagePanel) {
        if (this._towerRotationActive()) {
          this._frontAz = Math.atan2(this._imagePanel.normal.x, this._imagePanel.normal.z);
        }
        this._resetImageFraming();
      }
    }
    // fpsCap is read directly by the render loop; nothing to apply here.
    this._save();
  }

  _onResize() {
    this.camera.aspect = window.innerWidth / window.innerHeight;
    this.camera.updateProjectionMatrix();
    this.renderer.setSize(window.innerWidth, window.innerHeight);
  }


  _updateHover() {
    this._hoverPending = false;
    const label = document.getElementById('hover-label');
    // No tooltip once an image is opened (zoomed) — the menu acts on it instead.
    if (!this._lastMouse || this.controls._dragging || this.imageView) { label.hidden = true; return; }
    this._raycaster.setFromCamera(this._mouse, this.camera);
    const hits = this._raycaster.intersectObjects(this.palace.raycastTargets(), false);
    if (hits.length) {
      const panel = this.palace.panels[hits[0].object.userData.panelIndex];
      label.textContent = panel ? panel.name : '';
      label.style.left = this._lastMouse.x + 'px';
      label.style.top = this._lastMouse.y + 'px';
      label.hidden = false;
    } else {
      label.hidden = true;
    }
  }

  _updateStats() {
    if (!this.layout) return;
    const folderName = this.cfg.folder ? this.cfg.folder.replace(/\\/g, '/').split('/').pop() : '—';
    const available = this.available;
    const sampled = this.cfg.sampleMode && available > this.layout.total;
    const imageLine = sampled
      ? `${this.layout.total} of ${available} (random sample)`
      : `${this.layout.total}`;
    this.ui.setTowers(this.layout.towers);
    const towerLine = this.layout.towers > 1 ? ` · ${this.layout.towers} towers` : '';
    this.ui.setStatus(`${this.layout.total} images · ${this.layout.numFloors} floors${towerLine}`);
    this.ui.setStats(
      `Folder: <b>${escapeHtml(folderName)}</b><br>` +
      `Images: <b>${imageLine}</b><br>` +
      `Towers: <b>${this.layout.towers}</b> · floors: <b>${this.layout.numFloors}</b> · per floor: <b>${this.layout.perFloor}</b>`
    );
  }

  _showOverlay(msg, scanning) {
    const o = document.getElementById('overlay');
    document.getElementById('overlay-msg').textContent = msg;
    document.querySelector('.overlay-actions').hidden = !!scanning;
    if (!scanning) this._updateLastButtons();
    o.classList.remove('hidden');
  }

  // Show "Open last …" buttons (in both the overlay and the settings panel) only
  // for remembered paths, labelled with the folder name (full path on hover).
  _updateLastButtons() {
    const name = (p) => (p ? p.replace(/\\/g, '/').split('/').filter(Boolean).pop() : '');
    const set = (id, path, label) => {
      const el = document.getElementById(id);
      if (!el) return;
      el.hidden = !path;
      if (path) { el.textContent = `${label} · ${name(path)}`; el.title = path; }
    };
    set('overlay-last-folder', this.cfg.folder, 'Open last folder');
    set('overlay-last-categorized', this.cfg.categorizedRoot, 'Open last categorized root');
    set('settings-last-folder', this.cfg.folder, 'Open last folder');
    set('settings-last-categorized', this.cfg.categorizedRoot, 'Open last categorized root');
    // Hide the settings shortcut block entirely when nothing is remembered.
    const block = document.getElementById('settings-last');
    if (block) block.hidden = !(this.cfg.folder || this.cfg.categorizedRoot);
  }

  _hideOverlay() {
    document.getElementById('overlay').classList.add('hidden');
  }

  _loop() {
    const tick = (now) => {
      requestAnimationFrame(tick);

      // Empty mode: render loop idles to save CPU/GPU until a folder is opened.
      if (this.idle) return;

      // FPS cap: skip the whole frame's work until the interval has elapsed.
      // A small slack avoids beating just under the target each frame.
      const cap = this.cfg.fpsCap;
      if (cap > 0) {
        const interval = 1000 / cap;
        if (now - this._lastRender < interval - 1.5) return;
      }
      this._lastRender = now;

      this.controls.update();
      this.palace.updateTowers(); // animate any in-progress tower spin (browse mode)

      // Stream textures + cull a few times a second based on camera position.
      if (now - this._lastTexUpdate > 160) {
        this._lastTexUpdate = now;
        this.palace.updateTextures(this.camera);
        if (this.loading) this._updateLoading();
      }
      if (this._hoverPending) this._updateHover();

      this.renderer.render(this.scene, this.camera);
    };
    requestAnimationFrame(tick);
  }
}

function escapeHtml(s) {
  return String(s).replace(/[&<>"]/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' }[c]));
}

window.addEventListener('DOMContentLoaded', () => new App());
