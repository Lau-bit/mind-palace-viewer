'use strict';

// Settings form definition. `kind: 'struct'` fields rebuild the tower geometry;
// `kind: 'live'` fields apply immediately without a rebuild.
const FIELDS = [
  { section: 'Startup' },
  { key: 'startupMode', label: 'On launch', type: 'select', kind: 'live',
    options: [
      ['empty', 'Open empty (paused)'],
      ['folder', 'Reopen last folder'],
      ['categorized', 'Reopen last categorized root'],
    ] },

  { section: 'Structure' },
  { key: 'segments', label: 'Wall segments per floor', type: 'range', min: 3, max: 16, step: 1, kind: 'struct' },
  { key: 'ringRadius', label: 'Tower radius', type: 'range', min: 5, max: 24, step: 0.5, kind: 'struct' },
  { key: 'floorHeight', label: 'Floor height', type: 'range', min: 3, max: 12, step: 0.5, kind: 'struct' },
  { key: 'gap', label: 'Wall gap (holes)', type: 'range', min: 0, max: 0.8, step: 0.05, kind: 'struct' },
  { key: 'imagesOutside', label: 'Display images outside', type: 'toggle', kind: 'struct' },
  { key: 'imagesInside', label: 'Display images inside', type: 'toggle', kind: 'struct' },

  { section: 'Arrangement' },
  { key: 'arrangement', label: 'Tower arrangement', type: 'select', kind: 'struct',
    options: [['line', 'Side by side'], ['square', 'Square pattern'], ['circle', 'Circular pattern']] },
  { key: 'towerCount', label: 'Tower count', type: 'range', min: 1, max: 8, step: 1, kind: 'struct' },
  { key: 'towerDistance', label: 'Tower distance', type: 'range', min: 2, max: 8, step: 0.1, kind: 'struct' },
  { key: 'imagesPerTower', label: 'Images per tower', type: 'number', min: 1, max: 10000, step: 50, kind: 'struct' },
  { key: '_build', label: 'Build scene', type: 'button' },

  { section: 'Content' },
  { key: 'sampleMode', label: 'Random sample mode', type: 'toggle', kind: 'struct' },
  { key: 'sampleSize', label: 'Sample size (max images)', type: 'number', min: 10, max: 10000, step: 50, kind: 'struct' },
  { key: 'sortOrder', label: 'Order images by', type: 'select', kind: 'struct',
    options: [['name', 'Name'], ['newest', 'Newest first'], ['oldest', 'Oldest first'], ['random', 'Random']] },

  { section: 'Browsing' },
  { key: 'rotateTower', label: 'Rotate tower to browse (outside-only)', type: 'toggle', kind: 'live' },

  { section: 'Appearance' },
  { key: 'showGrid', label: 'Data grid ground', type: 'toggle', kind: 'live' },
  { key: 'showCore', label: 'Glowing core beam', type: 'toggle', kind: 'struct' },
  { key: 'showFloors', label: 'Floor slabs & rims', type: 'toggle', kind: 'struct' },
  { key: 'showFrames', label: 'Image frames', type: 'toggle', kind: 'struct' },
  { key: 'ambient', label: 'Ambient light', type: 'range', min: 0, max: 1.5, step: 0.05, kind: 'live' },

  { section: 'Performance' },
  { key: 'budgetEnabled', label: 'Limit loaded images', type: 'toggle', kind: 'live' },
  { key: 'textureBudget', label: 'Loaded image budget (count)', type: 'number', min: 20, max: 10000, step: 20, kind: 'live' },
  { key: 'viewDistanceEnabled', label: 'Limit view distance', type: 'toggle', kind: 'live' },
  { key: 'viewDistance', label: 'View distance', type: 'range', min: 40, max: 400, step: 10, kind: 'live' },
  { key: 'fpsCap', label: 'FPS cap', type: 'select', kind: 'live', numeric: true,
    options: [['0', 'Unlimited'], ['30', '30'], ['60', '60'], ['120', '120'], ['141', '141']] },
];

