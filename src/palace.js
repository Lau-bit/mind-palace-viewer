'use strict';

import * as THREE from './lib/three.module.js';
import { api } from './api.js';
import { dampingFor } from './controls.js';

const PLACEHOLDER_COLOR = 0x121a28;
const FRAME_COLOR = 0x1b2741;

// Builds the "data tower": a stack of polygonal floors whose wall segments are
// two-way displays — each segment shows an image on its outer face (seen while
// orbiting) and another on its inner face (seen from the open central void),
// back-to-back at the same radius. The void is hollow (no pillar), so you can
// zoom inside and see across to the far inner panels. Textures stream lazily and
// panels are frustum/distance culled so libraries up to 10000 images stay smooth.
export class Palace {
  constructor(scene) {
    this.scene = scene;
    this.root = new THREE.Group();
    scene.add(this.root);

    // One pivot group per tower, positioned at the tower's origin so it can be
    // spun about its own vertical axis (used by the "rotate tower to browse" mode).
    // Each holds that tower's structure + image panels in local coordinates.
    this.towerGroups = [];

    this.panels = [];
    this.imageMeshes = [];
    this.loader = new THREE.TextureLoader();
    this.loadedQueue = [];
    this.inFlight = 0;
    this.maxLoaded = 300;
    this.maxInFlight = 8;
    this.viewDistance = 120;
    this.bounds = new THREE.Box3();
    // Called whenever something here looks different, so the app draws it.
    this.onChange = () => {};
    // Goes up with every build: an image that was still loading for an earlier
    // one is thrown away when it arrives.
    this._generation = 0;
    this._needsStream = false;

    // Streaming progress, read by the app to drive the loading spinner.
    this.desiredCount = 0;
    this.pendingLoads = 0;
    this.towerInfos = [];
    // When paused (build canceled), culling still runs but no textures load or
    // unload — the scene freezes with whatever is already loaded.
    this.paused = false;

    this._accentColor = 0x4fa8ff;

    // Shared resources — one geometry / placeholder material across all panels
    // keeps memory and draw-call setup flat even at 10k images.
    this._unitPlane = new THREE.PlaneGeometry(1, 1);
    this._placeholderMat = new THREE.MeshBasicMaterial({ color: PLACEHOLDER_COLOR });
    this._frameMat = new THREE.MeshStandardMaterial({
      color: FRAME_COLOR,
      emissive: new THREE.Color(this._accentColor),
      emissiveIntensity: 0.12,
      roughness: 0.6,
      metalness: 0.3,
    });

    this._frustum = new THREE.Frustum();
    this._projScreen = new THREE.Matrix4();
    this._cullSphere = new THREE.Sphere();
    this._inRange = []; // reused scratch list of the panels within view distance
  }

  dispose() {
    this._generation++;
    // Textures are panel-owned; the traversal below frees the rest (geometries
    // and per-panel/structure materials), skipping the shared resources.
    for (const p of this.panels) {
      if (p.texture) p.texture.dispose();
    }
    this._disposeGroup(this.root);
    this.root.clear();
    this.towerGroups = [];
    this.towerInfos = [];
    this.panels = [];
    this.imageMeshes = [];
    this.loadedQueue = [];
    this.inFlight = 0;
    this.desiredCount = 0;
    this.pendingLoads = 0;
    this._inRange.length = 0;
    this.bounds.makeEmpty();
    this.onChange();
  }

  _disposeGroup(group) {
    group.traverse((o) => {
      if (o.geometry && o.geometry !== this._unitPlane) o.geometry.dispose();
      if (o.material) {
        const mats = Array.isArray(o.material) ? o.material : [o.material];
        for (const m of mats) {
          if (m !== this._frameMat && m !== this._placeholderMat) m.dispose();
        }
      }
    });
  }

  // Stop all texture streaming for the current build (Cancel). Stays paused
  // until the next build() resumes it.
  cancelStreaming() {
    this.paused = true;
  }

