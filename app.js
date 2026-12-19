// Mini Claude — lokale chat met WebLLM (WebGPU). Alles draait in de browser, zonder server.

const WEBLLM_URLS = [
  'https://cdn.jsdelivr.net/npm/@mlc-ai/web-llm@0.2.84/+esm',
  'https://esm.run/@mlc-ai/web-llm',
];

const DEFAULT_SYSTEM =
  'Je bent Mini Claude, een behulpzame assistent die volledig offline op het apparaat van de gebruiker draait. ' +
  'Je draait op een klein open-source taalmodel en bent dus geen echt Claude-model van Anthropic; zeg dat eerlijk als iemand ernaar vraagt. ' +
  'Antwoord standaard in het Nederlands, tenzij de gebruiker een andere taal gebruikt. ' +
  'Wees beknopt, duidelijk en eerlijk. Zeg het als je iets niet zeker weet in plaats van iets te verzinnen.';

const VISION_CTX = 6144; // beeldmodellen hebben extra ruimte nodig voor de afbeelding
const BIG_CTX = 8192;    // optioneel: grotere context voor lange teksten

const STUDY_PROMPT =
  'Je helpt een leerling of student met leerstof en opdrachten. ' +
  'Leg eerst kort de theorie of het idee uit in eenvoudig Nederlands, werk daarna de opdracht stap voor stap uit met tussenstappen, ' +
  'en controleer rekenwerk nog een keer. Geef niet alleen het eindantwoord, maar laat zien hoe je erop komt. ' +
  'Sluit af met een korte controlevraag om te testen of het begrepen is. ' +
  'Als de opdracht onduidelijk is of de tekst leesfouten lijkt te hebben (bijvoorbeeld uit een foto), zeg dat dan en vraag om verduidelijking in plaats van te gokken. ' +
  'Verzin geen formules, bronnen of feiten; zeg het eerlijk als je iets niet zeker weet.';

/* ---------- helpers ---------- */
const $ = (s) => document.querySelector(s);
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const esc = (s) => String(s).replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');
const uid = () => (crypto.randomUUID ? crypto.randomUUID() : Date.now().toString(36) + Math.random().toString(36).slice(2));

// Kleine instellingen in localStorage (nooit iets groots: alleen tekst)
const store = {
  get(k, d) {
    try {
      const v = localStorage.getItem('miniai.' + k);
      return v === null ? d : JSON.parse(v);
    } catch { return d; }
  },
  set(k, v) {
    try {
      if (v === null) localStorage.removeItem('miniai.' + k);
      else localStorage.setItem('miniai.' + k, JSON.stringify(v));
    } catch { /* opslag niet beschikbaar: negeren */ }
  },
};

// Versie: 0 = bèta. Nieuwe functie -> middelste +1, laatste terug naar 0. Kleine fix -> laatste +1.
const APP_VERSION = '0.7.3';

document.addEventListener('DOMContentLoaded',()=>{const t=document.querySelector('#verTag');if(t)t.textContent='v'+APP_VERSION;});
const withTimeout = (p, ms) =>
  Promise.race([Promise.resolve(p), new Promise((r) => setTimeout(() => r(undefined), ms))]);

// Eigen lijstje van gedownloade modellen: bij het opstarten hoeft de browsercache dan niet bevraagd te worden.
const dl = {
  list() { const v = store.get('downloaded', null); return Array.isArray(v) ? v : null; },
  has(id) { return (this.list() || []).includes(id); },
  add(id) { const l = this.list() || []; if (!l.includes(id)) { l.push(id); store.set('downloaded', l); } },
  remove(id) { const l = this.list(); if (l) store.set('downloaded', l.filter((x) => x !== id)); },
  set(l) { store.set('downloaded', l); },
};

// Gesprekken (met kleine voorbeeldafbeeldingen) in IndexedDB
const idb = {
  p: null,
  open() {
    if (!this.p) {
      this.p = new Promise((res, rej) => {
        try {
          const r = indexedDB.open('miniclaude', 2);
          r.onupgradeneeded = () => {
            const d = r.result;
            if (!d.objectStoreNames.contains('chats')) d.createObjectStore('chats', { keyPath: 'id' });
            if (!d.objectStoreNames.contains('kb')) d.createObjectStore('kb', { keyPath: 'id' });
          };
          r.onsuccess = () => res(r.result);
          r.onerror = () => rej(r.error);
          r.onblocked = () => rej(new Error('IndexedDB geblokkeerd'));
        } catch (e) { rej(e); }
      });
    }
    return this.p;
  },
  async tx(mode, fn, store = 'chats') {
    const d = await this.open();
    return new Promise((res, rej) => {
      const t = d.transaction(store, mode);
      const req = fn(t.objectStore(store));
      t.oncomplete = () => res(req ? req.result : undefined);
      t.onerror = () => rej(t.error);
      t.onabort = () => rej(t.error);
    });
  },
  all() { return this.tx('readonly', (s) => s.getAll()); },
  put(c) { return this.tx('readwrite', (s) => s.put(c)); },
  del(id) { return this.tx('readwrite', (s) => s.delete(id)); },
  clear() { return this.tx('readwrite', (s) => s.clear()); },
  kbAll() { return this.tx('readonly', (s) => s.getAll(), 'kb'); },
  kbPut(d) { return this.tx('readwrite', (s) => s.put(d), 'kb'); },
  kbDel(id) { return this.tx('readwrite', (s) => s.delete(id), 'kb'); },
  kbClear() { return this.tx('readwrite', (s) => s.clear(), 'kb'); },
};

const newChatObj = () => ({ id: uid(), title: '', updated: Date.now(), messages: [] });

const state = {
  webllm: null,
  engine: null,
  modelId: null,
  models: [],
  f16: false,
  loading: false,
  generating: false,
  dbOK: true,
  chats: [],
  chat: newChatObj(),
  pending: null, // { full?, thumb?, doc?: {name, text, ocr?} } bijlage voor het volgende bericht
  busy: false,
  ctx: 4096,
  settings: Object.assign(
    { system: DEFAULT_SYSTEM, temperature: 0.7, maxTokens: 768, memory: '', study: false, bigCtx: false, ocrLang: 'nld+eng', web: true, searchLang: 'nl' },
    store.get('settings', {})
  ),
};

const shortName = (id) => id.replace(/-MLC(-1k)?$/, '').replace(/-q4f(16|32)_1$/, '');
const modelRec = (id) => state.models.find((m) => m.model_id === id);
const isVision = (id) => /vision/i.test(id || '');
const gb = (mb) => (mb / 1024).toFixed(1).replace('.', ',');
const saveSettings = () => store.set('settings', state.settings);

let flashT = 0;
function flash(text) {
  $('#status').textContent = text;
  clearTimeout(flashT);
  flashT = setTimeout(renderStatus, 2800);
}

/* ---------- mini-markdown (veilig: eerst escapen, dan opmaak) ---------- */
function inline(s) {
  return s
    .replace(/`([^`]+)`/g, '<code>$1</code>')
    .replace(/\*\*([^*]+)\*\*/g, '<strong>$1</strong>');
}
function mdText(t) {
  const lines = esc(t).split('\n');
  let out = '';
  let list = null;
  const close = () => { if (list) { out += `</${list}>`; list = null; } };
  for (const raw of lines) {
    let m;
    if ((m = raw.match(/^\s*[-*•]\s+(.*)/))) {
      if (list !== 'ul') { close(); out += '<ul>'; list = 'ul'; }
      out += `<li>${inline(m[1])}</li>`;
    } else if ((m = raw.match(/^\s*\d+[.)]\s+(.*)/))) {
      if (list !== 'ol') { close(); out += '<ol>'; list = 'ol'; }
      out += `<li>${inline(m[1])}</li>`;
    } else if (raw.trim() === '') {
      close();
    } else if ((m = raw.match(/^#{1,4}\s+(.*)/))) {
      close();
      out += `<p class="h">${inline(m[1])}</p>`;
    } else {
      close();
      out += `<p>${inline(raw)}</p>`;
    }
  }
  close();
  return out;
}
function md(text) {
  const parts = text.split('```');
  let html = '';
  parts.forEach((p, i) => {
    if (i % 2 === 1) {
      const nl = p.indexOf('\n');
      const body = nl >= 0 ? p.slice(nl + 1) : p;
      html += `<pre><code>${esc(body.replace(/\n$/, ''))}</code></pre>`;
    } else {
      html += mdText(p);
    }
  });
  return html;
}
function formatMessage(text) {
  // Sommige modellen beginnen met <think>…</think>: toon dat opklapbaar.
  const m = text.match(/^\s*<think>([\s\S]*?)(<\/think>|$)/);
  if (m) {
    const done = m[2] !== '';
    const rest = text.slice(m[0].length);
    return (
      `<details class="think"${done ? '' : ' open'}><summary>${done ? 'Redenering' : 'Denkt na…'}</summary>${md(m[1])}</details>` +
      md(rest)
    );
  }
  return md(text);
}

