(() => {
  'use strict';

  const CONFIG = {
    durationMs: 40 * 60 * 1000,
    questionCount: 30,
    storageKey: 'sixsayven_v1',
    botUrl: 'https://t.me/SixSayvenBot', // замените на адрес вашего бота
  };

  const DATA = window.SIXSAYVEN_DATA;
  const ITEMS = DATA.items.slice(0, CONFIG.questionCount);
  const tg = window.Telegram && window.Telegram.WebApp;

  const $ = (id) => document.getElementById(id);

  // ---------- Telegram setup (always light) ----------
  if (tg) {
    tg.ready();
    tg.expand();
    const paintLight = () => {
      try { tg.setHeaderColor('#ffffff'); tg.setBackgroundColor('#ffffff'); tg.setBottomBarColor && tg.setBottomBarColor('#ffffff'); } catch (_) {}
    };
    paintLight();
    tg.onEvent && tg.onEvent('themeChanged', paintLight);
    try { tg.disableVerticalSwipes && tg.disableVerticalSwipes(); } catch (_) {}
  }
  const haptic = (kind) => {
    try {
      if (!tg || !tg.HapticFeedback) return;
      if (kind === 'select') tg.HapticFeedback.selectionChanged();
      else tg.HapticFeedback.notificationOccurred(kind);
    } catch (_) {}
  };

  // ---------- Storage: localStorage + Telegram CloudStorage ----------
  const cloud = tg && tg.CloudStorage && tg.isVersionAtLeast && tg.isVersionAtLeast('6.9') ? tg.CloudStorage : null;

  // Validate and normalise a stored attempt; null if unusable.
  function normalise(s) {
    if (!s || typeof s.startedAt !== 'number' || !isFinite(s.startedAt)) return null;
    const answers = Array.from({ length: ITEMS.length }, (_, i) => {
      const a = Array.isArray(s.answers) ? s.answers[i] : null;
      return Number.isInteger(a) && a >= 0 && a < 4 ? a : null;
    });
    const current = Number.isInteger(s.current) ? Math.max(0, Math.min(ITEMS.length - 1, s.current)) : 0;
    const finishedAt = typeof s.finishedAt === 'number' ? s.finishedAt : null;
    return { startedAt: s.startedAt, answers, current, finishedAt, result: null };
  }

  const answeredCount = (s) => s.answers.filter((a) => a !== null).length;

  // Earliest attempt wins (a reinstall cannot reset it). For the same attempt,
  // prefer the finished copy, then the one with more answers.
  function pick(a, b) {
    if (!a) return b; if (!b) return a;
    if (a.startedAt !== b.startedAt) return a.startedAt < b.startedAt ? a : b;
    if (!!a.finishedAt !== !!b.finishedAt) return a.finishedAt ? a : b;
    return answeredCount(a) >= answeredCount(b) ? a : b;
  }

  function cloudGet() {
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => reject(new Error('timeout')), 4000);
      try {
        cloud.getItem(CONFIG.storageKey, (err, value) => {
          clearTimeout(timer);
          if (err) return reject(err);
          let v = null; try { v = value ? JSON.parse(value) : null; } catch (_) {}
          resolve(v);
        });
      } catch (e) { clearTimeout(timer); reject(e); }
    });
  }

  async function loadState() {
    let local = null;
    try { local = normalise(JSON.parse(localStorage.getItem(CONFIG.storageKey))); } catch (_) {}
    if (!cloud) return local;
    let remote, lastErr;
    for (let i = 0; i < 3; i++) {
      try { remote = normalise(await cloudGet()); lastErr = null; break; } catch (e) { lastErr = e; }
    }
    // Cloud unreachable and nothing local: do not offer a fresh attempt blindly.
    if (lastErr && !local) throw lastErr;
    return pick(local, remote);
  }

  function cloudSet(json) {
    return new Promise((resolve, reject) => {
      try { cloud.setItem(CONFIG.storageKey, json, (err, ok) => (err || !ok ? reject(err) : resolve())); }
      catch (e) { reject(e); }
    });
  }

  function saveState() {
    const json = JSON.stringify({ ...state, result: null });
    try { localStorage.setItem(CONFIG.storageKey, json); } catch (_) {}
    if (!cloud) return Promise.resolve();
    return cloudSet(json).catch(() => cloudSet(json)).catch(() => {});
  }

  // ---------- Scoring ----------
  // MaRs-IB 3PL (Zorowitz et al., 2023): P = g + (1 - g) * logistic(a*theta - b),
  // theta ~ N(0,1) in the calibration sample. EAP estimate of theta with that
  // prior, converted to the IQ scale (mean 100, SD 15).
  function scoreIRT(answers) {
    const g = DATA.scoring.gamma;
    let num = 0, den = 0;
    for (let t = -4; t <= 4.0001; t += 0.01) {
      let logL = -0.5 * t * t;
      ITEMS.forEach((it, i) => {
        const p = g + (1 - g) / (1 + Math.exp(-(it.a * t - it.b)));
        logL += answers[i] === it.correct ? Math.log(p) : Math.log(1 - p);
      });
      const w = Math.exp(logL);
      num += t * w; den += w;
    }
    const theta = num / den;
    return Math.round(100 + 15 * theta);
  }

  function computeResult() {
    const correct = ITEMS.reduce((n, it, i) => n + (state.answers[i] === it.correct ? 1 : 0), 0);
    const iq = scoreIRT(state.answers);
    const end = Math.min(state.finishedAt, state.startedAt + CONFIG.durationMs);
    return { iq, correct, timeMs: end - state.startedAt };
  }

  // ---------- State ----------
  let state = null; // { startedAt, answers: [], current, finishedAt, result }
  let tick = null;

  function show(name) {
    ['loading', 'error', 'intro', 'test', 'result'].forEach((s) => { $('screen-' + s).hidden = s !== name; });
    window.scrollTo(0, 0);
  }

  const fmt = (ms) => {
    const s = Math.max(0, Math.ceil(ms / 1000));
    return Math.floor(s / 60) + ':' + String(s % 60).padStart(2, '0');
  };

  // ---------- Intro ----------
  function renderIntro() {
    $('intro-source').textContent = DATA.source.short;
    show('intro');
  }

  // Preload every image once, so navigation never waits on the network.
  const preloaded = [];
  function preloadAll() {
    if (preloaded.length) return;
    ITEMS.forEach((it) => [it.stem, ...it.options].forEach((s) => { const im = new Image(); im.src = s; preloaded.push(im); }));
  }

  $('btn-start').addEventListener('click', async () => {
    const btn = $('btn-start');
    btn.disabled = true;
    state = { startedAt: Date.now(), answers: Array(ITEMS.length).fill(null), current: 0, finishedAt: null, result: null };
    const json = JSON.stringify(state);
    try { localStorage.setItem(CONFIG.storageKey, json); } catch (_) {}
    if (cloud) {
      // The attempt must be recorded in Telegram before the test starts.
      try { await cloudSet(json).catch(() => cloudSet(json)); }
      catch (_) { btn.disabled = false; state = null; try { localStorage.removeItem(CONFIG.storageKey); } catch (_) {} return showError(); }
    }
    haptic('success');
    startTest();
  });

  // ---------- Test ----------
  function startTest() {
    $('q-total').textContent = ITEMS.length;
    if (tg && tg.enableClosingConfirmation) tg.enableClosingConfirmation();
    preloadAll();
    show('test');
    renderQuestion();
    updateTimer();
    tick = setInterval(updateTimer, 1000);
  }

  const timeUp = () => Date.now() >= state.startedAt + CONFIG.durationMs;

  function updateTimer() {
    if (!state || state.finishedAt) return;
    const left = state.startedAt + CONFIG.durationMs - Date.now();
    $('timer').textContent = fmt(left);
    const low = left <= 5 * 60 * 1000;
    $('timer').classList.toggle('low', low);
    document.querySelector('.timebar').classList.toggle('low', low);
    $('timebar-fill').style.width = Math.max(0, (left / CONFIG.durationMs) * 100) + '%';
    if (left <= 0) finish();
  }

  function img(src, alt) {
    const el = new Image();
    el.src = src; el.alt = alt; el.decoding = 'async'; el.draggable = false;
    return el;
  }

  function renderQuestion() {
    const i = state.current;
    const it = ITEMS[i];
    $('q-index').textContent = i + 1;
    $('q-live').textContent = 'Задача ' + (i + 1) + ' из ' + ITEMS.length;
    const stem = $('stem-img');
    stem.style.visibility = 'hidden';
    stem.onload = () => { if (ITEMS[state.current] === it) stem.style.visibility = 'visible'; };
    stem.onerror = () => { setTimeout(() => { if (ITEMS[state.current] === it) stem.src = it.stem + '?retry=' + Date.now(); }, 1000); };
    stem.src = it.stem;
    if (stem.complete && stem.naturalWidth) stem.style.visibility = 'visible';

    const box = $('options');
    box.replaceChildren();
    it.options.forEach((src, k) => {
      const b = document.createElement('button');
      b.className = 'opt';
      b.setAttribute('role', 'radio');
      b.setAttribute('aria-checked', String(state.answers[i] === k));
      b.setAttribute('aria-label', 'Вариант ' + (k + 1));
      const n = document.createElement('span'); n.className = 'num'; n.textContent = k + 1;
      b.append(n, img(src, ''));
      b.addEventListener('click', () => choose(k));
      box.append(b);
    });

    $('btn-prev').disabled = i === 0;
    $('btn-next').textContent = i === ITEMS.length - 1 ? 'К завершению' : 'Далее';
  }

  function choose(k) {
    if (timeUp()) return finish();
    state.answers[state.current] = k;
    saveState();
    haptic('select');
    [...$('options').children].forEach((b, idx) => b.setAttribute('aria-checked', String(idx === k)));
  }

  function go(i) {
    if (timeUp()) return finish();
    state.current = Math.max(0, Math.min(ITEMS.length - 1, i));
    saveState();
    renderQuestion();
  }

  $('btn-prev').addEventListener('click', () => go(state.current - 1));
  $('btn-next').addEventListener('click', () => {
    if (state.current === ITEMS.length - 1) openConfirm(); else go(state.current + 1);
  });

  // Grid sheet
  $('btn-grid').addEventListener('click', () => {
    const grid = $('grid');
    grid.replaceChildren();
    ITEMS.forEach((_, i) => {
      const c = document.createElement('button');
      c.className = 'cell' + (state.answers[i] !== null ? ' done' : '') + (i === state.current ? ' current' : '');
      c.textContent = i + 1;
      c.addEventListener('click', () => { $('sheet').hidden = true; go(i); });
      grid.append(c);
    });
    const done = state.answers.filter((a) => a !== null).length;
    $('answered-count').textContent = 'отвечено ' + done + ' из ' + ITEMS.length;
    $('sheet').hidden = false;
    $('btn-sheet-close').focus();
  });
  document.addEventListener('keydown', (e) => {
    if (e.key === 'Escape') { $('sheet').hidden = true; $('confirm').hidden = true; }
  });
  $('btn-sheet-close').addEventListener('click', () => { $('sheet').hidden = true; });
  $('sheet').addEventListener('click', (e) => { if (e.target.id === 'sheet') $('sheet').hidden = true; });

  // Confirm finish
  function openConfirm() {
    if (timeUp()) return finish();
    const left = ITEMS.length - state.answers.filter((a) => a !== null).length;
    $('confirm-text').textContent = left > 0
      ? 'Без ответа: ' + left + '. Пропущенные задачи считаются неверными. Вернуться к тесту после завершения нельзя.'
      : 'Вы ответили на все задачи. Вернуться к тесту после завершения нельзя.';
    $('confirm').hidden = false;
    $('btn-confirm-no').focus();
  }
  $('btn-finish').addEventListener('click', openConfirm);
  $('btn-confirm-no').addEventListener('click', () => { $('confirm').hidden = true; });
  $('btn-confirm-yes').addEventListener('click', () => { $('confirm').hidden = true; finish(); });

  function finish() {
    if (state.finishedAt) return;
    clearInterval(tick);
    state.finishedAt = Date.now();
    saveState();
    if (tg && tg.disableClosingConfirmation) tg.disableClosingConfirmation();
    haptic('success');
    renderResult();
  }

  // ---------- Result ----------
  function renderResult() {
    state.result = computeResult(); // always recomputed from the answers
    const r = state.result;
    $('res-iq').textContent = r.iq;
    $('res-correct').textContent = r.correct;
    $('res-time').textContent = fmt(r.timeMs);
    $('res-method').innerHTML = DATA.source.method;
    $('res-method').querySelectorAll('a').forEach((a) => a.addEventListener('click', (e) => {
      if (tg && tg.openLink) { e.preventDefault(); tg.openLink(a.href); }
    }));
    show('result');
  }

  function showError() { show('error'); }
  $('btn-retry').addEventListener('click', () => boot());

  document.addEventListener('visibilitychange', () => {
    if (!document.hidden && state && !state.finishedAt && !$('screen-test').hidden) updateTimer();
  });

  $('btn-share').addEventListener('click', () => {
    const r = state.result;
    const text = 'Мой IQ по тесту SixSayven: ' + r.iq + ' (' + r.correct + ' из ' + ITEMS.length + ' верно). Пройди и сравни:';
    const url = 'https://t.me/share/url?url=' + encodeURIComponent(CONFIG.botUrl) + '&text=' + encodeURIComponent(text);
    if (tg && tg.openTelegramLink) tg.openTelegramLink(url); else window.open(url, '_blank');
  });

  // ---------- Boot ----------
  function boot() {
    show('loading');
    loadState().then((saved) => {
      state = saved;
      if (!state) return renderIntro();
      if (state.finishedAt) { saveState(); return renderResult(); } // sync to both stores
      if (timeUp()) {
        state.finishedAt = state.startedAt + CONFIG.durationMs;
        saveState();
        return renderResult();
      }
      saveState();
      startTest();
    }).catch(showError);
  }
  boot();
})();
