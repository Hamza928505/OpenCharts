/**
 * ai.js — which provider, which model, and the reader's own key.
 *
 * A key is held in memory, for as long as the tab is open, unless the reader
 * ticks Remember — then it is kept in this browser's localStorage as plain
 * text, and the dialog says exactly that. Nothing pretends to encrypt it: a
 * key this page can read back is a key any script on the page could read.
 *
 * One key per provider, and a key goes only to its own provider (see
 * `ai-providers.js`). A custom address owns the key typed for it: change the
 * address and that key is forgotten, so it can never be sent somewhere the
 * reader did not type it for.
 *
 * Nothing else in the studio reads a key. A spec, a share link, the shelf, a
 * board and an export are built without this module, and the suite checks a
 * key appears in none of them.
 */

const SETTINGS_KEY = 'opencharts.ai';
const keyName = (provider) => `opencharts.ai.key.${provider}`;
const held = new Map();

const read = (k) => { try { return localStorage.getItem(k); } catch { return null; } };
const write = (k, v) => {
  try { if (v == null) localStorage.removeItem(k); else localStorage.setItem(k, v); } catch { /* private window: memory only */ }
};

/** `{ provider, models: { [provider]: id }, base }`. Holds no key. */
export function getSettings() {
  let s = {};
  try { s = JSON.parse(read(SETTINGS_KEY) || '{}') || {}; } catch { s = {}; }
  return {
    provider: typeof s.provider === 'string' ? s.provider : 'gemini',
    models: s.models && typeof s.models === 'object' ? s.models : {},
    base: typeof s.base === 'string' ? s.base : '',
  };
}

export function saveSettings(patch) {
  const next = { ...getSettings(), ...patch };
  write(SETTINGS_KEY, JSON.stringify(next));
  return next;
}

export function setModel(provider, model) {
  const s = getSettings();
  return saveSettings({ models: { ...s.models, [provider]: String(model || '').trim() } });
}

export const getKey = (provider) => held.get(provider) || read(keyName(provider)) || '';
export const isRemembered = (provider) => !!read(keyName(provider));

export function setKey(provider, key, remember) {
  const k = String(key || '').trim();
  if (!k) { removeKey(provider); return; }
  held.set(provider, k);
  write(keyName(provider), remember ? k : null);
}

export function removeKey(provider) {
  held.delete(provider);
  write(keyName(provider), null);
}

/** A new custom address forgets the key typed for the old one. */
export function setCustomBase(base) {
  if (getSettings().base !== base) removeKey('custom');
  saveSettings({ base });
}

/** Everything an adapter needs for one call. */
export function currentConfig() {
  const s = getSettings();
  return { provider: s.provider, model: s.models[s.provider] || '', key: getKey(s.provider), base: s.base };
}