/* ---------- UI: berichten ---------- */
const scroller = () => $('#scroller');
function nearBottom() {
  const s = scroller();
  return s.scrollHeight - s.scrollTop - s.clientHeight < 140;
}
function toBottom() { const s = scroller(); s.scrollTop = s.scrollHeight; }

function addBubble(role, text, img, doc, sources) {
  const el = document.createElement('div');
  el.className = 'msg ' + role;
  if (img) {
    const pic = document.createElement('img');
    pic.className = 'pic';
    pic.alt = 'Meegestuurde afbeelding';
    pic.src = img;
    el.appendChild(pic);
  }
  if (doc) {
    const chip = document.createElement('div');
    chip.className = 'chip';
    chip.textContent = (doc.ocr ? 'Tekst uit foto' : 'Bestand: ' + doc.name) + ' · ' + doc.text.length + ' tekens';
    el.appendChild(chip);
  }
  const body = document.createElement('div');
  body.className = 'body';
  const meta = document.createElement('div');
  meta.className = 'meta';
  el.append(body, meta);
  $('#messages').appendChild(el);
  if (role === 'user') body.textContent = text;
  else body.innerHTML = formatMessage(text);
  if (sources?.length) renderSources(el, sources);
  $('#empty').hidden = true;
  return { el, body, meta };
}
function renderAll() {
  $('#messages').innerHTML = '';
  for (const m of state.chat.messages) addBubble(m.role, m.content, m.img, m.doc, m.sources);
  $('#empty').hidden = state.chat.messages.length > 0;
  toBottom();
}

/* ---------- opslag van gesprekken ---------- */
async function saveChat() {
  const c = state.chat;
  if (!c.messages.length) return;
  c.updated = Date.now();
  if (!c.title) {
    const first = c.messages.find((m) => m.role === 'user');
    c.title = (first?.content || 'Gesprek').replace(/\s+/g, ' ').trim().slice(0, 48);
  }
  if (!state.chats.includes(c)) state.chats.unshift(c);
  try {
    await idb.put(c);
    state.dbOK = true;
  } catch (e) {
    state.dbOK = false;
    console.warn('Opslaan mislukt', e);
  }
}

async function initChats() {
  try {
    state.chats = (await idb.all()) || [];
  } catch (e) {
    console.warn('IndexedDB niet beschikbaar', e);
    state.chats = [];
    state.dbOK = false;
  }
  // Oud, enkel gesprek uit de eerste versie overnemen
  const legacy = store.get('messages', null);
  if (Array.isArray(legacy) && legacy.length) {
    const c = { id: uid(), title: '', updated: Date.now(), messages: legacy };
    const first = legacy.find((m) => m.role === 'user');
    c.title = (first?.content || 'Gesprek').slice(0, 48);
    state.chats.push(c);
    try { await idb.put(c); } catch { /* negeren */ }
  }
  store.set('messages', null);
  state.chats.sort((a, b) => b.updated - a.updated);
  state.chat = state.chats[0] || newChatObj();
}

function resetEngineChat() {
  try { state.engine?.resetChat?.(); } catch { /* negeren */ }
}

function newChat() {
  if (state.generating) return;
  if (!state.chat.messages.length) { $('#input').focus(); return; }
  state.chat = newChatObj();
  resetEngineChat();
  clearPending();
  renderAll();
}

function openChat(id) {
  if (state.generating) return;
  const c = state.chats.find((x) => x.id === id);
  if (!c) return;
  state.chat = c;
  resetEngineChat();
  clearPending();
  renderAll();
}

async function deleteChat(id) {
  state.chats = state.chats.filter((c) => c.id !== id);
  try { await idb.del(id); } catch { /* negeren */ }
  if (state.chat.id === id) {
    state.chat = state.chats[0] || newChatObj();
    resetEngineChat();
    renderAll();
  }
}

function renderChatList() {
  const box = $('#chatList');
  box.innerHTML = '';
  const list = state.chats.filter((c) => c.messages.length).sort((a, b) => b.updated - a.updated);
  if (!list.length) {
    box.textContent = 'Nog geen opgeslagen gesprekken.';
    return;
  }
  for (const c of list) {
    const row = document.createElement('div');
    row.className = 'cached' + (c.id === state.chat.id ? ' cur' : '');
    const open = document.createElement('button');
    open.type = 'button';
    open.className = 'open';
    const t = document.createElement('b');
    t.textContent = c.title || 'Gesprek';
    const d = document.createElement('small');
    d.textContent = new Date(c.updated).toLocaleString('nl-NL', { day: 'numeric', month: 'short', hour: '2-digit', minute: '2-digit' });
    open.append(t, d);
    open.addEventListener('click', () => { openChat(c.id); closeDialog('#chatsDlg'); });
    const del = document.createElement('button');
    del.type = 'button';
    del.className = 'del';
    del.textContent = 'Wissen';
    del.addEventListener('click', async () => { await deleteChat(c.id); renderChatList(); });
    row.append(open, del);
    box.appendChild(row);
  }
}

/* ---------- kennisbank: opgezochte informatie, ook offline bruikbaar ---------- */
// Opslag in het kort: per artikel alleen de inleiding (max ~1100 tekens) plus een vaste lijst van de
// 60 belangrijkste zoekwoorden. Dubbele artikelen worden samengevoegd (zelfde id). Bij te veel artikelen
// of tekst gaat het minst recent gebruikte artikel eruit. De zoekindex staat in het geheugen en wordt
// bij het opstarten uit die zoekwoorden opgebouwd, dus er is geen zware verwerking nodig.
const KB_SNIPPET = 450;
const STOP = new Set((
  'de het een en van in op te dat die dit deze is zijn was waren wordt worden voor met als aan bij om ook maar of niet wel dan nog naar uit door over ' +
  'wat wie hoe waarom waar wanneer welke welk kan kun kunt je jij jou mij me mijn ik we ons uw hij zij ze er hier daar leg uitleg vertel geef maak help even graag alsjeblieft ' +
  'the an of to and is are was were for with on at by from that this these those what who how why when where which can could you your my it its be been do does did explain tell please'
).split(' '));
const fmtDate = (t) => new Date(t).toLocaleDateString('nl-NL', { day: 'numeric', month: 'short', year: 'numeric' });
const plain = (w) => w.normalize('NFD').replace(/[\u0300-\u036f]/g, '');

function stem(w) {
  if (w.length >= 5 && w.endsWith('en')) return w.slice(0, -2);
  if (w.length >= 5 && /[se]$/.test(w)) return w.slice(0, -1);
  return w;
}
function tokenize(text) {
  return plain(String(text).toLowerCase())
    .split(/[^a-z0-9]+/)
    .filter((w) => w.length >= 3 && !STOP.has(w))
    .map(stem);
}
function docTokens(title, text) {
  const f = new Map();
  for (const t of tokenize(title)) f.set(t, (f.get(t) || 0) + 5);
  for (const t of tokenize(text)) f.set(t, (f.get(t) || 0) + 1);
  return [...f.entries()].sort((a, b) => b[1] - a[1]).slice(0, 60).map((e) => e[0]);
}

const kb = {
  maxDocs: 400,
  maxChars: 600000,
  docs: new Map(),
  df: new Map(),
  sets: new Map(), // id -> { tk: Set, title: Set }
  chars: 0,
  async load() {
    try { for (const d of (await idb.kbAll()) || []) this._index(d); } catch (e) { console.warn('Kennisbank laden mislukt', e); }
  },
  _index(d) {
    if (this.docs.has(d.id)) this._unindex(this.docs.get(d.id));
    this.docs.set(d.id, d);
    this.chars += d.text.length;
    const tk = new Set(d.tk);
    this.sets.set(d.id, { tk, title: new Set(tokenize(d.title)) });
    for (const t of tk) this.df.set(t, (this.df.get(t) || 0) + 1);
  },
  _unindex(d) {
    this.chars -= d.text.length;
    for (const t of new Set(d.tk)) {
      const n = (this.df.get(t) || 1) - 1;
      if (n <= 0) this.df.delete(t); else this.df.set(t, n);
    }
    this.docs.delete(d.id);
    this.sets.delete(d.id);
  },
  async save(items) {
    const now = Date.now();
    for (const it of items) {
      const old = this.docs.get(it.id);
      const text = it.text.slice(0, 1100);
      const d = {
        id: it.id, title: it.title, lang: it.lang, url: it.url, text,
        tk: docTokens(it.title, text),
        fetched: now, used: now, hits: (old?.hits || 0) + 1,
      };
      this._index(d);
      try { await idb.kbPut(d); } catch (e) { console.warn('Kennisbank opslaan mislukt', e); }
    }
    await this.evict();
  },
  async evict() {
    while (this.docs.size > this.maxDocs || this.chars > this.maxChars) {
      let oldest = null;
      for (const d of this.docs.values()) if (!oldest || d.used < oldest.used) oldest = d;
      if (!oldest) break;
      this._unindex(oldest);
      try { await idb.kbDel(oldest.id); } catch { /* negeren */ }
    }
  },
  touch(d) {
    d.used = Date.now();
    d.hits = (d.hits || 0) + 1;
    idb.kbPut(d).catch(() => {});
  },
  search(query, k = 3) {
    const qt = [...new Set(tokenize(query))];
    if (!qt.length || !this.docs.size) return [];
    const N = this.docs.size;
    const need = Math.min(2, qt.length);
    const scored = [];
    for (const d of this.docs.values()) {
      const sets = this.sets.get(d.id);
      let score = 0;
      let hit = 0;
      for (const t of qt) {
        if (!sets.tk.has(t)) continue;
        hit++;
        score += Math.log(1 + N / ((this.df.get(t) || 0) + 0.5)) * (sets.title.has(t) ? 3 : 1);
      }
      if (hit >= need) scored.push({ d, s: score * (hit / qt.length) });
    }
    scored.sort((a, b) => b.s - a.s);
    return scored.slice(0, k).map((x) => x.d);
  },
  async clear() {
    this.docs.clear(); this.df.clear(); this.sets.clear(); this.chars = 0;
    try { await idb.kbClear(); } catch { /* negeren */ }
  },
  info() {
    return `${this.docs.size} artikel${this.docs.size === 1 ? '' : 'en'} opgeslagen (ongeveer ${Math.max(1, Math.round(this.chars / 1024))} kB tekst).`;
  },
};
if (location.hash === '#debug') window.__kb = kb;

