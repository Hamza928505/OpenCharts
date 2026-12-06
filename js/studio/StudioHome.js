/**
 * The studio's starting place: a chat about your data, examples to start
 * from, and the charts and chats kept on this browser.
 *
 * The chat is the same `AiPanel` as the editor's AI column. It works without
 * a key too: attach a table and its suggestion chips open a chart on it. A
 * chart the chat makes opens in the editor once the request is over, with
 * the conversation carried into the editor's column (`?chat=`).
 */
import { getChart } from './registry.js';
import { takeHandOff, clearHandOff } from './DataMatch.js';
import { listSaved, removeSaved, renameSaved, exportShelf, importShelf, whenSaved } from './shelf.js';
import { listChats } from './chats.js';
import { mountThemeToggle } from './theme.js';
import { ask } from './confirm.js';
import { AiPanel } from './AiPanel.js';
import { openAiSettings } from './AiSettings.js';

const $ = (selector) => document.querySelector(selector);
const element = (tag, className, label) => {
  const node = document.createElement(tag);
  if (className) node.className = className;
  if (label != null) node.textContent = label;
  return node;
};

export class StudioHome {
  constructor() {
    this.savedStatus = $('#workspace-saved-status');
    mountThemeToggle($('#hub-theme-mount'));
    this.renderStarters();
    this.renderSaved();
    this.renderChats();
    this.mountChat();

    $('#workspace-export').addEventListener('click', () => {
      const url = URL.createObjectURL(new Blob([exportShelf()], { type: 'application/json' }));
      const link = element('a');
      link.href = url;
      link.download = `opencharts-my-charts-${new Date().toISOString().slice(0, 10)}.json`;
      document.body.append(link);
      link.click();
      link.remove();
      setTimeout(() => URL.revokeObjectURL(url), 0);
      this.savedStatus.textContent = 'Charts exported as a JSON file.';
    });
    $('#workspace-import').addEventListener('change', async (event) => {
      const file = event.target.files?.[0];
      event.target.value = '';
      if (!file) return;
      try {
        const result = importShelf(await file.text(), { isChart: (id) => Boolean(getChart(id)) });
        this.savedStatus.textContent = result.message;
        this.renderSaved();
      } catch {
        this.savedStatus.textContent = 'Could not read that charts file. Try exporting it again.';
      }
    });
  }

  mountChat() {
    const col = $('#workspace-chat');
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
      this.renderChats();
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

  renderStarters() {
    const host = $('#workspace-starters');
    for (const id of ['bar-vertical', 'line-basic', 'pie', 'scatter-basic']) {
      const chart = getChart(id);
      if (!chart) continue;
      const link = element('a', 'workspace-starter');
      link.href = `studio.html?chart=${encodeURIComponent(id)}`;
      link.append(element('strong', null, chart.title), element('span', null, chart.blurb));
      host.append(link);
    }
  }

  async renderChats() {
    const host = $('#workspace-chats-list');
    const chats = await listChats();
    $('#workspace-chats-count').textContent = String(chats.length);
    host.replaceChildren();
    if (!chats.length) {
      host.append(element('p', 'workspace-empty', 'No chats yet. Ask about a table and the chat is kept here.'));
      return;
    }
    for (const c of chats.slice(0, 8)) {
      const row = element('article', 'workspace-saved-item');
      const link = element('a', 'workspace-saved-link');
      link.href = `studio.html?chat=${encodeURIComponent(c.id)}`;
      link.append(element('strong', null, c.title), element('span', null, [whenSaved(c.updatedAt), ...c.tables].join(' · ')));
      row.append(link);
      host.append(row);
    }
  }

  renderSaved() {
    const host = $('#workspace-saved-list');
    host.replaceChildren();
    const saved = listSaved().filter((entry) => getChart(entry.chart));
    $('#workspace-saved-count').textContent = String(saved.length);
    $('#workspace-export').disabled = saved.length === 0;
    if (!saved.length) {
      host.append(element('p', 'workspace-empty', 'No charts kept yet. Edit a chart and it is kept here as a draft; press Save to keep it for good.'));
      return;
    }
    for (const entry of saved) {
      const chart = getChart(entry.chart);
      const row = element('article', 'workspace-saved-item');
      const link = element('a', 'workspace-saved-link');
      link.href = `studio.html?chart=${encodeURIComponent(entry.chart)}&saved=${encodeURIComponent(entry.id)}`;
      link.append(
        element('strong', null, entry.name || chart.title),
        element('span', null, `${chart.title} · ${whenSaved(entry.updatedAt)}`),
        // What to call it when asking for it to be changed.
        element('span', 'workspace-saved-id', `${entry.draft ? 'Draft · ' : ''}ID ${entry.id}`),
      );
      const actions = element('div', 'workspace-saved-actions');
      const rename = element('button', 'btn btn-sm', 'Rename');
      rename.type = 'button';
      rename.addEventListener('click', () => {
        const input = element('input', 'workspace-rename');
        input.value = entry.name || chart.title;
        input.setAttribute('aria-label', 'Chart name');
        link.replaceWith(input);
        input.focus();
        input.select();
        let done = false;
        const finish = (commit) => {
          if (done) return;
          done = true;
          if (commit) {
            renameSaved(entry.id, input.value);
            this.savedStatus.textContent = 'Chart renamed.';
          }
          this.renderSaved();
        };
        input.addEventListener('keydown', (event) => {
          if (event.key === 'Enter') finish(true);
          if (event.key === 'Escape') finish(false);
        });
        input.addEventListener('blur', () => finish(true));
      });
      const remove = element('button', 'btn btn-sm', 'Remove');
      remove.type = 'button';
      remove.addEventListener('click', async () => {
        const yes = await ask({ title: `Remove “${entry.name || chart.title}”?`, text: 'This saved chart is stored only in this browser.', tone: 'warn', confirm: 'Remove it', cancel: 'Keep it' });
        if (yes) { removeSaved(entry.id); this.savedStatus.textContent = 'Chart removed from this browser.'; this.renderSaved(); }
      });
      actions.append(rename, remove);
      row.append(link, actions);
      host.append(row);
    }
  }
}
