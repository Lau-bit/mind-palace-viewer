'use strict';

import * as THREE from './lib/three.module.js';

// Orbit + vertical-pan controls tailored to the tower:
//  - left drag  : orbit (azimuth + polar) around the target
//  - right drag : pan the target up/down the tower (and azimuth on x)
//  - wheel      : dolly the radius in/out (small enough to pass through walls)
// Damped, but with NO idle motion: when input stops and damping settles,
// nothing moves on its own.
export class TowerControls {
  constructor(camera, dom) {
    this.camera = camera;
    this.dom = dom;

    this.target = new THREE.Vector3(0, 0, 0);
    this.targetGoal = this.target.clone();

    // Spherical coordinates of the camera relative to the target.
    this.radius = 26;
    this.theta = Math.PI * 0.25;     // azimuth
    this.phi = Math.PI * 0.46;       // polar (from +Y)
    this.radiusGoal = this.radius;
    this.thetaGoal = this.theta;
    this.phiGoal = this.phi;

    this.minRadius = 0.6;
    this.maxRadius = 200;
    this.minPhi = 0.12;
    this.maxPhi = Math.PI - 0.12;
    this.damping = 0.14;
    this.minY = -1e6;
    this.maxY = 1e6;

    this._dragging = null; // 'orbit' | 'pan'
    this._lastX = 0;
    this._lastY = 0;
    this.changed = true;
    // When false, user input is ignored (e.g. while the tower is still loading)
    // but update() still runs so the camera can settle into its framing.
    this.enabled = true;

    this._bind();
  }

  _bind() {
    const dom = this.dom;
    dom.addEventListener('contextmenu', (e) => e.preventDefault());
    dom.addEventListener('pointerdown', (e) => this._onDown(e));
    window.addEventListener('pointermove', (e) => this._onMove(e));
    window.addEventListener('pointerup', () => this.release());
    // The button can go up where the page never hears of it (another window takes
    // over mid-drag); without these the camera would stay glued to the pointer.
    window.addEventListener('pointercancel', () => this.release());
    window.addEventListener('blur', () => this.release());
    dom.addEventListener('wheel', (e) => this._onWheel(e), { passive: false });
  }

  _onDown(e) {
    if (!this.enabled) return;
    if (e.button === 0) this._dragging = 'orbit';
    else if (e.button === 2) this._dragging = 'pan';
    else return;
    this._lastX = e.clientX;
    this._lastY = e.clientY;
    this.dom.classList.add('grabbing');
    try { this.dom.setPointerCapture(e.pointerId); } catch (_) {}
  }

  _onMove(e) {
    if (!this._dragging) return;
    if (e.buttons === 0) { this.release(); return; }
    const dx = e.clientX - this._lastX;
    const dy = e.clientY - this._lastY;
    this._lastX = e.clientX;
    this._lastY = e.clientY;

    if (this._dragging === 'orbit') {
      this.thetaGoal -= dx * 0.006;
      this.phiGoal = clamp(this.phiGoal - dy * 0.006, this.minPhi, this.maxPhi);
    } else if (this._dragging === 'pan') {
      // Vertical drag moves the target up/down the tower; horizontal nudges azimuth.
      const speed = Math.max(0.04, this.radius * 0.012);
      this.targetGoal.y = clamp(this.targetGoal.y + dy * speed, this.minY, this.maxY);
      this.thetaGoal -= dx * 0.004;
    }
    this.changed = true;
  }

  // End a drag, if there is one.
  release() {
    this._dragging = null;
    this.dom.classList.remove('grabbing');
  }

  _onWheel(e) {
    if (!this.enabled) return;
    e.preventDefault();
    const factor = Math.exp(e.deltaY * 0.0011);
    this.radiusGoal = clamp(this.radiusGoal * factor, this.minRadius, this.maxRadius);
    this.changed = true;
  }

  // Smoothly move the orbit to look at a point at a given distance.
  focus(point, radius) {
    this.targetGoal.copy(point);
    if (radius != null) this.radiusGoal = clamp(radius, this.minRadius, this.maxRadius);
    this.changed = true;
  }

  // Snapshot the current orbit goal so it can be restored later (e.g. returning
  // from an image close-up to the pre-click position).
  getView() {
    return {
      target: this.targetGoal.clone(),
      radius: this.radiusGoal,
      theta: this.thetaGoal,
      phi: this.phiGoal,
    };
  }