function searchQuery(text) {
  return text.toLowerCase()
    .replace(/[^\p{L}\p{N}\s-]/gu, ' ')
    .split(/\s+/)
    .filter((w) => w.length > 2 && !STOP.has(plain(w)))
    .slice(0, 8)
    .join(' ');
}

async function wikiSearch(query, lang, ms = 4500) {
  const ac = new AbortController();
  const timer = setTimeout(() => ac.abort(), ms);
  try {
    const u = `https://${lang}.wikipedia.org/w/api.php?action=query&generator=search&gsrsearch=${encodeURIComponent(query)}` +
      '&gsrlimit=3&prop=extracts|info&exintro=1&explaintext=1&exchars=1100&exlimit=max&inprop=url&redirects=1' +
      '&format=json&formatversion=2&origin=*';
    const r = await fetch(u, { signal: ac.signal });
    if (!r.ok) throw new Error('Zoeken mislukt (' + r.status + ')');
    const j = await r.json();
    return (j.query?.pages || [])
      .sort((a, b) => (a.index || 0) - (b.index || 0))
      .filter((p) => p.extract && p.extract.length > 60)
      .map((p) => ({
        id: `${lang}:${p.pageid}`, title: p.title, lang, url: p.fullurl,
        text: p.extract.replace(/\n{2,}/g, '\n').trim(),
      }));
  } finally {
    clearTimeout(timer);
  }
}

async function liveSearch(query) {
  const langs = state.settings.searchLang === 'en' ? ['en'] : ['nl', 'en'];
  for (const l of langs) {
    const r = await wikiSearch(query, l);
    if (r.length) return r;
  }
  return [];
}

// Geeft { mode: 'online' | 'saved', items } of null. Online: zoeken en meteen bewaren. Geen internet: opgeslagen kennis.
async function gatherKnowledge(text) {
  if (!state.settings.web) return null;
  try {
    const q = searchQuery(text);
    if (q.length < 4) return null;
    if (navigator.onLine) {
      flash('Zoeken op internet…');
      try {
        const items = await liveSearch(q);
        if (items.length) {
          kb.save(items).catch(() => {});
          return { mode: 'online', items: items.map((i) => ({ ...i, fetched: Date.now() })) };
        }
      } catch (e) { console.warn('Zoeken op internet mislukt', e); }
    }
    const found = kb.search(text, 3);
    if (!found.length) return null;
    flash('Opgeslagen kennis gebruikt');
    found.forEach((d) => kb.touch(d));
    return { mode: 'saved', items: found };
  } catch (e) {
    console.warn(e);
    return null;
  }
}

function knowledgeBlock(k, maxChars) {
  const head = k.mode === 'online'
    ? 'Informatie van Wikipedia (zojuist opgezocht):'
    : 'Eerder opgezochte en opgeslagen informatie (kan verouderd zijn; bij elke bron staat de datum):';
  let out = head;
  let n = 0;
  for (const it of k.items.slice(0, 2)) {
    const label = `\n[${++n}] ${it.title}${k.mode === 'saved' ? ' (opgezocht op ' + fmtDate(it.fetched) + ')' : ''}: `;
    const room = maxChars - out.length - label.length - 220;
    if (room < 120) break;
    out += label + it.text.slice(0, Math.min(KB_SNIPPET, room));
  }
  if (n === 0) return '';
  return out + '\nGebruik dit alleen als het bij de vraag past en zeg waarop je antwoord is gebaseerd. Beantwoordt het de vraag niet, zeg dat dan eerlijk.\n\n';
}

function renderSources(el, sources) {
  el.querySelector('.src')?.remove();
  if (!sources?.length) return;
  const d = document.createElement('div');
  d.className = 'src';
  d.append('Bron: ');
  sources.forEach((s, i) => {
    if (i) d.append(' · ');
    const a = document.createElement('a');
    a.textContent = s.title;
    a.href = s.url;
    a.target = '_blank';
    a.rel = 'noopener';
    d.append(a);
    if (s.saved) d.append(' (opgeslagen' + (s.fetched ? ' op ' + fmtDate(s.fetched) : '') + ')');
  });
  const meta = el.querySelector('.meta');
  el.insertBefore(d, meta);
}

/* ---------- geheugen ---------- */
function systemText() {
  let t = state.settings.system;
  if (state.settings.study) t += '\n\n' + STUDY_PROMPT;
  const mem = (state.settings.memory || '').trim();
  if (mem) t += '\n\nNotities van de gebruiker over zichzelf ("ik" is de gebruiker):\n' + mem;
  return t;
}
const effTemp = () => (state.settings.study ? Math.min(state.settings.temperature, 0.4) : state.settings.temperature);
function addMemory(fact) {
  const cur = (state.settings.memory || '').trim();
  state.settings.memory = (cur ? cur + '\n' : '') + '- ' + fact;
  saveSettings();
}

/* ---------- status ---------- */
function renderStatus() {
  const net = navigator.onLine ? 'online' : 'offline';
  const model = state.modelId ? shortName(state.modelId) + ' · ' : '';
  $('#status').textContent = model + net;
}
addEventListener('online', renderStatus);
addEventListener('offline', renderStatus);

/* ---------- setup-kaart ---------- */
function showSetup({ title, msg, form = false, progress = false, retry = false, cancel = false, dismiss = false } = {}) {
  $('#setup').hidden = false;
  if (title) $('#setupTitle').textContent = title;
  $('#setupMsg').innerHTML = msg || '';
  $('#modelForm').hidden = !form;
  $('#progressWrap').hidden = !progress;
  $('#retryRow').hidden = !retry;
  $('#btnCancelSetup').hidden = !cancel;
  $('#dismissRow').hidden = !dismiss;
}
const hideSetup = () => { $('#setup').hidden = true; };

function setComposerEnabled(on) {
  $('#input').disabled = !on;
  $('#btnSend').disabled = !on;
  $('#btnAttach').disabled = !on;
  $('#input').placeholder = on
    ? (isVision(state.modelId) ? 'Stel een vraag of voeg een afbeelding toe…' : 'Stel een vraag…')
    : 'Kies eerst een model…';
}

/* ---------- WebGPU + bibliotheek ---------- */
async function detectGPU() {
  if (!('gpu' in navigator)) return { ok: false, reason: 'nogpu' };
  try {
    const adapter = await navigator.gpu.requestAdapter();
    if (!adapter) return { ok: false, reason: 'noadapter' };
    const f16 = adapter.features.has('shader-f16');
    const info = { f16, maxBuffer: adapter.limits?.maxBufferSize, maxStorage: adapter.limits?.maxStorageBufferBindingSize, test: 'niet gedaan' };
    state.gpuInfo = info;
    try { // korte proef: kan er echt een GPU-apparaat met de juiste opties gemaakt worden?
      const dev = await withTimeout(adapter.requestDevice({ requiredFeatures: f16 ? ['shader-f16'] : [] }), 5000);
      if (dev) { info.test = 'gelukt'; try { dev.destroy(); } catch { /* negeren */ } } else info.test = 'te traag';
    } catch (e) { info.test = 'mislukt: ' + String(e?.message || e).slice(0, 80); }
    return { ok: true, f16 };
  } catch {
    return { ok: false, reason: 'error' };
  }
}

async function loadLib() {
  let lastErr;
  for (const url of WEBLLM_URLS) {
    try { return await import(url); } catch (e) { lastErr = e; }
  }
  throw lastErr;
}