  build(images, cfg) {
    this.dispose();
    this.paused = false;

    const segments = Math.max(3, cfg.segments | 0);
    const radius = cfg.ringRadius;
    const floorHeight = cfg.floorHeight;
    const gap = THREE.MathUtils.clamp(cfg.gap, 0, 0.85);

    const faces = [];
    if (cfg.imagesOutside) faces.push('out');
    if (cfg.imagesInside) faces.push('in');
    if (faces.length === 0) faces.push('out'); // never end up with nowhere to put images

    // Exactly one image high per floor; each segment carries up to two faces.
    const facesPerCell = faces.length;
    const perFloor = segments * facesPerCell;

    const towerCount = THREE.MathUtils.clamp(cfg.towerCount | 0 || 1, 1, 8);
    const imagesPerTower = Math.max(1, cfg.imagesPerTower | 0 || perFloor);
    const baseY = 0;

    this._frameMat.emissive.setHex(this._accentColor);

    // Both faces of a wall sit at the same radius; the chord (hence cell size) is
    // shared across all towers.
    const chord = 2 * radius * Math.sin(Math.PI / segments);
    const cellW = chord * (1 - gap) * 0.98;
    const cellH = floorHeight * 0.8;

    const offsets = this._towerOffsets(towerCount, cfg.arrangement, radius, cfg.towerDistance);

    this.towerInfos = []; // {x, z, baseY, topY, group, angle, angleGoal} per tower
    let maxFloors = 1;
    let used = 0;
    let towersBuilt = 0;

    for (let t = 0; t < towerCount; t++) {
      const towerImages = images.slice(t * imagesPerTower, (t + 1) * imagesPerTower);
      if (towerImages.length === 0) break;
      const origin = offsets[t];
      const numFloors = Math.max(1, Math.ceil(towerImages.length / perFloor));
      maxFloors = Math.max(maxFloors, numFloors);
      used += towerImages.length;
      towersBuilt++;

      // Pivot at the tower origin; structure + panels are added in local coords
      // so rotating this group spins the whole tower in place.
      const towerGroup = new THREE.Group();
      towerGroup.position.set(origin.x, 0, origin.z);
      this.root.add(towerGroup);
      this.towerGroups.push(towerGroup);

      this._buildStructure(cfg, segments, radius, floorHeight, numFloors, baseY, towerGroup);
      this._placeTowerImages(towerImages, { segments, radius, floorHeight, faces, facesPerCell, baseY, cellW, cellH, origin, towerIndex: t, parent: towerGroup });

      const topY = baseY + numFloors * floorHeight;
      this.towerInfos.push({ x: origin.x, z: origin.z, baseY, topY, group: towerGroup, angle: 0, angleGoal: 0 });
      this.bounds.expandByPoint(new THREE.Vector3(origin.x - radius * 1.4, baseY - 2, origin.z - radius * 1.4));
      this.bounds.expandByPoint(new THREE.Vector3(origin.x + radius * 1.4, topY + 2, origin.z + radius * 1.4));
    }

    const topY = baseY + maxFloors * floorHeight;
    return {
      numFloors: maxFloors, perFloor, total: used, towers: towersBuilt,
      minY: baseY + floorHeight * 0.5,
      maxY: topY - floorHeight * 0.3,
      topY, radius,
      // True when only outer faces carry images — the configuration the
      // rotate-tower browsing mode is designed for.
      outsideOnly: faces.length === 1 && faces[0] === 'out',
    };
  }

  // Lay out tower centers (x,z) for the chosen arrangement.
  _towerOffsets(count, arrangement, radius, towerDistance) {
    if (count <= 1) return [{ x: 0, z: 0 }];
    // Distance between adjacent tower centres, as a multiple of tower radius.
    const spacing = radius * (towerDistance > 0 ? towerDistance : 2.6);
    const offs = [];
    if (arrangement === 'circle') {
      const r = spacing / (2 * Math.sin(Math.PI / count));
      for (let i = 0; i < count; i++) {
        const a = (i / count) * Math.PI * 2;
        offs.push({ x: Math.sin(a) * r, z: Math.cos(a) * r });
      }
    } else if (arrangement === 'square') {
      const cols = Math.ceil(Math.sqrt(count));
      const rows = Math.ceil(count / cols);
      for (let i = 0; i < count; i++) {
        const cx = i % cols;
        const cz = Math.floor(i / cols);
        offs.push({ x: (cx - (cols - 1) / 2) * spacing, z: (cz - (rows - 1) / 2) * spacing });
      }
    } else { // 'line' — side by side along X
      for (let i = 0; i < count; i++) {
        offs.push({ x: (i - (count - 1) / 2) * spacing, z: 0 });
      }
    }
    return offs;
  }

