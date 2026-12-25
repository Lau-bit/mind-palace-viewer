# Mind Palace Viewer

A 3D "mind palace" image viewer built with **Three.js** and **Tauri v2**. Point it at a
folder of images and they're arranged on the walls of navigable, multi-floor **data towers**
you can orbit, fly into, and explore.

![Three.js](https://img.shields.io/badge/Three.js-r167-blue) ![Tauri](https://img.shields.io/badge/Tauri-v2-orange)

## Features

- **Two open modes**
  - *Folder* — pick any folder; images are shown as-is, except that a folder inside a
    categorized library leaves out images whose NSFW level is set to Hide.
  - *Categorized root* — pick a folder categorized by [image-categorizer] and filter by
    type with checkboxes, and by NSFW level, people, streamers and amount of text.
  - Plus an **empty / paused** startup mode that idles the renderer to save CPU/GPU.
- **Navigable towers** — orbit (left-drag), pan up/down floors (right-drag), dolly in/out
  through the walls into the hollow core (wheel). Each wall segment is a two-way display
  (image facing out *and* in).
- **Multiple towers** — 1–8 towers arranged side-by-side, in a square, or in a circle, with
  adjustable spacing.
- **Camera presets** — focus any tower, recenter, ground-level look-up, or top-down sky view;
  clickable ground/sky pads in the scene. Single-click a tower to focus it; click an image to
  view it head-on filling ~90% of the window (click again / Esc to return).
- **Scales to thousands of images** — distance-based lazy texture streaming with a load
  budget, frustum + view-distance culling, frozen static matrices, and a random-sample mode.
- **Infinite blue data-grid ground**, deferred "Build scene" rebuilds, and a non-blocking
  loading spinner with cancel/rebuild.

The selected folder and all settings persist between launches.

## Develop / run

Requires [Node.js](https://nodejs.org/) and the [Rust toolchain](https://rustup.rs/) plus the
[Tauri v2 prerequisites](https://v2.tauri.app/start/prerequisites/).

```bash
npm install
npm run dev      # tauri dev
npm run build    # tauri build (production bundle)
```

## Layout

```
src/                 frontend (plain ESM, no bundler)
  lib/three.module.js  vendored Three.js (CSP is script-src 'self')
  app.js               orchestrator: scene, render loop, settings, input
  palace.js            tower geometry + lazy texture streaming
  controls.js          custom orbit + vertical-pan camera controls
  ui.js                settings / info / camera panels
  media-filter.js      what is shown or left out (same file in every viewer)
  media-view-panel.js  the controls for it (same file in every viewer)
  api.js               Tauri bridge
src-tauri/           Rust backend (folder scan, settings, categorizer sidecar);
                       media_labels.rs reads the categorizer's label store
```

## Notes

- Three.js is vendored locally because the app's CSP restricts scripts to `'self'`.
- Categorized mode matches the [image-categorizer] content hash (file size + first 64 KB via
  Rust's `DefaultHasher`); the two apps must be built with the same Rust toolchain for the
  hashes to line up.

[image-categorizer]: https://github.com/