/* ---------- modellenlijst ---------- */
function buildModelList(all) {
  const quant = state.f16 ? 'q4f16_1' : 'q4f32_1';
  const want = /^(Llama-3\.2-(1B|3B)-Instruct|Qwen2\.5-(0\.5B|1\.5B|3B)-Instruct|gemma-2-2b-it|SmolLM2-(360M|1\.7B)-Instruct|Phi-3\.5-mini-instruct|Phi-3\.5-vision-instruct)/;
  let list = all.filter(
    (m) => want.test(m.model_id) && m.model_id.includes(quant) && (m.vram_required_MB || 0) <= 6000
  );
  if (!list.length) list = all.filter((m) => m.model_id.includes(quant) && (m.vram_required_MB || 0) <= 3500 && !isVision(m.model_id));
  if (!list.length) list = all.slice();
  return list.sort((a, b) => (a.vram_required_MB || 0) - (b.vram_required_MB || 0));
}

let optChain = Promise.resolve();
function refreshModelOptions() {
  optChain = optChain.then(_refreshModelOptions, _refreshModelOptions);
  return optChain;
}

async function _refreshModelOptions() {
  const sel = $('#modelSelect');
  const prev = sel.value || store.get('lastModel');
  for (const m of state.models) m._cached = dl.has(m.model_id);
  sel.innerHTML = '';
  for (const m of state.models) {
    const cached = m._cached;
    const o = document.createElement('option');
    o.value = m.model_id;
    const short = m.model_id.endsWith('-1k') ? ' · korte context' : '';
    const vis = isVision(m.model_id) ? ' · leest afbeeldingen' : '';
    o.textContent = `${shortName(m.model_id)}${short}${vis} · ${gb(m.vram_required_MB || 0)} GB${cached ? ' · ✓ gedownload' : ''}${store.get('bad', []).includes(m.model_id) ? ' · ⚠ liep hier vast' : (m.vram_required_MB || 0) > 2500 && !isVision(m.model_id) ? ' · zwaar voor een iPad' : ''}`;
    sel.appendChild(o);
  }
  const has = (id) => [...sel.options].some((o) => o.value === id);
  if (prev && has(prev)) sel.value = prev;
  else {
    const def = state.models.find((m) => /^Llama-3\.2-1B-Instruct/.test(m.model_id) && !m.model_id.endsWith('-1k'));
    sel.value = def ? def.model_id : sel.options[0]?.value;
  }
  updateModelHint();
  verifyDownloaded();
}

// Eenmalige controle op de achtergrond voor wie nog geen eigen lijstje heeft. Blokkeert nooit iets.
let verifying = false;
async function verifyDownloaded() {
  if (verifying || dl.list() !== null || !state.webllm) return;
  verifying = true;
  try {
    const found = [];
    let complete = true;
    const queue = [...state.models];
    const worker = async () => {
      while (queue.length) {
        const m = queue.shift();
        let r;
        try { r = await withTimeout(state.webllm.hasModelInCache(m.model_id), 5000); } catch { r = false; }
        if (r === undefined) { complete = false; queue.length = 0; return; }
        if (r) found.push(m.model_id);
      }
    };
    await Promise.all([worker(), worker()]);
    if (complete) { dl.set([...new Set(found)]); await _refreshModelOptions(); }
  } finally { verifying = false; }
}

function updateModelHint() {
  const rec = modelRec($('#modelSelect').value);
  if (!rec) return;
  const heavy = (rec.vram_required_MB || 0) > 2400;
  let t = rec._cached
    ? 'Staat al op dit apparaat; start ook zonder internet.'
    : 'Wordt eenmalig gedownload (gebruik wifi). Daarna werkt het offline.';
  if (isVision(rec.model_id)) t += ' Dit model kan ook afbeeldingen lezen (één per bericht).';
  if (heavy) t += ' <span class="warn">Zwaar model: alleen aanbevolen voor iPads met 8 GB RAM of meer.</span>';
  $('#modelHint').innerHTML = t;
  $('#btnLoad').textContent = rec._cached ? 'Model starten' : 'Downloaden en starten';
}

/* ---------- model laden ---------- */
function onProgress(r) {
  const pct = Math.max(0, Math.min(1, r.progress || 0));
  $('#barFill').style.width = (pct * 100).toFixed(0) + '%';
  const el = state.loadStart ? Math.round((performance.now() - state.loadStart) / 1000) : 0;
  const base = (r.text || '').slice(0, 150) || `${(pct * 100).toFixed(0)}%`;
  $('#progressText').textContent = el ? `${base} · ${el} s` : base;
}

function chatOptsFor(id) {
  return isVision(id)
    ? { context_window_size: VISION_CTX }
    : state.settings.bigCtx && !id.endsWith('-1k') ? { context_window_size: BIG_CTX } : undefined;
}

// De iPad kan de AI-motor tussendoor weggooien. Dan laden we hetzelfde model stilletjes opnieuw (uit de opslag).
async function reviveEngine() {
  const id = state.modelId;
  try { await withTimeout(state.engine?.unload?.(), 3000); } catch { /* negeren */ }
  state.engine = new state.webllm.MLCEngine({
    initProgressCallback: (p) => { $('#status').textContent = 'Model opnieuw laden… ' + Math.round((p?.progress || 0) * 100) + '%'; },
  });
  await state.engine.reload(id, chatOptsFor(id));
  renderStatus();
}

async function loadModel(id) {
  if (state.loading || !id) return;
  const rec = modelRec(id);
  if (!navigator.onLine && rec && !rec._cached) {
    showSetup({
      title: 'Geen internet',
      msg: 'Dit model is nog niet gedownload. Maak één keer verbinding met internet, of kies een model met ✓.',
      form: true, cancel: !!state.modelId,
    });
    return;
  }
  state.loading = true;
  setComposerEnabled(false);
  showSetup({
    title: rec?._cached ? 'Model laden…' : 'Model downloaden…',
    msg: rec?._cached
      ? 'Het model wordt uit de opslag van je iPad geladen.'
      : 'Houd dit scherm open en blijf op wifi. Dit hoeft maar één keer.',
    progress: true,
  });
  $('#barFill').style.width = '0%';
  $('#progressText').textContent = 'Starten…';
  state.loadStart = performance.now();

  let wake = null;
  try { navigator.wakeLock?.request('screen').then((w) => { wake = w; }).catch(() => {}); } catch { /* niet beschikbaar */ }
  store.set('loadingModel', id); // markering: wordt gewist zodra laden klaar is

  try {
    if (!state.engine) state.engine = new state.webllm.MLCEngine({ initProgressCallback: onProgress });
    else state.engine.setInitProgressCallback(onProgress);
    const chatOpts = chatOptsFor(id);
    await state.engine.reload(id, chatOpts);
    state.ctx = chatOpts?.context_window_size || rec?.overrides?.context_window_size || 4096;
    if (state.perf) state.perf.model = (performance.now() - state.loadStart) / 1000;
    state.modelId = id;
    state.loadedAt = Date.now();
    store.set('lastModel', id);
    dl.add(id);
    store.set('loadingModel', null);
    try { navigator.storage?.persist?.(); } catch { /* negeren */ }
    if (!isVision(id) && state.pending?.full) clearPending();
    hideSetup();
    setComposerEnabled(true);
    $('#input').focus();
  } catch (err) {
    console.error(err);
    store.set('loadingModel', null);
    state.modelId = null;
    const msg = String(err?.message || err);
    const mem = /memory|alloc|lost|OOM|buffer/i.test(msg);
    showSetup({
      title: 'Laden mislukt',
      msg:
        (mem
          ? 'Waarschijnlijk te weinig geheugen. Kies een kleiner model (bijv. Llama-3.2-1B of Qwen2.5-0.5B). '
          : 'Er ging iets mis. Controleer je internetverbinding en probeer het opnieuw. ') +
        `<br><span class="small">${esc(msg).slice(0, 220)}</span>`,
      form: true,
    });
  } finally {
    state.loading = false;
    try { wake?.release?.(); } catch { /* negeren */ }
    renderStatus();
    refreshModelOptions();
  }
}

/* ---------- bijlagen: foto (tekst lezen of beeldmodel) en tekstbestand ---------- */
const TESS_VER = '5.1.1';
const TESS_JS = `https://cdn.jsdelivr.net/npm/tesseract.js@${TESS_VER}/dist/tesseract.min.js`;
const TESS_WORKER = `https://cdn.jsdelivr.net/npm/tesseract.js@${TESS_VER}/dist/worker.min.js`;
const TESS_CORE = 'https://cdn.jsdelivr.net/npm/tesseract.js-core@5.1.1/tesseract-core-simd-lstm.wasm.js';

function canvasOf(img, max) {
  const w = img.naturalWidth;
  const h = img.naturalHeight;
  const k = Math.min(1, max / Math.max(w, h));
  const c = document.createElement('canvas');
  c.width = Math.max(1, Math.round(w * k));
  c.height = Math.max(1, Math.round(h * k));
  const g = c.getContext('2d');
  g.fillStyle = '#fff'; // doorzichtige PNG's niet zwart laten worden
  g.fillRect(0, 0, c.width, c.height);
  g.drawImage(img, 0, 0, c.width, c.height);
  return c;
}
const shrink = (img, max, quality) => canvasOf(img, max).toDataURL('image/jpeg', quality);

