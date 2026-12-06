/**
 * chats.js — Ask AI conversations kept in this browser, to come back to.
 *
 * A chat is kept with its tables, so reopening it carries on exactly where it
 * stopped: the model sees the same turns and the same rows. That is more than
 * `localStorage` should hold (one table can be megabytes), so this is
 * IndexedDB, the browser's own database, with no library.
 *
 * Two stores: `chat-meta` holds what the History list shows and nothing else,
 * so the list never loads a table; `chat-body` holds the rest. Nothing leaves
 * the browser, and no API key is ever part of a chat.
 *
 * Every call resolves even where IndexedDB is unavailable (a private window,
 * blocked site data): the list is empty and a save reports `ok: false`, so the
 * conversation works and is simply not kept.
 */
import { newChartId } from './shelf.js';

const DB = 'opencharts';
const META = 'chat-meta';
const BODY = 'chat-body';
/** Chats kept. Past it the least recently used goes, never the one just saved. */
export const CHAT_LIMIT = 30;

/** Time plus a counter, the shelf's own ids: unique on this browser, and never a random number. */
export const newChatId = newChartId;

let opening = null;
const db = () => (opening ||= new Promise((resolve) => {
  let req;
  try { req = indexedDB.open(DB, 1); } catch { resolve(null); return; }
  req.onupgradeneeded = () => {
    const d = req.result;
    if (!d.objectStoreNames.contains(META)) d.createObjectStore(META, { keyPath: 'id' });
    if (!d.objectStoreNames.contains(BODY)) d.createObjectStore(BODY, { keyPath: 'id' });
  };
  req.onsuccess = () => resolve(req.result);
  req.onerror = () => resolve(null);
  req.onblocked = () => resolve(null);
}));

const read = (req) => new Promise((resolve) => {
  req.onsuccess = () => resolve(req.result);
  req.onerror = () => resolve(null);
});
const finished = (tx) => new Promise((resolve) => {
  tx.oncomplete = () => resolve(true);
  tx.onerror = () => resolve(false);
  tx.onabort = () => resolve(false);
});

// Strictly increasing, so two saves in one millisecond still have an order to evict by.
let lastStamp = 0;
const stamp = () => (lastStamp = Math.max(Date.now(), lastStamp + 1));

/** Every kept chat, newest first: `{ id, title, createdAt, updatedAt, tables, charts }`. */
export async function listChats() {
  const d = await db();
  if (!d) return [];
  const all = await read(d.transaction(META).objectStore(META).getAll());
  return (all || []).sort((a, b) => b.updatedAt - a.updatedAt);
}

/** One chat with its messages, log and tables, or null. */
export async function getChat(id) {
  const d = await db();
  if (!d) return null;
  const tx = d.transaction([META, BODY]);
  const [meta, body] = await Promise.all([read(tx.objectStore(META).get(id)), read(tx.objectStore(BODY).get(id))]);
  // The body last: its `tables` are the tables themselves, where the list keeps only their names.
  return meta && body ? { ...meta, ...body } : null;
}

/**
 * Keep a chat, or update it. `{ id, title, messages, items, tables, told }`.
 * Returns `{ ok, evicted }`, the number of old chats that went to make room.
 */
export async function saveChat(chat) {
  const d = await db();
  if (!d) return { ok: false, evicted: 0 };
  const old = await read(d.transaction(META).objectStore(META).get(chat.id));
  const now = stamp();
  // A JSON copy: only data goes in, whatever the adapter left on a turn.
  const body = JSON.parse(JSON.stringify({
    id: chat.id, messages: chat.messages || [], items: chat.items || [], tables: chat.tables || [], told: chat.told || '',
  }));
  const meta = {
    id: chat.id,
    title: String(chat.title || 'Chat').slice(0, 60),
    createdAt: old ? old.createdAt : now,
    updatedAt: now,
    tables: body.tables.map((t) => t.name),
    charts: body.items.filter((i) => i.kind === 'card').length,
  };
  const tx = d.transaction([META, BODY], 'readwrite');
  tx.objectStore(META).put(meta);
  tx.objectStore(BODY).put(body);
  if (!(await finished(tx))) return { ok: false, evicted: 0 };
  const others = (await listChats()).filter((c) => c.id !== chat.id);
  const gone = others.slice(CHAT_LIMIT - 1);
  for (const c of gone) await removeChat(c.id);
  return { ok: true, evicted: gone.length };
}

/** Forget a chat. The charts it made stay in My charts. */
export async function removeChat(id) {
  const d = await db();
  if (!d) return false;
  const tx = d.transaction([META, BODY], 'readwrite');
  tx.objectStore(META).delete(id);
  tx.objectStore(BODY).delete(id);
  return finished(tx);
}