  _placeTowerImages(images, p) {
    const { segments, radius, floorHeight, faces, facesPerCell, baseY, cellW, cellH, origin, towerIndex, parent } = p;
    // Fill order keeps consecutive images side by side: a floor's whole outer
    // ring first (segment by segment around), then its whole inner ring, then up
    // to the next floor — rather than pairing the two faces of one segment.
    const perFloor = segments * facesPerCell;
    for (let i = 0; i < images.length; i++) {
      const img = images[i];
      const slot = i % perFloor;
      const floor = Math.floor(i / perFloor);
      const face = faces[Math.floor(slot / segments)];
      const rawCol = slot % segments;
      // The inner ring is viewed from the opposite side, so its angular order
      // appears mirrored. Lay it out in reversed column order so that advancing
      // to the next image (right arrow) always moves visually rightward — matching
      // the outer ring — instead of "press right to go left".
      const col = face === 'in' ? (segments - 1 - rawCol) : rawCol;

      const angle = (col / segments) * Math.PI * 2;
      const nx = Math.sin(angle);
      const nz = Math.cos(angle);
      // World-space front normal of this panel (horizontal): outward for 'out'
      // faces, inward for 'in'. Used to view an image head-on.
      const normal = face === 'out'
        ? new THREE.Vector3(nx, 0, nz)
        : new THREE.Vector3(-nx, 0, -nz);
      const y = baseY + floor * floorHeight + floorHeight * 0.5;
      // Position is local to the tower pivot (origin = 0,0). lookAt targets must
      // be in the SAME local space: the group isn't parented yet when lookAt runs,
      // so its eye is the local position — mixing in world targets would skew the
      // facing on any tower not at the origin (multi-tower layouts).
      const lpx = nx * radius;
      const lpz = nz * radius;

      const group = new THREE.Group();
      group.position.set(lpx, y, lpz);
      if (face === 'out') group.lookAt(lpx + nx, y, lpz + nz);
      else group.lookAt(0, y, 0); // face this tower's own centre
      const px = lpx + origin.x;
      const pz = lpz + origin.z;

      const mesh = new THREE.Mesh(this._unitPlane, this._placeholderMat);
      mesh.position.z = 0.15; // clear gap in front of the frame to avoid z-fighting
      mesh.scale.set(cellW, cellH, 1);
      mesh.userData.panelIndex = this.panels.length;
      mesh.matrixAutoUpdate = false;
      mesh.updateMatrix();
      group.add(mesh);

      let frame = null;
      if (this._showFrames) {
        frame = new THREE.Mesh(this._unitPlane, this._frameMat);
        frame.scale.set(cellW * 1.08, cellH * 1.08, 1);
        frame.matrixAutoUpdate = false;
        frame.updateMatrix();
        group.add(frame);
      }

      group.matrixAutoUpdate = false;
      group.updateMatrix();
      parent.add(group);
      this.imageMeshes.push(mesh);
      this.panels.push({
        group, mesh, frame,
        path: img.path,
        name: img.name,
        cell: { w: cellW, h: cellH },
        center: new THREE.Vector3(px, y, pz),
        normal,
        inside: face === 'in',
        towerIndex,
        boundRadius: 0.5 * Math.hypot(cellW, cellH) * 1.15,
        loaded: false,
        loading: false,
        texture: null,
      });
    }
  }

  _buildStructure(cfg, segments, radius, floorHeight, numFloors, baseY, parent) {
    this._showFrames = cfg.showFrames; // read by _placeTowerImages
    // Built in the tower pivot's local space, so its centre is at (0, *, 0).
    const ox = 0, oz = 0;
    const accent = new THREE.Color(this._accentColor);
    const coreH = numFloors * floorHeight + floorHeight;

    // Optional thin glowing beam — NOT a solid pillar, so the void stays see-through.
    if (cfg.showCore) {
      const beam = new THREE.Mesh(
        new THREE.CylinderGeometry(0.05, 0.05, coreH, 8),
        new THREE.MeshBasicMaterial({ color: accent, transparent: true, opacity: 0.7 })
      );
      beam.position.set(ox, baseY + coreH / 2 - floorHeight * 0.5, oz);
      parent.add(beam);
    }

    if (cfg.showFloors) {
      const slabMat = new THREE.MeshStandardMaterial({
        color: 0x0c1322, emissive: accent, emissiveIntensity: 0.06,
        roughness: 0.85, metalness: 0.4,
      });
      const rimMat = new THREE.MeshBasicMaterial({ color: accent, transparent: true, opacity: 0.5 });
      for (let f = 0; f <= numFloors; f++) {
        const y = baseY + f * floorHeight;
        const slab = new THREE.Mesh(
          new THREE.CylinderGeometry(radius * 1.06, radius * 1.06, 0.18, segments, 1),
          slabMat
        );
        slab.rotation.y = Math.PI / segments; // align flats with wall segments
        slab.position.set(ox, y, oz);
        parent.add(slab);

        const rim = new THREE.Mesh(new THREE.TorusGeometry(radius * 1.02, 0.04, 6, segments * 3), rimMat);
        rim.rotation.x = Math.PI / 2;
        rim.position.set(ox, y, oz);
        parent.add(rim);
      }
    }

    const pillarMat = new THREE.MeshStandardMaterial({
      color: 0x0c1322, roughness: 0.7, metalness: 0.5,
      emissive: accent, emissiveIntensity: 0.04,
    });
    const totalH = numFloors * floorHeight;
    for (let s = 0; s < segments; s++) {
      const angle = ((s + 0.5) / segments) * Math.PI * 2;
      const px = Math.sin(angle) * radius * 1.04 + ox;
      const pz = Math.cos(angle) * radius * 1.04 + oz;
      const pillar = new THREE.Mesh(new THREE.BoxGeometry(0.22, totalH, 0.22), pillarMat);
      pillar.position.set(px, baseY + totalH / 2, pz);
      parent.add(pillar);
    }
  }

