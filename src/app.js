'use strict';

import * as THREE from './lib/three.module.js';
import { api } from './api.js';
import { TowerControls } from './controls.js';
import { Palace } from './palace.js';
import { UI } from './ui.js';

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
    this.categorized = false;
    this.categories = [];
    this.layout = null;
    this.mode = 'empty';   // 'empty' | 'folder' | 'categorized'
    this.idle = true;      // when true the render loop is paused (empty mode)
    this.focusedTower = null; // tower index the camera is focused on, or null
    this.imageView = false;   // true while zoomed into a single image
    this.savedView = null;    // orbit goal to restore when leaving image view
    this.loading = false;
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

    this.camera = new THREE.PerspectiveCamera(55, window.innerWidth / window.innerHeight, 0.05, 1000);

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
    mesh.rotation.x = -Math.PI / 2; // lie flat at y = 0
    mesh.frustumCulled = false;
    return mesh;
  }

  _initInput() {
    window.addEventListener('keydown', (e) => {
      if (e.key === 'Q' && e.shiftKey) { this.ui.toggleUI(); e.preventDefault(); return; }
      if (e.target && /input|select|textarea/i.test(e.target.tagName)) return;
      if (e.key === 'f' || e.key === 'F') this._resetView();
      else if (e.key === 'Escape') { if (this.imageView) this._exitImageView(); else this._resetView(); }
    });

    // Distinguish a single click from a drag/orbit: only a press that didn't move
    // counts as a click.
    this.canvas.addEventListener('pointerdown', (e) => {
      if (e.button === 0) { this._downX = e.clientX; this._downY = e.clientY; this._downMoved = false; }
    });
    this.canvas.addEventListener('click', (e) => {
      if (!this._downMoved) this._onCanvasClick(e.clientX, e.clientY);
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
    });
  }

  _wireOverlayAndButtons() {
    document.getElementById('overlay-folder').onclick = () => this._openFolder();
    document.getElementById('overlay-categorized').onclick = () => this._openCategorized();
    document.getElementById('btn-folder').onclick = () => this._openFolder();
    document.getElementById('btn-categorized').onclick = () => this._openCategorized();
    document.getElementById('settings-rebuild').onclick = () => this._rebuild();
    document.getElementById('settings-rescan').onclick = () => this._rescan();
    document.getElementById('loading-cancel').onclick = () => this._cancelBuild();
    document.getElementById('loading-rebuild').onclick = () => this._rebuild();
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
    this._applyStreaming();
    this.grid.visible = this.cfg.showGrid;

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
    this.ui.setCategories(false, [], false);
    this.ui.setTowers(0);
    this.ui.setStatus('No folder open · paused');
    this._showOverlay('Open a folder of images, or a categorized root.');
  }

  async _openFolder() {
    const folder = await api.chooseFolder();
    if (!folder) return;
    this.cfg.folder = folder;
    this.mode = 'folder';
    await this._loadFolder(folder, false, true);
  }

  async _openCategorized() {
    const root = await api.chooseFolder();
    if (!root) return;
    this.cfg.categorizedRoot = root;
    this.mode = 'categorized';
    await this._loadFolder(root, true, true);
  }

  async _loadFolder(folder, categorized, save) {
    this.idle = false; // resume rendering for the scan/build
    this._showOverlay('Scanning folder…', true);
    this.ui.setStatus('Scanning…');
    let result;
    try {
      result = await api.listImages(folder, categorized);
    } catch (e) {
      this._showOverlay(`Could not read folder:\n${e}`);
      this.ui.setStatus('');
      return;
    }
    const images = result ? result.images : null;
    if (!images || images.length === 0) {
      this._showOverlay('No images found in that folder.');
      this.ui.setStatus('');
      this.allImages = [];
      this.categorized = false;
      this.idle = true; // nothing to render
      this.ui.setCategories(false, [], false);
      return;
    }
    this.allImages = images;
    this.categorized = categorized && !!result.categorized;
    this.categories = result.categories || [];
    this.ui.setCategories(this.categorized, this.categories, !!result.hasUncategorized);
    if (save) await this._save();
    this._rebuild();
    this._hideOverlay();
  }

  async _rescan() {
    if (this.mode === 'categorized' && this.cfg.categorizedRoot) {
      await this._loadFolder(this.cfg.categorizedRoot, true, false);
    } else if (this.mode === 'folder' && this.cfg.folder) {
      await this._loadFolder(this.cfg.folder, false, false);
    }
  }

  _selectImages() {
    let imgs = this.allImages.slice();

    // Category filter (categorized folders only): drop unchecked categories.
    if (this.categorized && this.cfg.excludedCategories && this.cfg.excludedCategories.length) {
      const excluded = new Set(this.cfg.excludedCategories);
      imgs = imgs.filter((im) => !excluded.has(im.category || '__uncategorized__'));
    }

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
    if (this.allImages.length === 0) return;
    this._applyStreaming();
    const images = this._selectImages();
    if (images.length === 0) {
      this.palace.dispose();
      this.layout = null;
      this.ui.clearPending();
      this.ui.setStatus('No images in the selected categories');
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
    // While zoomed into an image, any click returns to the pre-click position.
    if (this.imageView) { this._exitImageView(); return; }

    const hit = this._pickAny(clientX, clientY);
    if (!hit) return;
    const kind = hit.object.userData.kind;
    if (kind === 'ground') { this._onCamera('center'); return; }
    if (kind === 'sky') { this._onCamera('sky'); return; }

    const panel = this.palace.panels[hit.object.userData.panelIndex];
    if (!panel) return;
    if (this.focusedTower === panel.towerIndex) {
      this._enterImageView(panel); // already focused → zoom to the clicked image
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
  _enterImageView(panel) {
    this.savedView = this.controls.getView();
    this.imageView = true;
    const N = panel.normal;
    const t = Math.tan((this.camera.fov * Math.PI / 180) / 2);
    const dH = panel.mesh.scale.y / (2 * 0.9 * t);
    const dW = panel.mesh.scale.x / (2 * 0.9 * t * this.camera.aspect);
    this.controls.setView({
      target: panel.center.clone(),
      radius: Math.max(dH, dW),
      theta: Math.atan2(N.x, N.z),
      phi: Math.PI / 2,
    });
  }

  _exitImageView() {
    if (!this.imageView) return;
    this.imageView = false;
    if (this.savedView) this.controls.setView(this.savedView);
    this.savedView = null;
  }

  // F / Esc when not in image view: drop focus and frame the whole scene.
  _resetView() {
    this.imageView = false;
    this.savedView = null;
    this.focusedTower = null;
    this._frameAll();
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
    if (!this._lastMouse || this.controls._dragging) { label.hidden = true; return; }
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
    const available = this.allImages.length;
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
    o.classList.remove('hidden');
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