async function decodeFile(file) {
  const url = URL.createObjectURL(file);
  try {
    const img = new Image();
    img.src = url;
    await img.decode();
    return img;
  } catch (e) {
    URL.revokeObjectURL(url);
    throw e;
  } finally {
    // de URL blijft kort geldig zodat de afbeelding getekend kan worden
    setTimeout(() => URL.revokeObjectURL(url), 5000);
  }
}

async function prepareImage(file) {
  const img = await decodeFile(file);
  return { full: shrink(img, 768, 0.85), thumb: shrink(img, 320, 0.7) };
}

// Scripts van de CDN gaan via fetch() zodat de service worker ze voor offline gebruik bewaart.
async function blobUrl(url) {
  const r = await fetch(url);
  if (!r.ok) throw new Error('Downloaden mislukt (' + r.status + ')');
  return URL.createObjectURL(new Blob([await r.arrayBuffer()], { type: 'text/javascript' }));
}

let tessP = null;
function loadTesseract() {
  if (!tessP) {
    tessP = (async () => {
      if (!window.Tesseract) {
        const src = await blobUrl(TESS_JS);
        await new Promise((res, rej) => {
          const s = document.createElement('script');
          s.src = src;
          s.onload = res;
          s.onerror = () => rej(new Error('Leesbibliotheek niet geladen'));
          document.head.appendChild(s);
        });
      }
      const [workerPath, corePath] = await Promise.all([blobUrl(TESS_WORKER), blobUrl(TESS_CORE)]);
      return { workerPath, corePath };
    })().catch((e) => { tessP = null; throw e; });
  }
  return tessP;
}

const OCR_STATUS = {
  'loading tesseract core': 'Voorbereiden',
  'initializing tesseract': 'Voorbereiden',
  'loading language traineddata': 'Taaldata laden',
  'initializing api': 'Voorbereiden',
  'recognizing text': 'Tekst lezen',
};

async function runOcr(file, onProgress) {
  const { workerPath, corePath } = await loadTesseract();
  const img = await decodeFile(file);
  const canvas = canvasOf(img, 2200);
  const thumb = shrink(img, 320, 0.7);
  const langs = (state.settings.ocrLang || 'nld+eng').split('+');
  const worker = await window.Tesseract.createWorker(langs, 1, {
    workerPath,
    corePath,
    workerBlobURL: false,
    logger: (m) => { if (typeof m.progress === 'number') onProgress(OCR_STATUS[m.status] || 'Bezig', m.progress); },
  });
  let text = '';
  try {
    const { data } = await worker.recognize(canvas);
    text = data.text || '';
  } finally {
    try { await worker.terminate(); } catch { /* negeren */ }
  }
  text = text.replace(/[ \t]+\n/g, '\n').replace(/\n{3,}/g, '\n\n').trim();
  return { text, thumb };
}

function showBusy(text) {
  $('#attachPrev').hidden = false;
  $('#attachImg').hidden = true;
  $('#attachLabel').textContent = text;
  $('#btnAttachEdit').hidden = true;
}
function renderPending() {
  const p = state.pending;
  $('#attachPrev').hidden = !p;
  if (!p) return;
  const img = $('#attachImg');
  img.hidden = !p.thumb;
  if (p.thumb) img.src = p.thumb;
  $('#attachLabel').textContent = p.doc
    ? (p.doc.ocr ? 'Tekst uit foto' : p.doc.name) + ' · ' + p.doc.text.length + ' tekens'
    : 'Afbeelding bijgevoegd';
  $('#btnAttachEdit').hidden = !p.doc;
}
function clearPending() {
  state.pending = null;
  renderPending();
}

function onAttachClick() {
  if (!state.modelId || state.generating || state.busy) return;
  $('#visionNote').textContent = isVision(state.modelId)
    ? 'Geschikt voor tekeningen en foto\'s zonder veel tekst. Voor opdrachten met tekst is de eerste optie meestal beter.'
    : 'Vraagt het model Phi-3.5-vision (zwaar: 8 GB RAM of meer). Kies dat via Instellingen → Ander model kiezen.';
  openDialog('#attachDlg');
}

function onVisionOption() {
  closeDialog('#attachDlg');
  if (!isVision(state.modelId)) {
    const vis = state.models.find((m) => isVision(m.model_id));
    showSetup({
      title: 'Afbeeldingen lezen',
      msg: vis
        ? 'Het huidige model kan geen afbeeldingen bekijken. Kies <b>Phi-3.5-vision</b>. Dat is een zwaar model (ongeveer 4 GB geheugen), dus vooral geschikt voor iPads met 8 GB RAM of meer. Of kies in het menu <b>Foto van een opdracht of theorie</b>: dat werkt met elk model.'
        : 'Dit apparaat toont geen beeldmodel. Het heeft waarschijnlijk te weinig geheugen of mist ondersteuning (shader-f16). Kies in het menu <b>Foto van een opdracht of theorie</b>: dat werkt met elk model.',
      form: !!vis, cancel: !!vis, dismiss: !vis,
    });
    if (vis) { $('#modelSelect').value = vis.model_id; updateModelHint(); }
    return;
  }
  $('#file').click();
}

async function onFileChosen(e) {
  const file = e.target.files?.[0];
  e.target.value = '';
  if (!file) return;
  try {
    flash('Afbeelding verwerken…');
    state.pending = await prepareImage(file);
    renderPending();
    renderStatus();
    $('#input').focus();
  } catch (err) {
    console.warn(err);
    flash('Afbeelding kon niet gelezen worden');
  }
}

async function onOcrFile(e) {
  const file = e.target.files?.[0];
  e.target.value = '';
  if (!file) return;
  state.busy = true;
  $('#btnAttach').disabled = true;
  try {
    showBusy('Voorbereiden…');
    const r = await runOcr(file, (st, p) => showBusy(`${st} ${Math.round(p * 100)}%`));
    if (r.text.length < 8) {
      clearPending();
      showSetup({ title: 'Geen tekst gevonden', msg: 'Probeer een scherpere foto met meer licht, recht van boven genomen.', dismiss: true });
      return;
    }
    state.pending = { thumb: r.thumb, doc: { name: 'Foto', text: r.text.slice(0, 60000), ocr: true } };
    renderPending();
    flash('Tekst uit foto gelezen ✓');
    $('#input').focus();
  } catch (err) {
    console.warn(err);
    clearPending();
    showSetup({
      title: 'Foto lezen mislukt',
      msg: (navigator.onLine
        ? 'De tekst uit de foto kon niet worden gelezen. Probeer het nog eens, of typ de tekst over.'
        : 'De leesfunctie is nog niet gedownload. Maak één keer verbinding met internet en probeer het opnieuw.') +
        `<br><span class="small">${esc(String(err?.message || err)).slice(0, 200)}</span>`,
      dismiss: true,
    });
  } finally {
    state.busy = false;
    $('#btnAttach').disabled = !state.modelId || state.generating;
  }
}

async function onDocFile(e) {
  const file = e.target.files?.[0];
  e.target.value = '';
  if (!file) return;
  if (file.size > 2_000_000) { flash('Bestand is te groot (maximaal 2 MB)'); return; }
  try {
    const text = (await file.text()).replace(/\r\n/g, '\n').trim();
    if (!text) { flash('Het bestand is leeg'); return; }
    state.pending = { doc: { name: file.name.slice(0, 60), text: text.slice(0, 60000) } };
    renderPending();
    $('#input').focus();
  } catch (err) {
    console.warn(err);
    flash('Bestand kon niet gelezen worden');
  }
}

function openDocEditor() {
  if (!state.pending?.doc) return;
  $('#docText').value = state.pending.doc.text;
  openDialog('#docDlg');
}
function saveDocEditor() {
  const t = $('#docText').value.trim();
  if (!t) clearPending();
  else if (state.pending?.doc) { state.pending.doc.text = t.slice(0, 60000); renderPending(); }
  closeDialog('#docDlg');
}

function renderStudy() {
  const on = !!state.settings.study;
  const web = !!state.settings.web;
  $('#btnStudy').setAttribute('aria-pressed', String(on));
  $('#btnWeb').setAttribute('aria-pressed', String(web));
  const parts = [];
  if (on) parts.push('Legt stap voor stap uit');
  if (web) parts.push(navigator.onLine ? 'Zoekt op internet' : 'Offline: gebruikt opgeslagen kennis');
  $('#modeNote').textContent = parts.join(' · ');
}
addEventListener('online', renderStudy);
addEventListener('offline', renderStudy);