  // Show the panels in the frustum and within view distance. Runs for every frame
  // that is drawn: any less often and images pop in late while turning.
  cull(camera) {
    if (this.panels.length === 0) return;
    this._needsStream = true;
    const camPos = camera.position;
    const maxDistSq = this.viewDistance * this.viewDistance;

    // Refresh camera world matrices so culling uses this frame's pose, not last
    // frame's (render() is what normally updates these, and runs after us).
    camera.updateMatrixWorld();
    camera.matrixWorldInverse.copy(camera.matrixWorld).invert();
    this._projScreen.multiplyMatrices(camera.projectionMatrix, camera.matrixWorldInverse);
    this._frustum.setFromProjectionMatrix(this._projScreen);

    // Frustum culling controls *rendering* only. Texture retention is based on
    // distance + budget (stream()) — NOT frustum — so an image that merely scrolls
    // off screen (e.g. while rotating) stays loaded and doesn't churn. `inRange`
    // panels are the candidates to keep textured.
    // Per-tower rotation (browse mode) moves panels in world space, so cull/stream
    // against the rotated position, not the at-rest `center`. Precompute each
    // tower's rotation; most are 0 (identity).
    const tinfo = this.towerInfos;
    const cosA = [], sinA = [];
    for (let t = 0; t < tinfo.length; t++) {
      cosA[t] = Math.cos(tinfo[t].angle || 0);
      sinA[t] = Math.sin(tinfo[t].angle || 0);
    }

    const sphere = this._cullSphere;
    const inRange = this._inRange;
    inRange.length = 0;
    for (const p of this.panels) {
      const ti = tinfo[p.towerIndex];
      const dx = p.center.x - ti.x, dz = p.center.z - ti.z;
      const ca = cosA[p.towerIndex], sa = sinA[p.towerIndex];
      const wx = ti.x + dx * ca + dz * sa;
      const wy = p.center.y;
      const wz = ti.z - dx * sa + dz * ca;
      const ddx = wx - camPos.x, ddy = wy - camPos.y, ddz = wz - camPos.z;
      const distSq = ddx * ddx + ddy * ddy + ddz * ddz;
      p._distSq = distSq;
      const within = distSq <= maxDistSq;
      sphere.center.set(wx, wy, wz);
      sphere.radius = p.boundRadius;
      const renderVisible = within && this._frustum.intersectsSphere(sphere);
      if (p.group.visible !== renderVisible) p.group.visible = renderVisible;
      if (within) inRange.push(p);
    }
  }

  // A few times a second: keep the nearest panels in range textured within the
  // budget, de-loading far ones so the freed slots can re-load nearer ones as the
  // camera moves. Works from the distances of the last cull().
  stream() {
    // While paused (build canceled), nothing is loaded or unloaded.
    if (this.paused || !this._needsStream) return;
    this._needsStream = false;
    const inRange = this._inRange;
    for (const p of this.panels) p._desired = false;

    // The nearest `maxLoaded` in-range panels are the ones we want textured.
    inRange.sort((a, b) => a._distSq - b._distSq);
    const desiredCount = Math.min(this.maxLoaded, inRange.length);
    for (let i = 0; i < desiredCount; i++) inRange[i]._desired = true;

    // De-load only what's no longer wanted: beyond view distance, or pushed out
    // of the budget by nearer panels. (With both limits off, nothing unloads.)
    for (let i = this.loadedQueue.length - 1; i >= 0; i--) {
      const p = this.loadedQueue[i];
      if (!p._desired) {
        this._unloadPanel(p);
        this.loadedQueue.splice(i, 1);
      }
    }

    // Re-load the nearest wanted panels that aren't loaded yet (bounded by the
    // freed budget and the in-flight concurrency limit).
    let slots = Math.min(this.maxInFlight - this.inFlight, this.maxLoaded - this.loadedQueue.length);
    for (let i = 0; i < desiredCount && slots > 0; i++) {
      const p = inRange[i];
      if (!p.loaded && !p.loading) {
        this._loadPanel(p);
        slots--;
      }
    }

    // Report progress: how many of the wanted panels still need a texture.
    let pending = 0;
    for (let i = 0; i < desiredCount; i++) if (!inRange[i].loaded) pending++;
    this.desiredCount = desiredCount;
    this.pendingLoads = pending;
  }

