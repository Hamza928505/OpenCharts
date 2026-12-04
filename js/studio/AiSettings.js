/**
 * The AI settings dialog: which provider, which key, which model, and what is
 * sent where. Nothing leaves the browser from here except the one-word request
 * Test makes, and the model list a provider is asked for once a key is in.
 */
import { PROVIDERS, providerById, listModels, suggestModel, testConnection, checkBase } from './ai-providers.js';
import { getSettings, saveSettings, setModel, getKey, setKey, removeKey, isRemembered, setCustomBase, currentConfig } from './ai.js';

const el = (tag, cls, text) => {
  const n = document.createElement(tag);
  if (cls) n.className = cls;
  if (text != null) n.textContent = text;
  return n;
};

function sendsText(p) {
  if (p.id === 'ollama') {
    return 'Everything stays on this computer: the browser talks to Ollama at localhost, and nothing is sent to any other server.';
  }
  const where = p.id === 'custom' ? 'the address you enter, with the key you type for it' : `${p.sendsTo}, with your key`;
  return `Ask AI sends your messages, a short profile of your table (its columns and what they hold), up to 40 of its rows, more only when the model asks, and, when you ask it to change a chart, the names and IDs of your saved charts and that chart's settings, straight from this browser to ${where}. There is no OpenCharts server in between. Test sends a single word.`
    + (p.terms ? ` ${p.terms}` : '');
}

