/**
 * KMA Hub — Safe localStorage JSON helpers
 * File: src/core/storage.js
 */

export function readJsonStorage(key, fallbackValue) {
  try {
    const raw = localStorage.getItem(key);
    if (!raw) return fallbackValue;
    const parsed = JSON.parse(raw);
    return parsed === null || parsed === undefined ? fallbackValue : parsed;
  } catch {
    return fallbackValue;
  }
}

export function writeJsonStorage(key, value) {
  try {
    localStorage.setItem(key, JSON.stringify(value));
    return true;
  } catch {
    return false;
  }
}