/* ---------- gesprek ---------- */
function buildPrompt(fullImg, know) {
  const vision = isVision(state.modelId);
  const ctx = state.ctx || 4096;
  const maxTok = Math.max(128, Math.min(state.settings.maxTokens, Math.floor(ctx / 2)));
  const sys = systemText();
  const reserve = fullImg ? 2200 : 0; // een afbeelding kost veel tokens
  const budget = Math.max(600, (ctx - maxTok - 150 - reserve) * 3); // ruwe schatting: 3 tekens per token
  const docMax = Math.floor(budget * 0.65);
  const knowBlock = know ? knowledgeBlock(know, Math.min(1100, Math.floor(budget * 0.2))) : '';
  const all = state.chat.messages;

  // Alleen de meest recente bijlage gaat volledig mee; oudere worden genoemd.
  let docIdx = -1;
  for (let i = all.length - 1; i >= 0; i--) if (all[i].doc) { docIdx = i; break; }
  let truncated = false;
  const baseText = (m, i) => {
    if (!m.doc) return m.content;
    if (i !== docIdx) return m.content + ` (met bijlage "${m.doc.name}")`;
    let t = m.doc.text;
    if (t.length > docMax) { t = t.slice(0, docMax) + '\n[…ingekort]'; truncated = true; }
    const head = m.doc.ocr
      ? 'Tekst uit een foto (kan leesfouten bevatten):'
      : `Bestand "${m.doc.name}":`;
    return `${head}\n\"\"\"\n${t}\n\"\"\"\n\n${m.content}`;
  };
  const textOf = (m, i) => {
    const t = baseText(m, i);
    return knowBlock && i === all.length - 1 && m.role === 'user' ? knowBlock + t : t;
  };

  let used = sys.length;
  const picked = [];
  for (let i = all.length - 1; i >= 0; i--) {
    const m = all[i];
    if (!m.content) continue;
    const t = textOf(m, i);
    if (used + t.length > budget && picked.length > 0) break;
    used += t.length;
    picked.unshift({ m, t });
  }
  while (picked.length && picked[0].m.role !== 'user') picked.shift();

  const msgs = picked.map(({ m, t }, i) => {
    let c = t;
    const isLast = i === picked.length - 1;
    if (m.img && !m.doc && !(isLast && fullImg)) c += ' (met afbeelding)';
    return { role: m.role, content: c };
  });

  if (vision) {
    // Beeldmodellen krijgen geen aparte systeemrol: de instructies gaan voorop het eerste bericht.
    if (msgs[0]) msgs[0].content = sys + '\n\n' + msgs[0].content;
  } else {
    msgs.unshift({ role: 'system', content: sys });
  }
  if (fullImg && msgs.length) {
    const last = msgs[msgs.length - 1];
    last.content = [
      { type: 'text', text: last.content },
      { type: 'image_url', image_url: { url: fullImg } },
    ];
  }
  return { messages: msgs, maxTok, truncated };
}

function setGenerating(on) {
  state.generating = on;
  const icon = $('#iconSend');
  icon.innerHTML = on ? '<rect x="7" y="7" width="10" height="10" rx="2" fill="currentColor"/>' : '<path d="M12 19V5M5 12l7-7 7 7"/>';
  $('#btnSend').setAttribute('aria-label', on ? 'Stop' : 'Verstuur');
  $('#btnSend').disabled = !state.modelId;
  $('#btnAttach').disabled = on || state.busy || !state.modelId;
}

async function send(text) {
  if (state.generating || !state.modelId || state.busy) return;
  text = text.trim();
  const pend = state.pending;
  if (!text && !pend) return;
  const typed = text.length > 0;
  if (!text) {
    text = pend.doc
      ? (state.settings.study ? 'Leg de theorie hierin uit en help me de opdracht stap voor stap te maken.' : 'Vat dit samen.')
      : 'Beschrijf deze afbeelding.';
  }

  const mm = text.match(/^\s*onthoud(?:\s+dat)?\s*[:,]?\s+(.{3,})/i);
  if (mm) { addMemory(mm[1].trim()); flash('Onthouden ✓'); }

  const userMsg = { role: 'user', content: text };
  if (pend?.thumb) userMsg.img = pend.thumb;
  if (pend?.doc) userMsg.doc = pend.doc;
  state.chat.messages.push(userMsg);
  clearPending();
  addBubble('user', text, userMsg.img, userMsg.doc);
  toBottom();
  saveChat();

  const b = addBubble('assistant', '');
  b.body.innerHTML = '<span class="dots"><i></i><i></i><i></i></span>';
  toBottom();
  setGenerating(true);

  // Internet als het er is, anders wat eerder is opgezocht en bewaard
  state.searching = true; state.cancelSearch = false;
  let know = null;
  try { know = typed && !mm ? await gatherKnowledge(text) : null; } finally { state.searching = false; }
  if (state.cancelSearch) {
    state.cancelSearch = false;
    state.chat.messages.pop(); // de vraag wordt niet verstuurd
    $('#input').value = text;
    setGenerating(false);
    renderAll();
    return;
  }
  const srcs = know
    ? know.items.map((i) => ({ title: i.title, url: i.url, saved: know.mode === 'saved', fetched: i.fetched }))
    : null;
  const { messages, maxTok, truncated } = buildPrompt(pend?.full, know);
  if (truncated) flash('Bijlage ingekort: het model heeft beperkt geheugen');

  let out = '';
  let chunks = 0;
  let t0 = 0;
  let tps = 0;
  let raf = 0;
  const paint = () => {
    raf = 0;
    const stick = nearBottom();
    b.body.innerHTML = formatMessage(out);
    if (stick) toBottom();
  };

  try {
    const makeStream = () => state.engine.chat.completions.create({
      messages,
      stream: true,
      temperature: effTemp(),
      top_p: 0.95,
      max_tokens: maxTok,
      stream_options: { include_usage: true },
    });
    let stream;
    try { stream = await makeStream(); } catch (e0) {
      if (!/not loaded|disposed|MLCEngine\.reload/i.test(String(e0?.message || e0))) throw e0;
      store.set('revived', (store.get('revived', 0) || 0) + 1);
      b.body.innerHTML = '<span class="small">Model wordt opnieuw geladen…</span>';
      await reviveEngine();
      stream = await makeStream();
    }
    for await (const chunk of stream) {
      const d = chunk.choices?.[0]?.delta?.content;
      if (d) {
        if (!t0) t0 = performance.now();
        out += d;
        chunks++;
        if (!raf) raf = requestAnimationFrame(paint);
      }
      const u = chunk.usage?.extra?.decode_tokens_per_s;
      if (u) tps = u;
    }
    if (!tps && t0 && chunks > 3) tps = chunks / ((performance.now() - t0) / 1000);
    if (raf) cancelAnimationFrame(raf);
    if (out) {
      b.body.innerHTML = formatMessage(out);
      if (tps) b.meta.textContent = `${tps.toFixed(1).replace('.', ',')} tokens/s`;
      renderSources(b.el, srcs);
    } else {
      b.el.remove();
    }
  } catch (err) {
    console.error(err);
    if (raf) cancelAnimationFrame(raf);
    const msg = String(err?.message || err);
    try {
      store.set('lastErr', {
        t: Date.now(), msg: msg.slice(0, 160), model: state.modelId, web: !!know, mode: know?.mode || null,
        chars: messages.reduce((n, m) => n + (typeof m.content === 'string' ? m.content.length : JSON.stringify(m.content).length), 0),
        ctx: state.ctx, maxTok, secAfterLoad: state.loadedAt ? Math.round((Date.now() - state.loadedAt) / 1000) : null,
        gpu: state.gpuInfo?.test,
      });
    } catch { /* negeren */ }
    const gone = /not loaded|MLCEngine\.reload|disposed/i.test(msg);
    const lost = gone || /lost|out of memory|OOM|alloc/i.test(msg);
    b.body.innerHTML =
      formatMessage(out) +
      `<p class="err">⚠️ ${gone ? 'Het model is door de iPad uit het geheugen gehaald.' : lost ? 'Het geheugen van de GPU is vol of de verbinding met de GPU is verbroken. Kies een kleiner model.' : 'Er ging iets mis bij het genereren.'}<br><span class="small">${esc(msg).slice(0, 200)}</span></p>`;
    if (lost && know && state.settings.web) { // crash met zoekresultaten: zoeken uitzetten zodat het model weer bruikbaar is
      state.settings.web = false;
      saveSettings();
      try { renderStudy(); } catch { /* negeren */ }
      flash('Zoeken is uitgezet omdat het model crashte met zoekresultaten');
    }
    if (lost) {
      const crashedId = state.modelId;
      if (crashedId) { const bad = store.get('bad', []); if (!bad.includes(crashedId)) store.set('bad', [...bad, crashedId]); }
      state.modelId = null;
      state.engine = null;
      setComposerEnabled(false);
      renderStatus();
      refreshModelOptions().then(() => {
        // kies automatisch het kleinste model dat hier nog niet is vastgelopen
        const bad = store.get('bad', []);
        const alt = [...state.models].filter((m) => !bad.includes(m.model_id) && !isVision(m.model_id)).sort((a, b) => (a.vram_required_MB || 0) - (b.vram_required_MB || 0))[0];
        if (alt) { $('#modelSelect').value = alt.model_id; updateModelHint(); }
      }).then(() => showSetup(gone
        ? { title: 'Model opnieuw laden', msg: 'De iPad haalt een model soms uit het geheugen, bijvoorbeeld als Safari op de achtergrond stond of als het model te groot is. Dit model is hier vastgelopen. Ik heb het kleinste model dat nog niet is vastgelopen alvast gekozen. Tik op de knop om het te laden.', form: true }
        : { title: 'Kies een kleiner model', msg: 'Het vorige model paste niet in het geheugen.', form: true }));
    }
  } finally {
    if (out) state.chat.messages.push({ role: 'assistant', content: out, ...(srcs ? { sources: srcs } : {}) });
    await saveChat();
    setGenerating(false);
    if (state.modelId) { setComposerEnabled(true); $('#input').focus(); }
  }
}