/** Open the dialog. Resolves when it closes, with whether a provider is ready to use. */
export function openAiSettings() {
  return new Promise((resolve) => {
    const scrim = el('div', 'dlg-scrim ai-scrim');
    const box = el('div', 'ai-settings');
    box.setAttribute('role', 'dialog');
    box.setAttribute('aria-modal', 'true');
    box.setAttribute('aria-labelledby', 'ai-settings-title');

    const head = el('div', 'dlg-head');
    const titles = el('div');
    const title = el('h2', 'dlg-title', 'AI provider and key');
    title.id = 'ai-settings-title';
    titles.append(title, el('p', 'dlg-sub', 'Ask AI runs on your own key, from this browser, with the provider you choose. Several have a free tier.'));
    const close = el('button', 'dlg-close', '✕');
    close.type = 'button';
    close.setAttribute('aria-label', 'Close');
    head.append(titles, close);

    const body = el('div', 'ai-settings-body');
    const field = (label, control, id) => {
      const f = el('div', 'field');
      const l = el('label', 'field-label', label);
      l.htmlFor = id;
      control.id = id;
      f.append(l, control);
      return f;
    };

    const provider = el('select', 'select ai-provider');
    for (const p of PROVIDERS) {
      const o = el('option', null, p.unavailable ? `${p.name} — can’t be called from a web page` : `${p.name}${p.free ? ' · free tier' : ''}`);
      o.value = p.id;
      o.disabled = !!p.unavailable;
      provider.append(o);
    }
    const about = el('p', 'ai-about');
    const nvidia = el('p', 'ai-note', providerById('nvidia').unavailable);

    const baseInput = el('input', 'input mono ai-base');
    baseInput.type = 'url';
    baseInput.placeholder = 'https://example.com/v1';
    baseInput.spellcheck = false;
    const baseField = field('Address', baseInput, 'ai-base');

    const keyInput = el('input', 'input mono ai-key');
    keyInput.type = 'password';
    keyInput.autocomplete = 'off';
    keyInput.spellcheck = false;
    keyInput.placeholder = 'Paste your key';
    const show = el('button', 'btn btn-sm ai-show', 'Show');
    show.type = 'button';
    show.setAttribute('aria-pressed', 'false');
    const keyRow = el('div', 'ai-key-row');
    const keyField = field('Key', keyInput, 'ai-key');
    keyField.replaceChild(keyRow, keyInput);
    keyRow.append(keyInput, show);

    const remember = el('input');
    remember.type = 'checkbox';
    remember.className = 'ai-remember';
    const rememberLabel = el('label', 'ai-check');
    rememberLabel.append(remember, document.createTextNode(' Remember on this browser'));
    const rememberNote = el('p', 'ai-note', 'Kept as plain text in this browser’s storage, where anyone using this browser could read it. Leave it off and the key is forgotten when the tab closes.');
    const keyBlock = el('div', 'ai-key-block');
    keyBlock.append(keyField, rememberLabel, rememberNote);

    const modelInput = el('input', 'input mono ai-model');
    modelInput.spellcheck = false;
    modelInput.placeholder = 'Choose or type a model';
    const models = el('datalist');
    models.id = 'ai-models';
    modelInput.setAttribute('list', models.id);
    const modelField = field('Model', modelInput, 'ai-model');
    const modelStatus = el('p', 'ai-note ai-model-status');
    modelStatus.setAttribute('role', 'status');
    modelField.append(models, modelStatus);

    const test = el('button', 'btn btn-sm ai-test', 'Test connection');
    test.type = 'button';
    const testResult = el('span', 'ai-test-result');
    testResult.setAttribute('role', 'status');
    const testRow = el('div', 'ai-test-row');
    testRow.append(test, testResult);

    const sends = el('div', 'ai-sends');
    const sendsHead = el('p', 'dlg-label', 'What gets sent');
    const sendsBody = el('p', 'ai-sends-text');
    sends.append(sendsHead, sendsBody);

    body.append(field('Provider', provider, 'ai-provider'), about, nvidia, baseField, keyBlock, modelField, testRow, sends);

    const foot = el('div', 'dlg-foot');
    const status = el('span', 'dlg-status');
    status.setAttribute('role', 'status');
    const removeBtn = el('button', 'btn btn-sm ai-remove', 'Remove key');
    removeBtn.type = 'button';
    const done = el('button', 'btn btn-sm btn-primary ai-done', 'Done');
    done.type = 'button';
    foot.append(status, removeBtn, done);

    box.append(head, body, foot);
    scrim.append(box);
    document.body.append(scrim);

    const current = () => providerById(provider.value);
    let loadToken = 0;
    let keyTimer = null;

    async function loadModels() {
      const p = current();
      const token = ++loadToken;
      models.replaceChildren();
      const cfg = currentConfig();
      if (!p.models && !p.keyless && !cfg.key) { modelStatus.textContent = 'Add a key and the models load here.'; return; }
      if (p.id === 'custom' && !checkBase(cfg.base).ok) { modelStatus.textContent = 'Enter the address, then the models load here.'; return; }
      modelStatus.textContent = 'Loading models…';
      try {
        const list = await listModels(cfg);
        if (token !== loadToken) return;
        for (const m of list) {
          const o = el('option');
          o.value = m.id;
          if (m.free) o.label = `${m.id} · free`;
          models.append(o);
        }
        const free = list.filter((m) => m.free).length;
        modelStatus.textContent = list.length
          ? `${list.length} model${list.length === 1 ? '' : 's'}${free ? `, ${free} free` : ''}.`
          : 'No models came back. Type a model name instead.';
        if (!modelInput.value && list.length) {
          modelInput.value = suggestModel(p.id, list);
          setModel(p.id, modelInput.value);
        }
      } catch (e) {
        if (token !== loadToken) return;
        modelStatus.textContent = `${e.message} You can still type a model name.`;
      }
    }

    function paint() {
      const p = current();
      const s = getSettings();
      about.replaceChildren();
      if (p.free) about.append(el('span', 'ai-free', 'Free'), document.createTextNode(` ${p.free} `));
      if (p.setup) about.append(document.createTextNode(`${p.setup} `));
      if (p.keyUrl) {
        const a = el('a', null, 'Get a key ↗');
        a.href = p.keyUrl;
        a.target = '_blank';
        a.rel = 'noopener noreferrer';
        about.append(a);
      }
      about.hidden = !about.childNodes.length;
      baseField.hidden = p.id !== 'custom';
      baseInput.value = s.base;
      keyBlock.hidden = !!p.keyless;
      removeBtn.hidden = !!p.keyless;
      keyInput.value = getKey(p.id);
      remember.checked = isRemembered(p.id);
      modelInput.value = s.models[p.id] || '';
      testResult.textContent = '';
      status.textContent = '';
      sendsBody.textContent = sendsText(p);
      loadModels();
    }

    function keepKey() {
      clearTimeout(keyTimer);
      keyTimer = null;
      setKey(current().id, keyInput.value, remember.checked);
    }

    provider.addEventListener('change', () => {
      keepKey();
      saveSettings({ provider: provider.value });
      paint();
    });
    keyInput.addEventListener('input', () => {
      clearTimeout(keyTimer);
      keyTimer = setTimeout(() => { keepKey(); loadModels(); }, 500);
    });
    remember.addEventListener('change', () => {
      keepKey();
      status.textContent = remember.checked ? 'The key will be kept on this browser.' : 'The key is held only until this tab closes.';
    });
    show.addEventListener('click', () => {
      const showing = keyInput.type === 'text';
      keyInput.type = showing ? 'password' : 'text';
      show.textContent = showing ? 'Show' : 'Hide';
      show.setAttribute('aria-pressed', String(!showing));
    });
    baseInput.addEventListener('change', () => {
      const r = checkBase(baseInput.value);
      if (!r.ok) { status.textContent = r.message; status.classList.add('bad'); return; }
      status.classList.remove('bad');
      const changed = getSettings().base !== r.base;
      setCustomBase(r.base);
      baseInput.value = r.base;
      // The key typed for the old address is not this one's.
      if (changed && keyInput.value) { keyInput.value = ''; status.textContent = 'New address, so the key typed for the old one was forgotten.'; }
      loadModels();
    });
    modelInput.addEventListener('change', () => setModel(current().id, modelInput.value));
    test.addEventListener('click', async () => {
      keepKey();
      setModel(current().id, modelInput.value);
      test.disabled = true;
      testResult.className = 'ai-test-result';
      testResult.textContent = 'Testing…';
      try {
        const r = await testConnection(currentConfig());
        testResult.classList.add('ok');
        testResult.textContent = `Works · ${(r.ms / 1000).toFixed(1)} s · ${r.model}`;
      } catch (e) {
        testResult.classList.add('bad');
        testResult.textContent = e.message;
      } finally {
        test.disabled = false;
      }
    });
    removeBtn.addEventListener('click', () => {
      removeKey(current().id);
      keyInput.value = '';
      remember.checked = false;
      models.replaceChildren();
      status.classList.remove('bad');
      status.textContent = `${current().name} key removed from this browser.`;
      loadModels();
    });

    const previous = document.activeElement;
    const finish = () => {
      keepKey();
      setModel(current().id, modelInput.value);
      document.removeEventListener('keydown', onKey, true);
      scrim.remove();
      if (previous && typeof previous.focus === 'function') previous.focus();
      const cfg = currentConfig();
      const p = providerById(cfg.provider);
      resolve(!!p && !p.unavailable && (p.keyless || !!cfg.key));
    };
    function onKey(e) {
      if (e.key === 'Escape') { e.stopPropagation(); finish(); return; }
      if (e.key !== 'Tab') return;
      // Keep Tab inside the dialog.
      const focusables = [...box.querySelectorAll('select, input, button, a[href]')].filter((n) => !n.disabled && n.offsetParent !== null);
      if (!focusables.length) return;
      const first = focusables[0];
      const last = focusables[focusables.length - 1];
      if (e.shiftKey && document.activeElement === first) { e.preventDefault(); last.focus(); }
      else if (!e.shiftKey && document.activeElement === last) { e.preventDefault(); first.focus(); }
    }
    close.addEventListener('click', finish);
    done.addEventListener('click', finish);
    scrim.addEventListener('mousedown', (e) => { if (e.target === scrim) finish(); });
    document.addEventListener('keydown', onKey, true);

    const start = providerById(getSettings().provider);
    provider.value = start && !start.unavailable ? start.id : PROVIDERS[0].id;
    saveSettings({ provider: provider.value });
    paint();
    provider.focus();
  });
}
