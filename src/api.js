'use strict';

// Thin wrapper over the Tauri bridge. withGlobalTauri exposes window.__TAURI__.
const tauri = window.__TAURI__ || {};
const invoke = tauri.core?.invoke;
const dialog = tauri.dialog;
const convertFileSrc = tauri.core?.convertFileSrc;

if (!invoke || !dialog || !convertFileSrc) {
  console.error('Tauri API unavailable — is the app running under Tauri?');
}

export const api = {
  // Open a native folder picker; returns the chosen path or null.
  async chooseFolder() {
    const selected = await dialog.open({ directory: true, multiple: false, title: 'Choose image folder' });
    return selected || null;
  },

  // Recursively list image files under a folder. When categorized is true, the
  // folder is treated as a categorizer root and category data is read.
  listImages(folder, categorized) {
    return invoke('list_images', { folder, categorized: !!categorized });
  },

  loadSettings() {
    return invoke('load_settings');
  },

  saveSettings(settings) {
    return invoke('save_settings', { settings });
  },

  // Turn an absolute file path into a URL the webview can load.
  fileUrl(path) {
    return convertFileSrc(path);
  },
};
