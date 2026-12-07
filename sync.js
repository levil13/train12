/* TRAIN / 12 — синхронизация записей с приватным репозиторием GitHub.
   Страницы работают и без этого файла: тогда записи остаются только в браузере. */
(function () {
  'use strict';

  const CFG_KEY = 'train12-sync-v1';
  const DEBOUNCE = 6000;   // пауза после последнего ввода перед отправкой
  const PULL_GAP = 30000;  // не чаще одного чтения за это время при возврате на вкладку
  const RETRY = 60000;     // повтор после ошибки, пока есть неотправленное

  const store = {
    get(k) { try { return JSON.parse(localStorage.getItem(k) || 'null'); } catch (e) { return null; } },
    set(k, v) { try { if (v == null) localStorage.removeItem(k); else localStorage.setItem(k, JSON.stringify(v)); } catch (e) {} }
  };

  let cfg = null, page = null, timer = null, busy = false, again = false, rev = 0, lastPull = 0;
  let current = ['off', ''];
  const ui = {};

  const metaKey = () => CFG_KEY + ':' + page.file;
  const meta = () => store.get(metaKey()) || {};
  const setMeta = (sha, dirty) => store.set(metaKey(), { sha: sha || null, dirty: !!dirty });

  function loadCfg() { const c = store.get(CFG_KEY); cfg = c && c.repo && c.token ? c : null; }

  /* Сравнение состояний без учёта порядка ключей. */
  function stable(x) {
    return JSON.stringify(x, (k, v) => v && typeof v === 'object' && !Array.isArray(v)
      ? Object.keys(v).sort().reduce((o, key) => { o[key] = v[key]; return o; }, {}) : v);
  }
  function enc(s) {
    const b = new TextEncoder().encode(s); let o = '';
    for (let i = 0; i < b.length; i += 0x8000) o += String.fromCharCode.apply(null, b.subarray(i, i + 0x8000));
    return btoa(o);
  }
  function dec(s) {
    const bin = atob(s.replace(/\s/g, '')), b = new Uint8Array(bin.length);
    for (let i = 0; i < bin.length; i++) b[i] = bin.charCodeAt(i);
    return new TextDecoder().decode(b);
  }

  async function api(method, path, body, keepalive) {
    try {
      return await fetch((cfg.api || 'https://api.github.com') + '/repos/' + cfg.repo + path, {
        method, cache: 'no-store', keepalive: !!keepalive,
        headers: Object.assign({ Authorization: 'Bearer ' + cfg.token, Accept: 'application/vnd.github+json' },
          body ? { 'Content-Type': 'application/json' } : {}),
        body: body || undefined
      });
    } catch (e) { throw { net: true }; }
  }
  function httpErr(r, write) {
    const s = r.status;
    if (s === 401) return { msg: 'GitHub не принял токен (401). Проверь, что он скопирован целиком и не истёк.' };
    if (s === 403 && r.headers.get('x-ratelimit-remaining') === '0') return { msg: 'Лимит запросов GitHub исчерпан. Повторю позже.' };
    if (s === 403 || (s === 404 && write)) return { msg: 'Нет права записи (' + s + '). Токену нужен доступ «Contents: Read and write» к этому репозиторию.' };
    if (s === 404) return { msg: 'Репозиторий не найден или токен не даёт к нему доступа (404).' };
    return { msg: 'Ошибка GitHub: ' + s + '. Повторю позже.' };
  }

  async function pull() {
    const r = await api('GET', '/contents/' + page.file);
    if (r.status === 404) return { state: null, sha: null };
    if (!r.ok) throw httpErr(r);
    const j = await r.json();
    let state;
    try { state = JSON.parse(dec(j.content)); } catch (e) { throw { msg: 'Файл ' + page.file + ' в репозитории повреждён. Не перезаписываю его.' }; }
    if (!state || typeof state !== 'object' || Array.isArray(state)) throw { msg: 'Неизвестный формат файла ' + page.file + ' в репозитории.' };
    return { state, sha: j.sha };
  }

  async function sync(opts) {
    opts = opts || {};
    if (!cfg || !page) return;
    if (busy) { again = true; return; }
    busy = true; clearTimeout(timer); timer = null; show('work');
    try {
      let needPull = !!opts.pull || !meta().sha, ok = false, pulledAny = false;
      for (let i = 0; i < 5 && !ok; i++) {
        const startRev = rev, local = page.get();
        let sha = meta().sha, out = local;
        if (needPull) {
          const remote = await pull();
          lastPull = Date.now(); sha = remote.sha; pulledAny = true;
          if (remote.state) {
            out = page.merge(local, remote.state);
            if (stable(out) !== stable(local)) {
              if (rev !== startRev) continue;   // пользователь печатал, пока шёл запрос: слить заново
              page.apply(out);
            }
            if (stable(out) === stable(remote.state)) { setMeta(sha, rev !== startRev); ok = true; break; }
          }
        }
        const body = JSON.stringify(Object.assign(
          { message: 'sync ' + page.file, content: enc(JSON.stringify(out, null, 2) + '\n') }, sha ? { sha } : {}));
        const r = await api('PUT', '/contents/' + page.file, body, opts.keepalive && body.length < 60000);
        if (r.status === 409 || r.status === 422) { needPull = true; continue; }   // файл изменился на другом устройстве
        if (!r.ok) throw httpErr(r, true);
        const j = await r.json();
        setMeta(j.content && j.content.sha, rev !== startRev); ok = true;
      }
      if (!ok) throw { msg: 'Не удалось согласовать изменения. Повторю позже.' };
      if (pulledAny && page.pulled) { try { page.pulled(); } catch (e) {} }
      show(meta().dirty ? 'pending' : 'ok');
    } catch (e) {
      if (e && e.net) show('offline');
      else show('err', (e && (e.msg || e.message)) || 'Неизвестная ошибка синхронизации.');
      if (meta().dirty) schedule(RETRY);
    } finally {
      busy = false;
      if (again) { again = false; schedule(1500); }
    }
  }
  function schedule(ms) { clearTimeout(timer); timer = setTimeout(() => sync(), ms); }

  /* Прочитать другой JSON-файл из репозитория данных (только чтение).
     undefined — синхронизация не подключена, null — файла нет. */
  async function read(path) {
    if (!cfg) return undefined;
    const r = await api('GET', '/contents/' + path);
    if (r.status === 404) return null;
    if (!r.ok) throw httpErr(r);
    const j = await r.json();
    try { return JSON.parse(dec(j.content)); } catch (e) { throw { msg: 'Файл ' + path + ' в репозитории повреждён.' }; }
  }

  /* Страница вызывает это после каждого локального сохранения. */
  function touch() {
    rev++;
    if (!cfg || !page) return;
    setMeta(meta().sha, true); show('pending');
    if (busy) again = true; else schedule(DEBOUNCE);
  }

  /* ---------- интерфейс ---------- */

  const TEXT = {
    off: 'Не подключено. Записи хранятся только в этом браузере.',
    work: 'Синхронизация…',
    pending: 'Есть неотправленные изменения, отправлю через несколько секунд.',
    offline: 'Нет сети. Записи сохранены на устройстве, отправлю при подключении.'
  };
  const PILL = { work: 'Синхронизация…', pending: 'Не отправлено', offline: 'Нет сети', err: 'Ошибка синхронизации' };

  function show(kind, text) {
    const time = new Date().toLocaleTimeString('ru-RU', { hour: '2-digit', minute: '2-digit' });
    current = [kind, text || TEXT[kind] || (kind === 'ok' ? 'Синхронизировано в ' + time : 'Ошибка синхронизации.'), kind === 'ok' ? 'Синхр. ' + time : PILL[kind]];
    paint();
  }
  function paint() {
    const [kind, text, short] = current;
    if (ui.status) { ui.status.textContent = text; ui.status.dataset.kind = kind; }
    if (ui.pill) { ui.pill.hidden = kind === 'off'; ui.pill.textContent = short || ''; ui.pill.dataset.kind = kind; ui.pill.title = text; }
  }

  function el(tag, props, kids) {
    const n = Object.assign(document.createElement(tag), props || {});
    if (kids) n.append(...kids);
    return n;
  }

  function mount() {
    const box = document.getElementById('sync-box');
    if (!document.getElementById('sync-style')) {
      document.head.append(el('style', { id: 'sync-style', textContent:
        '.sync-pill{position:fixed;right:12px;bottom:12px;z-index:6;border:1px solid var(--line);background:var(--panel);color:var(--muted);border-radius:99px;padding:5px 11px;font-size:11px;line-height:1.3;box-shadow:var(--shadow);cursor:pointer}' +
        '.sync-pill[data-kind=pending],.sync-pill[data-kind=offline],#sync-status[data-kind=pending],#sync-status[data-kind=offline]{color:#e4ba77}' +
        '.sync-pill[data-kind=err],#sync-status[data-kind=err]{color:#f0a08c}' +
        '#sync-box .fields{grid-template-columns:repeat(auto-fit,minmax(220px,1fr))}' +
        '#sync-box input{background:var(--input);border:1px solid var(--line);border-radius:7px;color:var(--text)}' +
        '@media print{.sync-pill{display:none!important}}' }));
    }
    if (!ui.pill) {
      ui.pill = el('button', { type: 'button', className: 'sync-pill no-print', hidden: true });
      ui.pill.onclick = () => { const b = document.getElementById('sync-box'); if (!b) return; const d = b.closest('details'); if (d) d.open = true; b.scrollIntoView({ behavior: 'smooth', block: 'center' }); };
      document.body.append(ui.pill);
    }
    if (!box) { paint(); return; }
    if (!cfg) { const d = box.closest('details'); if (d) d.open = true; }   // новое устройство: сразу показать форму подключения
    box.replaceChildren();
    box.append(el('h3', { textContent: 'Синхронизация с GitHub' }));
    ui.status = el('span', { id: 'sync-status', className: 'status' });
    ui.status.setAttribute('role', 'status');
    if (!cfg) {
      box.append(el('p', { className: 'muted', textContent:
        'Записи можно хранить в твоём приватном репозитории GitHub: тогда они одинаковы на всех устройствах и переживают очистку браузера. Настройка одна на обе страницы; токен хранится только в этом браузере.' }));
      const repo = el('input', { type: 'text', name: 'repo', placeholder: 'владелец/название', autocomplete: 'off', spellcheck: false });
      repo.setAttribute('autocapitalize', 'off');
      const token = el('input', { type: 'password', name: 'token', placeholder: 'github_pat_…', autocomplete: 'off' });
      const form = el('form', {}, [
        el('div', { className: 'fields' }, [
          el('label', { textContent: 'Репозиторий данных' }, [repo]),
          el('label', { textContent: 'Токен доступа' }, [token])
        ]),
        el('div', { className: 'toolbar' }, [el('button', { type: 'submit', className: 'btn primary', textContent: 'Подключить' }), ui.status])
      ]);
      form.onsubmit = e => { e.preventDefault(); connect(repo.value, token.value); };
      box.append(form);
    } else {
      const now = el('button', { type: 'button', className: 'btn', textContent: 'Синхронизировать сейчас' });
      now.onclick = () => sync({ pull: true });
      const off = el('button', { type: 'button', className: 'btn', textContent: 'Отключить на этом устройстве' });
      off.onclick = () => {
        if (!confirm('Отключить синхронизацию на этом устройстве? Записи в браузере и в репозитории останутся.')) return;
        disconnect();
      };
      box.append(
        el('p', { className: 'muted', textContent: 'Подключено: ' + cfg.repo + ' · файл ' + page.file + '. Записи отправляются через несколько секунд после ввода; без сети остаются на устройстве и уходят позже.' }),
        el('div', { className: 'toolbar' }, [now, off, ui.status]));
    }
    paint();
  }

  async function connect(repo, token) {
    repo = repo.trim().replace(/^https?:\/\/github\.com\//, '').replace(/\.git$/, '').replace(/\/+$/, '');
    token = token.trim();
    if (!/^[\w.-]+\/[\w.-]+$/.test(repo)) return show('err', 'Укажи репозиторий в виде владелец/название.');
    if (!token) return show('err', 'Вставь токен доступа.');
    const prev = store.get(CFG_KEY);
    cfg = Object.assign({ repo, token }, prev && prev.api ? { api: prev.api } : {});
    show('work');
    try {
      const r = await api('GET', '');
      if (!r.ok) throw httpErr(r);
    } catch (e) {
      cfg = null;
      return show(e && e.net ? 'offline' : 'err', e && e.net ? 'Нет сети. Подключи интернет и попробуй ещё раз.' : (e && e.msg) || 'Не удалось подключиться.');
    }
    store.set(CFG_KEY, cfg);
    clearMeta();
    mount();
    sync({ pull: true });
  }
  function clearMeta() {
    try { Object.keys(localStorage).filter(k => k.startsWith(CFG_KEY + ':')).forEach(k => localStorage.removeItem(k)); } catch (e) {}
  }
  function disconnect() {
    clearTimeout(timer); timer = null; cfg = null;
    store.set(CFG_KEY, null); clearMeta();
    current = ['off', TEXT.off]; mount();
  }

  /* opts: file — имя файла в репозитории; get() — снимок состояния; merge(local, remote) — слияние;
     apply(state) — принять слитое состояние и перерисовать страницу; pulled() — необязательный,
     вызывается после успешного чтения из репозитория. */
  function init(opts) {
    page = opts; loadCfg();
    current = cfg ? ['work', TEXT.work, PILL.work] : ['off', TEXT.off];
    mount();
    if (cfg) sync({ pull: true });
  }

  document.addEventListener('visibilitychange', () => {
    if (!cfg || !page) return;
    if (document.hidden) { if (meta().dirty && !busy) sync({ keepalive: true }); }
    else if (meta().dirty || Date.now() - lastPull > PULL_GAP) sync({ pull: true });
  });
  window.addEventListener('online', () => sync({ pull: true }));

  /* Офлайн-копия страниц: без сети план открывается из кэша. */
  if ('serviceWorker' in navigator && /^https?:$/.test(location.protocol)) {
    navigator.serviceWorker.register('sw.js').catch(() => {});
  }

  window.TrainSync = { init, touch, read };
})();