  // Camera preset: set any of target / radius / azimuth / polar. Only the
  // provided fields change; pan and zoom behaviour are otherwise untouched.
  setView({ target, radius, theta, phi }) {
    if (target) this.targetGoal.copy(target);
    if (radius != null) this.radiusGoal = clamp(radius, this.minRadius, this.maxRadius);
    // Pick the equivalent azimuth nearest the *current* theta so the camera
    // takes the shortest path instead of unwinding several revolutions (theta
    // accumulates unbounded from orbit drags, while presets give angles in
    // [-π, π]).
    if (theta != null) this.thetaGoal = nearestAngle(this.theta, theta);
    if (phi != null) this.phiGoal = clamp(phi, this.minPhi, this.maxPhi);
    this.changed = true;
  }

  // Fit a bounding box in view from outside.
  frame(box) {
    const phi = Math.PI * 0.46;
    this.setView({ target: box.getCenter(new THREE.Vector3()), radius: this.fitRadius(box, this.thetaGoal, phi), phi });
  }

  // Distance from the centre of a box at which all of it is in view, in a window
  // of any shape, seen from the given direction.
  fitRadius(box, theta = this.thetaGoal, phi = this.phiGoal) {
    const tanV = Math.tan((this.camera.fov * Math.PI) / 360);
    const tanH = tanV * this.camera.aspect;
    const half = box.getSize(new THREE.Vector3()).multiplyScalar(0.5);
    // The camera's own axes: towards it, to its right and up.
    const back = new THREE.Vector3(Math.sin(phi) * Math.sin(theta), Math.cos(phi), Math.sin(phi) * Math.cos(theta));
    const right = new THREE.Vector3(Math.cos(theta), 0, -Math.sin(theta));
    const up = new THREE.Vector3().crossVectors(back, right);
    const corner = new THREE.Vector3();
    let radius = 0;
    for (let i = 0; i < 8; i++) {
      corner.set(i & 1 ? half.x : -half.x, i & 2 ? half.y : -half.y, i & 4 ? half.z : -half.z);
      const near = corner.dot(back);
      radius = Math.max(radius, near + Math.abs(corner.dot(right)) / tanH, near + Math.abs(corner.dot(up)) / tanV);
    }
    return radius * 1.06;
  }

  // Let the camera go far enough out to see all of a box, whichever way it looks.
  setExtent(box) {
    const size = box.getSize(new THREE.Vector3()).length();
    const tan = Math.tan((this.camera.fov * Math.PI) / 360) * Math.min(1, this.camera.aspect);
    this.maxRadius = Math.max(200, (size / 2) * (1 + 1 / tan) * 1.2);
  }

  setVerticalLimits(minY, maxY) {
    this.minY = minY;
    this.maxY = maxY;
  }

  // `dt` = seconds since the last call, so a frame cap or a faster screen does not
  // change how quickly the camera gets there. Returns true while anything moves.
  update(dt = 1 / 60) {
    if (!this.changed) return false;
    const d = dampingFor(this.damping, dt);
    this.theta += (this.thetaGoal - this.theta) * d;
    this.phi += (this.phiGoal - this.phi) * d;
    this.radius += (this.radiusGoal - this.radius) * d;
    this.target.lerp(this.targetGoal, d);

    const settled =
      Math.abs(this.thetaGoal - this.theta) < 1e-4 &&
      Math.abs(this.phiGoal - this.phi) < 1e-4 &&
      Math.abs(this.radiusGoal - this.radius) < 1e-3 &&
      this.target.distanceToSquared(this.targetGoal) < 1e-6;
    if (settled) {
      this.theta = this.thetaGoal;
      this.phi = this.phiGoal;
      this.radius = this.radiusGoal;
      this.target.copy(this.targetGoal);
      this.changed = false;
    }

    const sinPhi = Math.sin(this.phi);
    this.camera.position.set(
      this.target.x + this.radius * sinPhi * Math.sin(this.theta),
      this.target.y + this.radius * Math.cos(this.phi),
      this.target.z + this.radius * sinPhi * Math.cos(this.theta)
    );
    this.camera.lookAt(this.target);
    return true;
  }
}

// How much of the way to go in `dt` seconds, for a motion that goes `perFrame`
// of the way in each frame at 60 frames a second.
export function dampingFor(perFrame, dt) {
  return 1 - Math.pow(1 - perFrame, dt * 60);
}

function clamp(v, lo, hi) {
  return Math.min(hi, Math.max(lo, v));
}

// Return the angle equivalent to `goal` (mod 2π) that is closest to `current`,
// so a damped lerp from `current` rotates at most half a turn.
function nearestAngle(current, goal) {
  const twoPi = Math.PI * 2;
  let delta = (goal - current) % twoPi;
  if (delta > Math.PI) delta -= twoPi;
  else if (delta < -Math.PI) delta += twoPi;
  return current + delta;
}