export class UI {
  constructor(cfg, callbacks) {
    this.cfg = cfg;
    this.cb = callbacks; // { onStruct, onLive }
    this.hidden = false;

    this.els = {
      ui: document.getElementById('ui'),
      uiRight: document.getElementById('ui-right'),
      bottomLeft: document.getElementById('ui-bottomleft'),
      restore: document.getElementById('btn-ui-restore'),
      settings: document.getElementById('settings'),
      info: document.getElementById('info'),
      camera: document.getElementById('camera'),
      cameraTowers: document.getElementById('camera-towers'),
      settingsBody: document.getElementById('settings-body'),
      categorySection: document.getElementById('category-section'),
      categoryList: document.getElementById('category-list'),
      viewNote: document.getElementById('view-note'),
      viewPanel: document.getElementById('view-panel'),
      status: document.getElementById('status'),
      infoStats: document.getElementById('info-stats'),
    };
    this._panels = ['settings', 'info', 'camera'];

    this._structTimer = null;
    this._buildForm();
    // Shared with the other viewers. A picture on a wall cannot be blurred, so
    // there is no "Blur" here and such images are left out.
    this._viewPanel = globalThis.mediaViewPanel.create(this.els.viewPanel, {
      canBlur: false,
      classes: {
        group: 'view-group', title: 'section-title', row: 'view-row', select: 'view-select',
        preset: 'btn view-preset', button: 'btn view-save',
      },
      onChange: (changes) => { this.cb.onView(changes); this._setPending(); },
      onSave: () => this.cb.onSaveView(),
    });
    this._wire();
  }

  // `saved` = the view the app opens with. `categorized` = a categorized root is open.
  syncView(view, saved, categorized) {
    this._viewPanel.sync(view, saved);
    this.els.viewNote.textContent = categorized
      ? 'What is left out of the scene. Applies when you build it.'
      : 'In a plain folder only the NSFW levels count, and images nobody has checked are shown. Applies when you build the scene.';
  }

  _wire() {
    document.getElementById('btn-ui').onclick = () => this.toggleUI();
    this.els.restore.onclick = () => this.toggleUI();
    document.getElementById('btn-settings').onclick = () => this.togglePanel('settings');
    document.getElementById('btn-info').onclick = () => this.togglePanel('info');
    document.getElementById('btn-camera').onclick = () => this.togglePanel('camera');
    document.querySelectorAll('.icon-btn.close').forEach((b) => {
      b.onclick = () => this.closePanel(b.dataset.close);
    });
    // Camera preset / tower buttons (delegated so dynamic tower buttons work).
    this.els.camera.addEventListener('click', (e) => {
      const b = e.target.closest('[data-cam]');
      if (b && this.cb.onCamera) this.cb.onCamera(b.dataset.cam);
    });
  }

  // Render category include-checkboxes for a categorized folder. Toggling a box
  // updates cfg.excludedCategories and marks the build pending (applies on Build).
  // The section is always shown so the feature is discoverable; when the folder
  // isn't categorized it explains why instead of hiding silently.
  setCategories(categorized, categories, hasUncategorized) {
    const section = this.els.categorySection;
    const list = this.els.categoryList;
    list.innerHTML = '';
    section.hidden = false;

    if (!categorized) {
      list.appendChild(this._catNote(
        'No categories found in this folder. Categorize it with image-categorizer ' +
        '(creates an .image-categorizer.json here) to filter by category.'));
      return;
    }

    const entries = (categories || []).map((c) => ({ key: c, label: c }));
    if (hasUncategorized) entries.push({ key: '__uncategorized__', label: 'Uncategorized' });
    if (entries.length === 0) {
      list.appendChild(this._catNote(
        'Categorized folder detected, but no images matched a category.'));
      return;
    }

    if (!Array.isArray(this.cfg.excludedCategories)) this.cfg.excludedCategories = [];
    const excluded = new Set(this.cfg.excludedCategories);

    for (const e of entries) {
      const row = document.createElement('label');
      row.className = 'cat-row';
      const cb = document.createElement('input');
      cb.type = 'checkbox';
      cb.checked = !excluded.has(e.key);
      cb.onchange = () => {
        const set = new Set(this.cfg.excludedCategories);
        if (cb.checked) set.delete(e.key);
        else set.add(e.key);
        this.cfg.excludedCategories = [...set];
        this._setPending();
      };
      const span = document.createElement('span');
      span.textContent = e.label;
      row.append(cb, span);
      list.append(row);
    }
  }

  _catNote(text) {
    const p = document.createElement('p');
    p.className = 'muted';
    p.style.margin = '0';
    p.textContent = text;
    return p;
  }

  // Rebuild the "Focus tower" button list for the current tower count.
  setTowers(count) {
    const c = this.els.cameraTowers;
    c.innerHTML = '';
    for (let i = 0; i < count; i++) {
      const b = document.createElement('button');
      b.className = 'btn';
      b.textContent = `Tower ${i + 1}`;
      b.dataset.cam = `tower:${i}`;
      c.appendChild(b);
    }
  }

  _buildForm() {
    const body = this.els.settingsBody;
    body.innerHTML = '';
    for (const f of FIELDS) {
      if (f.section) {
        const h = document.createElement('div');
        h.className = 'section-title';
        h.textContent = f.section;
        body.appendChild(h);
        continue;
      }
      body.appendChild(this._buildField(f));
    }
  }

