/**
 * The studio's starting place: a chat about your data, and nothing else.
 * Saved charts live in the gallery's My charts strip, old chats in the chat's
 * own History, and every chart type in the library.
 *
 * The chat is the same `AiPanel` as the editor's AI column. It works without
 * a key too: attach a table and its suggestion chips open a chart on it. A
 * chart the chat makes opens in the editor once the request is over, with
 * the conversation carried into the editor's column (`?chat=`).
 */
import { takeHandOff, clearHandOff } from './DataMatch.js';
import { mountThemeToggle } from './theme.js';
import { AiPanel } from './AiPanel.js';
import { openAiSettings } from './AiSettings.js';

const $ = (selector) => document.querySelector(selector);

export class StudioHome {
  constructor() {
    mountThemeToggle($('#hub-theme-mount'));
    this.mountChat();
  }

  mountChat() {
    const col = $('#studio-chat');
    let pending = null;
    // To the editor, with the conversation: the chat is kept by then, so `chat=` reopens it there.
    const go = (entry) => {
      const chat = panel.chatId ? `&chat=${encodeURIComponent(panel.chatId)}` : '';
      location.href = entry.id
        ? `studio.html?saved=${encodeURIComponent(entry.id)}${chat}`
        : `studio.html?chart=${encodeURIComponent(entry.chart)}${chat}`;
    };
    const panel = this.chat = new AiPanel(col, {
      current: () => ({}),
      // Mid-request, the chart waits for the request to end; from a card, it opens now.
      openMade: (entry) => { if (panel.ctrl) pending = entry; else go(entry); },
      applyEdit: () => null,
      undoEdit: () => false,
      openSettings: async () => { await openAiSettings(); panel.paintStart(); },
    });
    panel.onRunEnd = () => {
      if (pending) { const entry = pending; pending = null; go(entry); }
    };
    // Removing the table brought from elsewhere ends it everywhere, as the matcher's Clear does.
    panel.onDropTable = (name) => { if (name === 'your table') clearHandOff(); };
    col.querySelector('.ai-settings-btn').addEventListener('click', () => panel.app.openSettings());
    col.querySelector('.ai-add-key').addEventListener('click', () => panel.app.openSettings());
    panel.paintStart();

    // A table this reader brought from the matcher or a chart is the one they are working on.
    const held = takeHandOff();
    if (held) {
      const whole = held.source || held;
      panel.setTable({ headers: whole.headers, rows: whole.rows }, 'your table');
    }
    const chatId = new URLSearchParams(location.search).get('chat');
    if (chatId) panel.openChat(chatId);
  }
}