  _loadPanel(panel) {
    const generation = this._generation;
    panel.loading = true;
    this.inFlight++;
    this.loader.load(
      api.fileUrl(panel.path),
      (texture) => {
        if (generation !== this._generation) { texture.dispose(); return; }
        this.inFlight--;
        this._needsStream = true;
        panel.loading = false;
        texture.colorSpace = THREE.SRGBColorSpace;
        texture.anisotropy = 4;
        panel.texture = texture;
        panel.mesh.material = new THREE.MeshBasicMaterial({ map: texture, toneMapped: false });
        this._fitMesh(panel, texture.image);
        panel.loaded = true;
        this.loadedQueue.push(panel);
        this.onChange();
      },
      undefined,
      () => {
        if (generation !== this._generation) return;
        this.inFlight--;
        this._needsStream = true;
        panel.loading = false;
        panel.loaded = true; // don't retry a broken file
        panel.mesh.material = new THREE.MeshBasicMaterial({ color: 0x2a1420 });
        this.onChange();
      }
    );
  }

  _unloadPanel(panel) {
    if (panel.texture) { panel.texture.dispose(); panel.texture = null; }
    if (panel.mesh.material !== this._placeholderMat) panel.mesh.material.dispose();
    panel.mesh.material = this._placeholderMat;
    panel.mesh.scale.set(panel.cell.w, panel.cell.h, 1);
    panel.mesh.updateMatrix();
    panel.loaded = false;
    this.onChange();
  }

  // Fit the image to its cell preserving aspect; cell already fills most of the
  // wall segment so images appear large.
  _fitMesh(panel, image) {
    let w = panel.cell.w, h = panel.cell.h;
    if (image && image.width && image.height) {
      const cellAspect = panel.cell.w / panel.cell.h;
      const imgAspect = image.width / image.height;
      if (imgAspect > cellAspect) h = panel.cell.w / imgAspect;
      else w = panel.cell.h * imgAspect;
    }
    panel.mesh.scale.set(w, h, 1);
    panel.mesh.updateMatrix();
  }

  // Only what is on screen: a raycast also hits hidden meshes, such as images
  // beyond the view distance.
  raycastTargets() {
    return this.imageMeshes.filter((mesh) => mesh.parent.visible);
  }

  // Set a tower's target Y-rotation (radians), choosing the equivalent angle
  // nearest the current one so it spins the short way rather than unwinding.
  setTowerAngle(index, goal) {
    const ti = this.towerInfos[index];
    if (!ti) return;
    const twoPi = Math.PI * 2;
    let delta = (goal - ti.angle) % twoPi;
    if (delta > Math.PI) delta -= twoPi;
    else if (delta < -Math.PI) delta += twoPi;
    ti.angleGoal = ti.angle + delta;
  }

  // Animate all towers back to their un-rotated orientation (on leaving browse).
  resetTowerAngles() {
    for (let i = 0; i < this.towerInfos.length; i++) this.setTowerAngle(i, 0);
  }

  // Damp each tower toward its goal rotation. Returns true while any is moving.
  // `dt` = seconds since the last call.
  updateTowers(dt = 1 / 60) {
    let moving = false;
    const d = dampingFor(0.18, dt);
    for (const ti of this.towerInfos) {
      if (!ti.group) continue;
      const diff = ti.angleGoal - ti.angle;
      if (diff === 0) continue; // settled — leave the transform untouched
      if (Math.abs(diff) > 1e-4) ti.angle += diff * d;
      else ti.angle = ti.angleGoal; // snap the last sliver
      moving = true;
      ti.group.rotation.y = ti.angle;
    }
    return moving;
  }

  setAccent(hex) { this._accentColor = hex; }
}