  _buildField(f) {
    const wrap = document.createElement('div');
    const val = this.cfg[f.key];

    if (f.type === 'range') {
      wrap.className = 'field';
      const label = document.createElement('label');
      label.textContent = f.label;
      const row = document.createElement('div');
      row.className = 'row';
      const input = document.createElement('input');
      input.type = 'range';
      input.min = f.min; input.max = f.max; input.step = f.step; input.value = val;
      const out = document.createElement('span');
      out.className = 'val';
      out.textContent = fmt(val);
      input.oninput = () => {
        const v = parseFloat(input.value);
        this.cfg[f.key] = v;
        out.textContent = fmt(v);
        this._emit(f);
      };
      row.append(input, out);
      wrap.append(label, row);
    } else if (f.type === 'button') {
      wrap.className = 'field';
      const btn = document.createElement('button');
      btn.className = 'btn primary build-btn';
      btn.textContent = f.label;
      btn.style.width = '100%';
      btn.onclick = () => { if (this.cb.onSwitch) this.cb.onSwitch(); };
      this._buildBtn = btn;
      wrap.append(btn);
    } else if (f.type === 'number') {
      wrap.className = 'field';
      const label = document.createElement('label');
      label.textContent = f.label;
      const input = document.createElement('input');
      input.type = 'number';
      input.min = f.min; input.max = f.max; input.step = f.step; input.value = val;
      // Taken when it is finished (Enter, leaving the field, the arrows), not on the
      // way: "1000" starts as "1", which would unload nearly every image.
      input.onchange = () => {
        const v = Math.round(parseFloat(input.value));
        const next = Number.isFinite(v) ? Math.max(f.min, Math.min(f.max, v)) : this.cfg[f.key];
        input.value = next;
        if (next === this.cfg[f.key]) return;
        this.cfg[f.key] = next;
        this._emit(f);
      };
      wrap.append(label, input);
    } else if (f.type === 'select') {
      wrap.className = 'field';
      const label = document.createElement('label');
      label.textContent = f.label;
      const sel = document.createElement('select');
      for (const [v, t] of f.options) {
        const opt = document.createElement('option');
        opt.value = v; opt.textContent = t;
        if (String(v) === String(val)) opt.selected = true;
        sel.appendChild(opt);
      }
      sel.onchange = () => {
        this.cfg[f.key] = f.numeric ? parseFloat(sel.value) : sel.value;
        this._emit(f);
      };
      wrap.append(label, sel);
    } else if (f.type === 'toggle') {
      wrap.className = 'field check';
      const label = document.createElement('label');
      label.textContent = f.label;
      const sw = document.createElement('label');
      sw.className = 'switch';
      const input = document.createElement('input');
      input.type = 'checkbox';
      input.checked = !!val;
      const track = document.createElement('span');
      track.className = 'track';
      input.onchange = () => { this.cfg[f.key] = input.checked; this._emit(f); };
      sw.append(input, track);
      wrap.append(label, sw);
    }
    return wrap;
  }

  _emit(f) {
    if (f.kind === 'live') {
      // Live tweaks apply immediately (no image reload).
      this.cb.onLive(f.key);
    } else {
      // Structural changes are deferred: nothing reloads until "Build scene".
      this._setPending();
    }
  }

  _setPending() {
    if (this._buildBtn) this._buildBtn.classList.add('pending');
  }

  clearPending() {
    if (this._buildBtn) this._buildBtn.classList.remove('pending');
  }

  // Disable the in-form Build button while the app is busy (e.g. scanning), so
  // structural changes can't kick off a rebuild mid-scan.
  setBusy(busy) {
    if (this._buildBtn) this._buildBtn.disabled = busy;
  }

  toggleUI() {
    this.hidden = !this.hidden;
    this.els.ui.classList.toggle('hidden', this.hidden);
    this.els.uiRight.classList.toggle('hidden', this.hidden);
    this.els.bottomLeft.classList.toggle('hidden', this.hidden);
    this.els.restore.hidden = !this.hidden;
    if (this.hidden) {
      // Remember which panels were open so we can reopen them on the way back.
      this._panelState = {};
      for (const p of this._panels) {
        this._panelState[p] = !this.els[p].hidden;
        this.els[p].hidden = true;
      }
    } else if (this._panelState) {
      for (const p of this._panels) this.els[p].hidden = !this._panelState[p];
    }
  }

  togglePanel(name) {
    const willShow = this.els[name].hidden;
    for (const p of this._panels) this.els[p].hidden = true;
    if (willShow) this.els[name].hidden = false;
  }

  closePanel(name) {
    this.els[name].hidden = true;
  }

  setStatus(text) {
    this.els.status.textContent = text;
  }

  setStats(html) {
    this.els.infoStats.innerHTML = html;
  }
}

function fmt(v) {
  return Number.isInteger(v) ? String(v) : v.toFixed(2).replace(/\.?0+$/, '');
}