/* ---------- dialogs ---------- */
function openDialog(sel) {
  const d = $(sel);
  if (typeof d.showModal === 'function') d.showModal(); else d.setAttribute('open', '');
}
function closeDialog(sel) {
  const d = $(sel);
  if (typeof d.close === 'function') d.close(); else d.removeAttribute('open');
}

async function renderCached() {
  const box = $('#cachedList');
  box.innerHTML = '';
  let any = false;
  for (const m of state.models) {
    if (!dl.has(m.model_id)) continue;
    any = true;
    const row = document.createElement('div');
    row.className = 'cached';
    const name = document.createElement('span');
    name.textContent = shortName(m.model_id) + (m.model_id === state.modelId ? ' (actief)' : '');
    const del = document.createElement('button');
    del.type = 'button';
    del.className = 'del';
    del.textContent = 'Verwijderen';
    del.addEventListener('click', async () => {
      if (!confirm(`${shortName(m.model_id)} van dit apparaat verwijderen?`)) return;
      try {
        if (m.model_id === state.modelId) {
          await state.engine.unload();
          state.modelId = null;
          setComposerEnabled(false);
          renderStatus();
        }
        await state.webllm.deleteModelAllInfoInCache(m.model_id);
        dl.remove(m.model_id);
      } catch (e) { console.error(e); }
      await refreshModelOptions();
      await renderCached();
      if (!state.modelId) { closeDialog('#settings'); showSetup({ title: 'Kies een model', msg: 'Kies welk model je wilt gebruiken.', form: true }); }
    });
    row.append(name, del);
    box.appendChild(row);
  }
  if (!any) box.textContent = 'Nog geen modellen gedownload.';
  try {
    const est = await navigator.storage?.estimate?.();
    if (est?.usage) $('#storageInfo').textContent = `Opslag in gebruik door deze app: ${(est.usage / 1048576).toFixed(0)} MB.` + (state.dbOK ? '' : ' Let op: gesprekken kunnen op dit apparaat niet worden bewaard.');
  } catch { /* negeren */ }
}

function renderPerf() {
  const p = state.perf || {};
  const f = (k, label) => (p[k] != null ? `${label} ${p[k].toFixed(1).replace('.', ',')} s` : null);
  const parts = [f('lib', 'bibliotheek'), f('ready', 'klaar voor model'), f('model', 'model laden')].filter(Boolean);
  const e = store.get('lastErr', null);
  $('#errInfo').textContent = e
    ? `Laatste fout (${new Date(e.t).toLocaleString('nl-NL')}): ${e.msg} | model ${e.model || '?'} | zoeken ${e.web ? e.mode : 'nee'} | prompt ${e.chars} tekens | context ${e.ctx} | ${e.secAfterLoad ?? '?'} s na laden | GPU-test ${e.gpu || '?'}`
    : '';
  const g = state.gpuInfo;
  $('#gpuInfo').textContent = g
    ? `GPU-controle: ${g.test} · ${g.f16 ? 'snel (f16)' : 'compatibel (f32)'} · max. buffer ${g.maxBuffer ? Math.round(g.maxBuffer / 1048576) : '?'} MB.`
    : '';
  $('#verInfo').textContent = `Mini Claude versie ${APP_VERSION} (bèta)`;
  $('#perfInfo').textContent = parts.length ? 'Laadtijd (laatste keer): ' + parts.join(' · ') + '.' : '';
}

function openSettings() {
  $('#setMemory').value = state.settings.memory || '';
  $('#setSystem').value = state.settings.system;
  $('#setTemp').value = state.settings.temperature;
  $('#tempVal').textContent = Number(state.settings.temperature).toFixed(2).replace('.', ',');
  $('#setMax').value = String(state.settings.maxTokens);
  $('#setOcr').value = state.settings.ocrLang;
  $('#setBig').checked = !!state.settings.bigCtx;
  $('#setLang').value = state.settings.searchLang;
  $('#kbInfo').textContent = kb.info();
  renderPerf();
  openDialog('#settings');
  if (state.webllm) renderCached();
}

// Alles weg: modellen, gesprekken, kennisbank, instellingen en app-bestanden. Daarna begint de app opnieuw.
async function nukeAll() {
  if (state.generating || state.loading) return;
  if (!confirm('ALLES van Mini Claude op dit apparaat verwijderen? Dit wist alle gedownloade modellen, gesprekken, geheugen, kennisbank en instellingen. Daarna begint de app helemaal opnieuw.')) return;
  closeDialog('#settings');
  showSetup({ title: 'Verwijderen…', msg: 'Even geduld, de app wordt leeggemaakt.' });
  const tryDo = async (f) => { try { await f(); } catch (e) { console.warn(e); } };
  await tryDo(() => withTimeout(state.engine?.unload(), 5000));
  state.engine = null;
  await tryDo(async () => {
    for (const m of state.models || []) await withTimeout(state.webllm.deleteModelAllInfoInCache(m.model_id), 5000);
  });
  const wipeStorage = async () => {
    await tryDo(async () => { for (const k of await caches.keys()) await caches.delete(k); });
    await tryDo(async () => {
      const dbs = (await indexedDB.databases?.()) || [];
      await Promise.all(dbs.filter((d) => d.name).map((d) => new Promise((res) => {
        const r = indexedDB.deleteDatabase(d.name);
        r.onsuccess = r.onerror = r.onblocked = () => res();
        setTimeout(res, 4000);
      })));
    });
    await tryDo(async () => { // ook bestanden in de privé-bestandsopslag van de browser
      const root = await navigator.storage.getDirectory();
      for await (const name of root.keys()) await root.removeEntry(name, { recursive: true });
    });
  };
  await wipeStorage();
  await tryDo(() => idb.clear());
  await tryDo(async () => { for (const r of await navigator.serviceWorker.getRegistrations()) await r.unregister(); });
  await wipeStorage(); // nog een keer, voor wat tijdens het wissen opnieuw is aangemaakt
  let left = null, names = [];
  await tryDo(async () => { left = (await navigator.storage.estimate()).usage; });
  await tryDo(async () => { names = [...(await caches.keys()), ...(((await indexedDB.databases?.()) || []).map((d) => d.name))]; });
  try { localStorage.clear(); sessionStorage.clear(); } catch { /* negeren */ }
  try { sessionStorage.setItem('miniai.nuked', JSON.stringify({ left, names })); } catch { /* negeren */ }
  location.reload();
}

async function wipeAll() {
  if (state.generating) return;
  if (!confirm('Alle opgeslagen gesprekken wissen? Je geheugennotitie blijft bewaard.')) return;
  try { await idb.clear(); } catch { /* negeren */ }
  state.chats = [];
  state.chat = newChatObj();
  resetEngineChat();
  renderAll();
  closeDialog('#settings');
}

/* ---------- start ---------- */
function autosize() {
  const el = $('#input');
  el.style.height = 'auto';
  el.style.height = Math.min(el.scrollHeight, 160) + 'px';
}

function wireUI() {
  $('#composer').addEventListener('submit', (e) => {
    e.preventDefault();
    if (state.generating) {
      if (state.searching) { state.cancelSearch = true; return; } // nog aan het zoeken: de motor draait nog niet
      try { state.engine.interruptGenerate(); } catch { /* negeren */ }
      return;
    }
    const v = $('#input').value;
    if (!v.trim() && !state.pending) return;
    $('#input').value = '';
    autosize();
    send(v);
  });
  const input = $('#input');
  input.addEventListener('keydown', (e) => {
    if (e.key === 'Enter' && !e.shiftKey && !e.isComposing) {
      e.preventDefault();
      if (!state.generating) $('#composer').requestSubmit();
    }
  });
  input.addEventListener('input', autosize);
  $('#chips').addEventListener('click', (e) => {
    const b = e.target.closest('button');
    if (b && state.modelId) send(b.textContent);
  });

  $('#btnAttach').addEventListener('click', onAttachClick);
  $('#file').addEventListener('change', onFileChosen);
  $('#fileOcr').addEventListener('change', onOcrFile);
  $('#fileDoc').addEventListener('change', onDocFile);
  $('#btnAttachRemove').addEventListener('click', clearPending);
  $('#btnAttachEdit').addEventListener('click', openDocEditor);
  $('#optOcr').addEventListener('click', () => { closeDialog('#attachDlg'); $('#fileOcr').click(); });
  $('#optVision').addEventListener('click', onVisionOption);
  $('#optDoc').addEventListener('click', () => { closeDialog('#attachDlg'); $('#fileDoc').click(); });
  $('#btnCloseAttach').addEventListener('click', () => closeDialog('#attachDlg'));
  $('#btnDocSave').addEventListener('click', saveDocEditor);
  $('#btnDocCancel').addEventListener('click', () => closeDialog('#docDlg'));
  $('#btnDismiss').addEventListener('click', hideSetup);
  $('#btnWeb').addEventListener('click', () => { state.settings.web = !state.settings.web; saveSettings(); renderStudy(); });
  $('#setLang').addEventListener('change', (e) => { state.settings.searchLang = e.target.value; saveSettings(); });
  $('#btnKbWipe').addEventListener('click', async () => {
    if (!confirm('Alle opgeslagen zoekresultaten wissen?')) return;
    await kb.clear();
    $('#kbInfo').textContent = kb.info();
  });
  $('#btnStudy').addEventListener('click', () => { state.settings.study = !state.settings.study; saveSettings(); renderStudy(); });
  $('#setOcr').addEventListener('change', (e) => { state.settings.ocrLang = e.target.value; saveSettings(); });
  $('#setBig').addEventListener('change', (e) => { state.settings.bigCtx = e.target.checked; saveSettings(); });

  $('#btnNew').addEventListener('click', newChat);
  $('#btnChats').addEventListener('click', () => { renderChatList(); openDialog('#chatsDlg'); });
  $('#btnCloseChats').addEventListener('click', () => closeDialog('#chatsDlg'));
  $('#btnNewFromList').addEventListener('click', () => { newChat(); closeDialog('#chatsDlg'); });

  $('#btnSettings').addEventListener('click', openSettings);
  $('#btnCloseSettings').addEventListener('click', () => closeDialog('#settings'));
  $('#btnSwitch').addEventListener('click', () => {
    closeDialog('#settings');
    showSetup({ title: 'Kies een model', msg: '', form: true, cancel: !!state.modelId });
  });
  $('#btnReset').addEventListener('click', () => {
    state.settings.system = DEFAULT_SYSTEM;
    $('#setSystem').value = DEFAULT_SYSTEM;
    saveSettings();
  });
  $('#btnWipe').addEventListener('click', wipeAll);
  $('#btnNuke').addEventListener('click', nukeAll);
  $('#setMemory').addEventListener('input', (e) => { state.settings.memory = e.target.value; saveSettings(); });
  $('#setSystem').addEventListener('input', (e) => { state.settings.system = e.target.value; saveSettings(); });
  $('#setTemp').addEventListener('input', (e) => {
    state.settings.temperature = parseFloat(e.target.value);
    $('#tempVal').textContent = state.settings.temperature.toFixed(2).replace('.', ',');
    saveSettings();
  });
  $('#setMax').addEventListener('change', (e) => { state.settings.maxTokens = parseInt(e.target.value, 10); saveSettings(); });

  $('#modelSelect').addEventListener('change', updateModelHint);
  $('#btnLoad').addEventListener('click', () => loadModel($('#modelSelect').value));
  $('#btnCancelSetup').addEventListener('click', hideSetup);
  $('#btnRetry').addEventListener('click', () => location.reload());

  $('#btnHintClose').addEventListener('click', () => { $('#installHint').hidden = true; store.set('hintClosed', true); });
}

function maybeShowInstallHint() {
  const ios = /iPad|iPhone|iPod/.test(navigator.userAgent) || (navigator.platform === 'MacIntel' && navigator.maxTouchPoints > 1);
  const standalone = navigator.standalone === true || matchMedia('(display-mode: standalone)').matches;
  if (ios && !standalone && !store.get('hintClosed', false)) $('#installHint').hidden = false;
}

function nukeReport() {
  let r = null;
  try { r = JSON.parse(sessionStorage.getItem('miniai.nuked') || 'null'); sessionStorage.removeItem('miniai.nuked'); } catch { /* negeren */ }
  if (!r) return;
  const mb = r.left != null ? Math.round(r.left / 1048576) : null;
  setTimeout(() => alert(
    mb == null ? 'Alles is verwijderd.'
      : mb < 50 ? `Alles is verwijderd. De app gebruikt nu nog ${mb} MB. Het getal in Instellingen kan even achterlopen.`
        : `Verwijderd, maar de browser meldt nog ${mb} MB.` + (r.names.length ? ` Overgebleven: ${r.names.join(', ')}.` : '') +
        ' Open dan Instellingen > Apps > Safari > Geavanceerd > Websitegegevens, zoek notme9274.github.io en veeg het weg.'), 800);
}

async function main() {
  const T0 = performance.now();
  const perf = (state.perf = {});
  const lap = (k) => { perf[k] = (performance.now() - T0) / 1000; };

  wireUI();
  nukeReport();
  renderStudy();
  setComposerEnabled(false);
  maybeShowInstallHint();

  if ('serviceWorker' in navigator) {
    navigator.serviceWorker.register('sw.js').catch((e) => console.warn('Service worker mislukt:', e));
  }
  const step = (t) => showSetup({ title: 'Even geduld…', msg: t });
  step('WebGPU controleren…');

  // Alles wat niet van elkaar afhangt start tegelijk: opslag, GPU-controle en de AI-bibliotheek.
  const controlled = !!navigator.serviceWorker?.controller;
  const chatsP = initChats().then(() => { renderAll(); renderStatus(); });
  kb.load(); // kennisbank op de achtergrond inladen
  const gpuP = detectGPU();
  const libP = (async () => {
    const m = await loadLib(); // de service worker bewaart de bibliotheek zelf voor offline gebruik
    lap('lib');
    return m;
  })();
  libP.catch(() => {}); // de fout wordt hieronder netjes getoond

  const gpu = await gpuP;
  if (!gpu.ok) {
    showSetup({
      title: 'WebGPU niet beschikbaar',
      msg:
        'Deze browser kan geen lokale AI-modellen draaien. Je hebt <b>iPadOS 26 of nieuwer</b> nodig (Safari). ' +
        'Controleer onder Instellingen → Algemeen → Software-update. Open de app in Safari of vanaf het beginscherm.',
      retry: true,
    });
    return;
  }
  state.f16 = gpu.f16;

  const libStart = performance.now();
  const tick = setInterval(() => {
    const sec = Math.round((performance.now() - libStart) / 1000);
    step(`AI-bibliotheek laden… ${sec} s` + (controlled || sec < 4 ? '' : ' (de eerste keer duurt langer)'));
  }, 1000);
  step('AI-bibliotheek laden…');
  try {
    state.webllm = await libP;
  } catch (e) {
    clearInterval(tick);
    console.error(e);
    showSetup({
      title: 'Bibliotheek niet geladen',
      msg: navigator.onLine
        ? 'De AI-bibliotheek kon niet worden opgehaald. Probeer het zo opnieuw.'
        : 'Je bent offline en de app is nog nooit online geopend, dus de bibliotheek staat nog niet in de cache. Open de app één keer met internet.',
      retry: true,
    });
    return;
  }

  clearInterval(tick);
  step('Modellen zoeken…');
  state.models = buildModelList(state.webllm.prebuiltAppConfig.model_list);
  await chatsP;

  const crashed = store.get('loadingModel', null);
  const last = store.get('lastModel', null);
  if (crashed) {
    store.set('loadingModel', null);
    await refreshModelOptions();
    showSetup({
      title: 'Laden niet afgerond',
      msg: `Het laden van <b>${esc(shortName(crashed))}</b> werd vorige keer niet afgerond. Dat kan komen doordat je de app sloot, of doordat er te weinig geheugen was. Probeer het opnieuw of kies een kleiner model.`,
      form: true,
    });
    return;
  }

  // Snelle route: het laatst gebruikte model meteen starten, zonder eerst de hele lijst op te bouwen.
  const rec = last && modelRec(last);
  if (rec) {
    if (dl.list() !== null) rec._cached = dl.has(last);
    else { try { rec._cached = (await withTimeout(state.webllm.hasModelInCache(last), 3500)) === true; } catch { rec._cached = false; } }
    if (rec._cached) {
      lap('ready');
      loadModel(last);
      refreshModelOptions(); // gebeurt op de achtergrond
      return;
    }
  }
  await refreshModelOptions();
  lap('ready');
  showSetup({
    title: 'Kies een model',
    msg: 'Begin met het kleinste model. Het wordt één keer gedownload (ongeveer 0,5 tot 2 GB) en werkt daarna zonder internet.',
    form: true,
  });
}

main();
