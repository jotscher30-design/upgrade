'use strict';
/* Upgrade – persönlicher Feed. Daten liegen im privaten Repo, Zugriff per Fine-grained-Token. */

const REPO = 'jotscher30-design/upgrade-daten';
const API = `https://api.github.com/repos/${REPO}/contents/`;
const VERSION = '1.1';

const COLORS = {
  'Claude & KI-Tools': '#d97757',
  'KI-Welt': '#7f77dd',
  'Health-Maxing': '#1fb98a',
  'Technik': '#3d8fe0',
  'Wissen querbeet': '#e0a92b',
  'Quiz': '#e0569a',
};
function colorOf(t) {
  if (COLORS[t]) return COLORS[t];
  let h = 0;
  for (const ch of String(t || '')) h = (h * 31 + ch.charCodeAt(0)) % 360;
  return `hsl(${h} 60% 60%)`;
}

/* ---------- Speicher ---------- */
const LS = {
  get(k, d) { try { const v = localStorage.getItem('up_' + k); return v == null ? d : JSON.parse(v); } catch { return d; } },
  set(k, v) { try { localStorage.setItem('up_' + k, JSON.stringify(v)); } catch { /* Speicher voll/gesperrt */ } },
};
let S = {
  token: LS.get('token', ''),
  feed: LS.get('feed', null),
  profil: LS.get('profil', null),
  pos: LS.get('pos', {}),          // datum -> index (-1 = Start)
  react: LS.get('react', {}),      // cardId -> {r:'up'|'down'|null, save:bool}
  saved: LS.get('saved', []),      // [{card, datum}]
  quiz: LS.get('quiz', {}),        // cardId -> gewählter Index
  msgs: LS.get('msgs', []),        // [{id, ts, text, sent}]
  pend: LS.get('pend', { reactions: {}, seconds: {}, seen: {} }),
};
function save(...keys) { keys.forEach(k => LS.set(k, S[k])); }

let view = 'feed';      // feed | menu | sag | profil | gemerkt | reader | settings
let readerCard = null;
let dir = 'fwd';
let animate = false;   // nur beim Blättern einblenden, nicht bei Reaktionen
let loadError = '';

/* ---------- Hilfen ---------- */
const $ = s => document.querySelector(s);
const safeUrl = u => /^https:\/\//i.test(String(u || '')) ? String(u) : '';
const ytId = v => /^[A-Za-z0-9_-]{11}$/.test(String(v || '')) ? String(v) : '';
const esc = s => String(s ?? '').replace(/[&<>"']/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
function toast(t) {
  const el = $('#toast'); el.textContent = t; el.classList.add('show');
  clearTimeout(toast._t); toast._t = setTimeout(() => el.classList.remove('show'), 2600);
}
function b64(str) {
  const bytes = new TextEncoder().encode(str);
  let bin = ''; bytes.forEach(b => { bin += String.fromCharCode(b); });
  return btoa(bin);
}
function fmtDate(d) {
  try { return new Date(d + 'T12:00:00').toLocaleDateString('de-DE', { weekday: 'long', day: 'numeric', month: 'long' }); }
  catch { return d; }
}
const today = () => new Date().toLocaleDateString('sv-SE'); // JJJJ-MM-TT lokal

/* ---------- GitHub ---------- */
// Entwicklungsmodus nur auf localhost: ?lokal bzw. ?lokal=test liest aus ../upgrade-daten/
const QS = new URLSearchParams(location.search);
const LOCAL = QS.has('lokal') && /^(localhost|127\.0\.0\.1)$/.test(location.hostname);
if (LOCAL) { S.token = S.token || 'lokal'; window.__sent = []; }
async function ghGet(path) {
  if (LOCAL) {
    if (path === 'feed/latest.json' && QS.get('lokal')) path = `feed/${QS.get('lokal')}.json`;
    const r = await fetch('../upgrade-daten/' + path, { cache: 'reload' });
    if (!r.ok) throw new Error('Lokal nicht gefunden: ' + path);
    return r.text();
  }
  const r = await fetch(API + path + '?t=' + Date.now(), {
    headers: { Authorization: 'Bearer ' + S.token, Accept: 'application/vnd.github.raw+json', 'X-GitHub-Api-Version': '2022-11-28' },
    cache: 'no-store',
  });
  if (!r.ok) throw new Error(r.status === 401 ? 'Token ungültig oder abgelaufen' : r.status === 404 ? 'Kein Zugriff aufs Repo (Token-Rechte prüfen)' : 'GitHub-Fehler ' + r.status);
  return r.text();
}
async function ghPut(path, obj, message, keepalive) {
  if (LOCAL) { window.__sent.push({ path, obj }); return; }
  const r = await fetch(API + path, {
    method: 'PUT', keepalive: !!keepalive,
    headers: { Authorization: 'Bearer ' + S.token, Accept: 'application/vnd.github+json', 'X-GitHub-Api-Version': '2022-11-28', 'Content-Type': 'application/json' },
    body: JSON.stringify({ message, content: b64(JSON.stringify(obj, null, 1)), branch: 'main' }),
  });
  if (!r.ok) throw new Error('Senden fehlgeschlagen (' + r.status + ')');
}

async function loadRemote() {
  if (!S.token) return;
  try {
    const feed = JSON.parse(await ghGet('feed/latest.json'));
    const isNew = !S.feed || S.feed.datum !== feed.datum || S.feed.erstellt !== feed.erstellt;
    S.feed = feed; save('feed');
    loadError = '';
    if (isNew && view === 'feed') render();
  } catch (e) { loadError = e.message; if (view === 'feed') render(); }
  try {
    S.profil = JSON.parse(await ghGet('profil.json')); save('profil');
    if (view === 'sag' || view === 'profil') render();
  } catch { /* Profil ist optional */ }
}

/* ---------- Rückmeldungen senden ---------- */
let syncing = false;
async function sync(keepalive) {
  if (!S.token || syncing) return;
  const p = S.pend;
  const snap = JSON.parse(JSON.stringify(p));
  const reactions = Object.entries(snap.reactions).map(([cardId, v]) => ({ cardId, ...v }));
  const messages = S.msgs.filter(m => !m.sent).map(({ id, ts, text }) => ({ id, ts, text }));
  const secs = Object.values(snap.seconds).reduce((a, b) => a + b, 0);
  if (!reactions.length && !messages.length && secs < 20) return;
  const body = { sent: new Date().toISOString(), seconds: snap.seconds, cardsSeen: snap.seen, reactions, messages };
  syncing = true;
  try {
    const name = `inbox/${new Date().toISOString().replace(/[:.]/g, '-')}-${Math.random().toString(36).slice(2, 7)}.json`;
    await ghPut(name, body, 'Rückmeldung aus der App', keepalive);
    const sentIds = new Set(messages.map(m => m.id));
    S.msgs.forEach(m => { if (sentIds.has(m.id)) m.sent = true; });
    // Nur abziehen, was gesendet wurde – was währenddessen dazukam, bleibt stehen.
    for (const [id, v] of Object.entries(snap.reactions)) {
      if (JSON.stringify(S.pend.reactions[id]) === JSON.stringify(v)) delete S.pend.reactions[id];
    }
    for (const [d, s] of Object.entries(snap.seconds)) {
      S.pend.seconds[d] = Math.max(0, (S.pend.seconds[d] || 0) - s);
      if (!S.pend.seconds[d]) delete S.pend.seconds[d];
    }
    for (const d of Object.keys(snap.seen)) if (S.pend.seen[d] === snap.seen[d]) delete S.pend.seen[d];
    save('msgs', 'pend');
    return true;
  } catch (e) { return false; }
  finally { syncing = false; }
}

/* ---------- Zeit + Fortschritt ---------- */
setInterval(() => {
  if (document.visibilityState !== 'visible' || view !== 'feed' || !S.feed) return;
  const d = S.feed.datum;
  S.pend.seconds[d] = (S.pend.seconds[d] || 0) + 5;
  save('pend');
}, 5000);
window.addEventListener('online', () => sync());
document.addEventListener('visibilitychange', () => {
  if (document.visibilityState === 'hidden') sync(true);
  else loadRemote();
});

/* ---------- Feed-Navigation ---------- */
function cards() { return S.feed?.karten || []; }
const posKey = () => S.feed ? S.feed.datum + '|' + S.feed.erstellt : '';
function idx() { const d = posKey(); return d && S.pos[d] != null ? S.pos[d] : -1; }
function setIdx(i) {
  const n = cards().length;
  i = Math.max(-1, Math.min(n, i));
  const d = posKey(), fd = S.feed.datum;
  dir = i >= idx() ? 'fwd' : 'back';
  S.pos[d] = i;
  animate = true;
  if (i >= 0) S.pend.seen[fd] = Math.max(S.pend.seen[fd] || 0, Math.min(i + 1, n));
  // alte Positionen aufräumen
  Object.keys(S.pos).filter(k => k !== d).forEach(k => delete S.pos[k]);
  save('pos', 'pend');
  render();
  if (i === n) sync();
}
const next = () => S.feed && idx() < cards().length && setIdx(idx() + 1);
const prev = () => S.feed && idx() > -1 && setIdx(idx() - 1);

/* ---------- Reaktionen ---------- */
function reactState(id) { return S.react[id] || { r: null, save: false }; }
function setReact(card, kind) {
  const st = { ...reactState(card.id) };
  if (kind === 'save') {
    st.save = !st.save;
    if (st.save) S.saved.unshift({ card, datum: S.feed.datum });
    else S.saved = S.saved.filter(x => x.card.id !== card.id);
    save('saved');
    toast(st.save ? 'Gemerkt' : 'Aus Sammlung entfernt');
  } else {
    st.r = st.r === kind ? null : kind;
    if (st.r) toast(st.r === 'up' ? 'Mehr davon 👍' : 'Weniger davon 👎');
  }
  S.react[card.id] = st;
  S.pend.reactions[card.id] = { title: card.titel || card.frage, topic: card.thema, r: st.r || 'none', save: !!st.save };
  save('react', 'pend');
  // Nur die Knöpfe aktualisieren: Video läuft weiter, „Mehr lesen“ bleibt offen, Scrollposition bleibt.
  document.querySelector('[data-react=up]')?.classList.toggle('on', st.r === 'up');
  document.querySelector('[data-react=down]')?.classList.toggle('on', st.r === 'down');
  document.querySelector('[data-react=save]')?.classList.toggle('on', !!st.save);
}

/* ---------- Rendering ---------- */
function render() {
  const app = $('#app');
  if (view === 'feed') app.innerHTML = renderFeed();
  else if (view === 'menu') app.innerHTML = renderMenu();
  else if (view === 'sag') app.innerHTML = renderSag();
  else if (view === 'profil') app.innerHTML = renderProfil();
  else if (view === 'gemerkt') app.innerHTML = renderGemerkt();
  else if (view === 'reader') app.innerHTML = renderReader();
  else if (view === 'settings') app.innerHTML = renderSettings();
  bind();
  animate = false;
}

function topBar(pct, label, color, count) {
  return `<div class="top" style="--c:${color}">
    <div class="bar"><i style="width:${pct}%"></i></div>
    <div class="meta">${label ? `<span class="pill">${esc(label)}</span>` : ''}
      <span class="count">${count || ''}</span>
      <button class="iconbtn" data-act="menu" aria-label="Menü">☰</button></div></div>`;
}

function renderFeed() {
  if (!S.token) return renderWelcomeSetup();
  if (!S.feed) return `${topBar(0, '', '#7f77dd', '')}<div class="stage"><div class="card section">
    <div class="big">⏳</div><h1>Feed wird geladen …</h1>${loadError ? `<div class="warnbox">${esc(loadError)}</div><button class="secondary" data-act="settings">Einstellungen</button>` : ''}</div></div>`;
  const ks = cards(), n = ks.length, i = idx();
  if (i === -1) return renderStart();
  if (i >= n) return renderEnd();
  const k = ks[i];
  const c = colorOf(k.thema);
  const pct = ((i + 1) / n) * 100;
  const st = reactState(k.id);
  let body = '';
  if (k.typ === 'abschnitt') body = cardSection(k);
  else if (k.typ === 'video') body = cardVideo(k);
  else if (k.typ === 'quiz') body = cardQuiz(k);
  else body = cardNews(k);
  const canReact = k.typ !== 'abschnitt';
  return `${topBar(pct, k.thema, c, `${i + 1}/${n}`)}
    <div class="stage" style="--c:${c}"><div class="card ${animate ? (dir === 'back' ? 'anim back' : 'anim') : ''}" id="card">${body}</div></div>
    <div class="actions" style="--c:${c}">
      ${canReact ? `
      <button class="react ${st.r === 'down' ? 'on' : ''}" data-react="down" aria-label="Weniger davon">👎</button>
      <button class="react ${st.r === 'up' ? 'on' : ''}" data-react="up" aria-label="Mehr davon">👍</button>
      <button class="react ${st.save ? 'on' : ''}" data-react="save" aria-label="Merken">🔖</button>` : ''}
      <div class="nav"><button data-act="prev" aria-label="Zurück">‹</button><button class="next" data-act="next">Weiter ›</button></div>
    </div>`;
}

function sources(k) {
  const q = (k.quellen || []).filter(s => safeUrl(s.url));
  return q.length ? `<div class="src">${q.map(s => `<a href="${esc(safeUrl(s.url))}" target="_blank" rel="noopener">${esc(s.name)} ↗</a>`).join('')}</div>` : '';
}
function paras(t) { return String(t || '').split(/\n+/).filter(Boolean).map(p => `<p>${esc(p)}</p>`).join(''); }

function cardNews(k) {
  return `<div class="tile">${esc(k.emoji || '•')}</div>
    <h1>${esc(k.titel)}</h1>${paras(k.text)}
    ${k.bringt ? `<div class="bringt"><b>Bringt dir</b>${esc(k.bringt)}</div>` : ''}
    ${(k.mehr || (k.quellen || []).length) ? `<button class="morebtn" data-act="more">${k.mehr ? 'Mehr lesen & Quellen' : 'Quellen'}</button>
      <div class="more" id="more" hidden>${paras(k.mehr)}${sources(k)}</div>` : ''}`;
}
function cardSection(k) {
  return `<div class="section"><div class="big">${esc(k.emoji || '✨')}</div><small>Neuer Block</small>
    <h1>${esc(k.titel)}</h1>${k.text ? `<p>${esc(k.text)}</p>` : ''}</div>`;
}
function cardVideo(k) {
  const v = k.video || {};
  const id = ytId(v.youtube);
  if (!id) return cardNews({ ...k, typ: 'news' });
  const kap = (k.kapitel || []).map(c => `<button class="chap" data-seek="${Number(c.s) || 0}"><b>${esc(c.t)}</b>${esc(c.text)}</button>`).join('');
  return `<h1>${esc(k.titel)}</h1>
    <div class="video" id="video" data-id="${id}" data-start="${Number(v.start) || 0}">
      <img src="https://i.ytimg.com/vi/${id}/hqdefault.jpg" alt="" loading="lazy">
      <button class="play" data-act="play"><span>▶ Abspielen</span></button></div>
    <div class="vmeta">${esc(v.kanal || '')}${v.dauer ? ' · ' + esc(v.dauer) : ''}${v.sprache === 'en' ? ' · Englisch' : ''}</div>
    ${paras(k.text)}
    ${k.bringt ? `<div class="bringt"><b>Bringt dir</b>${esc(k.bringt)}</div>` : ''}
    ${kap ? `<h3 class="hint" style="margin:16px 0 4px">Kapitel</h3>${kap}` : ''}`;
}
function playVideo(start) {
  const box = $('#video'); if (!box) return;
  const id = ytId(box.dataset.id); if (!id) return;
  const s = start != null ? start : Number(box.dataset.start) || 0;
  box.innerHTML = `<iframe src="https://www.youtube-nocookie.com/embed/${id}?autoplay=1&playsinline=1&rel=0&modestbranding=1&start=${s}"
    allow="autoplay; encrypted-media; picture-in-picture; fullscreen" allowfullscreen title="Video"></iframe>`;
}
function cardQuiz(k) {
  const chosen = S.quiz[k.id];
  const done = chosen != null;
  const opts = (k.optionen || []).map((o, j) => {
    let cls = '';
    if (done && j === k.richtig) cls = 'right';
    else if (done && j === chosen) cls = 'wrong';
    return `<button class="opt ${cls}" data-quiz="${j}" ${done ? 'disabled' : ''}>${esc(o)}</button>`;
  }).join('');
  return `<div class="quiz"><div class="tile" style="height:96px;font-size:46px">${esc(k.emoji || '❓')}</div>
    <h1>${esc(k.frage)}</h1>${opts}
    ${done ? `<p class="expl"><b>${chosen === k.richtig ? 'Richtig.' : 'Nicht ganz.'}</b> ${esc(k.erklaerung || '')}</p>` : ''}</div>`;
}

function renderStart() {
  const f = S.feed, ks = cards();
  const topics = [...new Set(ks.filter(k => k.typ !== 'quiz').map(k => k.thema))];
  const nv = ks.filter(k => k.typ === 'video').length, nq = ks.filter(k => k.typ === 'quiz').length;
  const stale = f.datum < today();
  const standalone = window.navigator.standalone || matchMedia('(display-mode: standalone)').matches;
  return `${topBar(0, '', '#7f77dd', '')}
    <div class="stage"><div class="card section" style="--c:#7f77dd">
      <small>${esc(fmtDate(f.datum))}</small>
      <h1>Dein Feed</h1>
      <p>${esc(f.intro || '')}</p>
      <div class="chips">${topics.map(t => `<span style="--c:${colorOf(t)}">${esc(t)}</span>`).join('')}</div>
      <p class="hint">${ks.length} Karten${nv ? ` · ${nv} Video${nv > 1 ? 's' : ''}` : ''}${nq ? ` · ${nq} Quiz` : ''} · ca. ${esc(f.minuten || 60)} Min</p>
      ${stale ? `<div class="warnbox">Das ist der Feed vom ${esc(fmtDate(f.datum))}. Der neue kommt morgens gegen 6 Uhr.</div>` : ''}
      ${loadError ? `<div class="warnbox">${esc(loadError)}</div>` : ''}
      <button class="primary" data-act="next">Los geht's</button>
      ${!standalone ? `<p class="hint">Tipp: In Safari Teilen → „Zum Home-Bildschirm“, dann ist Upgrade eine richtige App.</p>` : ''}
    </div></div>`;
}

function renderEnd() {
  const ks = cards(), d = S.feed.datum;
  const ups = ks.filter(k => reactState(k.id).r === 'up').length;
  const qs = ks.filter(k => k.typ === 'quiz');
  const right = qs.filter(k => S.quiz[k.id] === k.richtig).length;
  return `${topBar(100, '', '#1fb98a', `${ks.length}/${ks.length}`)}
    <div class="stage"><div class="card section" style="--c:#1fb98a">
      <div class="big">🎉</div><small>Fertig für heute</small>
      <h1>Du bist durch.</h1>
      <p>Mehr gibt es heute nicht, und das ist Absicht. Der nächste Feed kommt morgen früh.</p>
      <div class="stats"><div><b>${ks.length}</b><span>Karten</span></div>
        <div><b>${ups}</b><span>👍</span></div>
        <div><b>${qs.length ? right + '/' + qs.length : '–'}</b><span>Quiz</span></div></div>
      <button class="primary" data-act="sag">Sag Claude, was du ändern willst</button>
      <button class="secondary" data-act="gemerkt">Gemerkt (${S.saved.length})</button>
      <button class="secondary" data-act="restart">Nochmal von vorn</button>
      <p class="hint">Version ${VERSION}</p>
    </div></div>`;
}

function renderWelcomeSetup() {
  return `${topBar(0, '', '#7f77dd', '')}<div class="stage"><div class="card section">
    <div class="big">🚀</div><small>Willkommen</small><h1>Upgrade</h1>
    <p>Dein täglicher Feed, der dich weiterbringt. Einmal einrichten, dann ist jeden Morgen ein neuer da.</p>
    <button class="primary" data-act="settings">Einrichten</button></div></div>`;
}

function page(title, inner) {
  return `<div class="page"><div class="phead"><button class="iconbtn" data-act="back" aria-label="Zurück">‹</button><h2>${esc(title)}</h2></div>
    <div class="pbody">${inner}</div></div>`;
}
function renderMenu() {
  const open = S.msgs.filter(m => !answerFor(m.id)).length;
  return page('Menü', `<div class="menu">
    <button data-act="feed"><span>📰</span>Zurück zum Feed</button>
    <button data-act="sag"><span>💬</span>Sag Claude${open ? ` <small class="hint">(${open} offen)</small>` : ''}</button>
    <button data-act="profil"><span>🧭</span>Profil & Themen</button>
    <button data-act="gemerkt"><span>🔖</span>Gemerkt (${S.saved.length})</button>
    <button data-act="reload"><span>🔄</span>Feed neu laden</button>
    <button data-act="settings"><span>⚙️</span>Einstellungen</button></div>`);
}
function answerFor(id) { return (S.profil?.antworten || []).find(a => a.id === id); }
function renderSag() {
  const list = [...S.msgs].reverse().map(m => {
    const a = answerFor(m.id);
    return `<div class="msg"><div class="me">${esc(m.text)}</div>
      <time>${new Date(m.ts).toLocaleString('de-DE', { day: 'numeric', month: 'short', hour: '2-digit', minute: '2-digit' })}${m.sent ? '' : ' · noch nicht gesendet'}</time>
      ${a ? `<div class="ans"><b>Claude:</b> ${esc(a.antwort)}</div>` : `<div class="ans">⏳ Wird morgen früh umgesetzt.</div>`}</div>`;
  }).join('');
  return page('Sag Claude', `
    <p class="hint">Was soll mehr rein, was raus, was soll anders sein? Das gilt dauerhaft. Ich setze es morgen früh um und antworte dir hier.</p>
    <textarea id="msg" placeholder="Mehr zu Breathwork und Schlaf, weniger Gadget-News. Karten gern etwas kürzer." maxlength="1500"></textarea>
    <div id="msgerr"></div>
    <button class="primary" data-act="send">Senden</button>
    ${list ? `<h3>Deine Nachrichten</h3>${list}` : ''}`);
}
const gw = x => Math.max(1, Math.min(3, Math.round(Number(x.gewicht) || 1)));
const str = x => typeof x === 'string' ? x : (x && (x.text || x.name)) || JSON.stringify(x);
function renderProfil() {
  const p = S.profil;
  if (!p) return page('Profil', `<p class="hint">Profil wird geladen …</p>`);
  const t = (p.themen || []).map(x => `<div class="topic" style="--c:${colorOf(x.name)}"><div class="row"><span>${esc(x.name)}</span>
    <span class="dots">${'●'.repeat(gw(x))}${'○'.repeat(3 - gw(x))}</span></div>
    ${x.notiz ? `<p>${esc(x.notiz)}</p>` : ''}</div>`).join('');
  const li = a => a && a.length ? `<ul>${a.map(x => `<li>${esc(str(x))}</li>`).join('')}</ul>` : '<p class="hint">Nichts.</p>';
  return page('Profil & Themen', `
    <p class="hint">So steuert sich dein Feed. Stand: ${esc(p.stand || '–')}. Ändern über „Sag Claude“.</p>
    <h3>Themen</h3>${t}
    <h3>Ausgeschlossen</h3>${li(p.ausschluss)}
    <h3>Regeln</h3>${li(p.regeln)}
    <button class="secondary" data-act="sag">Etwas ändern</button>`);
}
function renderGemerkt() {
  if (!S.saved.length) return page('Gemerkt', `<p class="hint">Noch nichts gemerkt. Tipp im Feed auf 🔖, dann landet die Karte hier.</p>`);
  return page('Gemerkt', S.saved.map((x, j) => `<button class="saved" data-open="${j}" style="--c:${colorOf(x.card.thema)}">
    <span class="em">${esc(x.card.emoji || '•')}</span><span>${esc(x.card.titel || x.card.frage)}<small>${esc(x.card.thema)} · ${esc(fmtDate(x.datum))}</small></span></button>`).join(''));
}
function renderReader() {
  const k = readerCard;
  const body = k.typ === 'video' ? cardVideo(k) : k.typ === 'quiz' ? `<h1>${esc(k.frage)}</h1><p>${esc((k.optionen || [])[k.richtig])}</p><p class="expl">${esc(k.erklaerung)}</p>` : cardNews(k);
  return `<div class="page" style="--c:${colorOf(k.thema)}"><div class="phead"><button class="iconbtn" data-act="gemerkt" aria-label="Zurück">‹</button><h2>${esc(k.thema)}</h2></div>
    <div class="pbody card" style="position:static;animation:none">${body}
    <button class="secondary" data-act="unsave">Aus Sammlung entfernen</button></div></div>`;
}
function renderSettings() {
  return page('Einstellungen', `
    <h3>Zugang</h3>
    <p class="hint">Dein Feed liegt in einem privaten GitHub-Repo. Die App braucht dafür einmal einen Schlüssel (Token), der nur dieses eine Repo lesen und beschreiben darf.</p>
    <input type="password" id="tok" placeholder="github_pat_…" value="${esc(S.token)}" autocomplete="off" autocapitalize="off" spellcheck="false">
    <div id="tokmsg"></div>
    <button class="primary" data-act="savetok">Speichern & testen</button>
    <h3>So bekommst du den Token</h3>
    <ol class="steps">
      <li>Öffne <a href="https://github.com/settings/personal-access-tokens/new" target="_blank" rel="noopener">github.com/settings/personal-access-tokens/new</a> (eingeloggt als jotscher30-design).</li>
      <li><b>Token name:</b> Upgrade App · <b>Expiration:</b> 1 Jahr (Custom).</li>
      <li><b>Repository access:</b> Only select repositories → <b>upgrade-daten</b>.</li>
      <li><b>Permissions → Repository permissions → Contents:</b> Read and write. Sonst nichts.</li>
      <li><b>Generate token</b>, kopieren, hier einfügen.</li>
    </ol>
    <p class="hint">Wichtig am iPhone: Die Home-Bildschirm-App hat einen eigenen Speicher. Füge den Token in der installierten App ein, nicht nur in Safari.</p>
    <h3>Info</h3><p class="hint">Upgrade ${VERSION} · Daten: ${REPO}</p>`);
}

/* ---------- Events ---------- */
function bind() {
  document.querySelectorAll('[data-act]').forEach(b => b.addEventListener('click', e => { e.stopPropagation(); act(b.dataset.act); }));
  document.querySelectorAll('[data-react]').forEach(b => b.addEventListener('click', e => {
    e.stopPropagation(); setReact(cards()[idx()], b.dataset.react);
  }));
  document.querySelectorAll('[data-quiz]').forEach(b => b.addEventListener('click', e => {
    e.stopPropagation(); const k = cards()[idx()];
    S.quiz[k.id] = Number(b.dataset.quiz); save('quiz'); render();
  }));
  document.querySelectorAll('[data-seek]').forEach(b => b.addEventListener('click', e => { e.stopPropagation(); playVideo(Number(b.dataset.seek)); }));
  document.querySelectorAll('[data-open]').forEach(b => b.addEventListener('click', () => {
    readerCard = S.saved[Number(b.dataset.open)].card; view = 'reader'; render();
  }));
  const card = $('#card');
  if (card && view === 'feed') {
    card.addEventListener('click', e => {
      if (e.target.closest('a,button,iframe,textarea,input,.video')) return;
      if (window.getSelection && String(window.getSelection())) return;
      const x = e.clientX / window.innerWidth;
      if (x < 0.28) prev(); else if (x > 0.72) next();
    });
  }
}
let tx = null, ty = null;
document.addEventListener('touchstart', e => {
  if (view !== 'feed' || e.target.closest('.video,textarea,input')) { tx = null; return; }
  tx = e.touches[0].clientX; ty = e.touches[0].clientY;
}, { passive: true });
document.addEventListener('touchend', e => {
  if (tx == null) return;
  const dx = e.changedTouches[0].clientX - tx, dy = e.changedTouches[0].clientY - ty;
  tx = null;
  if (Math.abs(dx) > 60 && Math.abs(dx) > Math.abs(dy) * 1.5) dx < 0 ? next() : prev();
}, { passive: true });
document.addEventListener('keydown', e => {
  if (view !== 'feed' || e.target.closest('textarea,input')) return;
  if (e.key === 'ArrowRight' || e.key === ' ') { e.preventDefault(); next(); }
  if (e.key === 'ArrowLeft') prev();
});

async function act(a) {
  if (a === 'next') next();
  else if (a === 'prev') prev();
  else if (a === 'menu') { view = 'menu'; render(); }
  else if (a === 'back' || a === 'feed') { view = 'feed'; render(); }
  else if (a === 'sag') { view = 'sag'; render(); loadRemote(); }
  else if (a === 'profil') { view = 'profil'; render(); loadRemote(); }
  else if (a === 'gemerkt') { view = 'gemerkt'; render(); }
  else if (a === 'settings') { view = 'settings'; render(); }
  else if (a === 'restart') setIdx(0);
  else if (a === 'more') { const m = $('#more'); if (m) { m.hidden = !m.hidden; } }
  else if (a === 'play') playVideo();
  else if (a === 'unsave') {
    S.saved = S.saved.filter(x => x.card.id !== readerCard.id);
    const st = { ...reactState(readerCard.id), save: false }; S.react[readerCard.id] = st;
    S.pend.reactions[readerCard.id] = { title: readerCard.titel || readerCard.frage, topic: readerCard.thema, r: st.r || 'none', save: false };
    save('saved', 'react', 'pend'); view = 'gemerkt'; render();
  }
  else if (a === 'reload') { toast('Lade …'); view = 'feed'; await loadRemote(); render(); toast(loadError || 'Aktuell'); }
  else if (a === 'send') {
    const ta = $('#msg'), text = ta.value.trim();
    if (!text) { $('#msgerr').innerHTML = '<div class="err">Schreib erst, was du ändern willst.</div>'; return; }
    S.msgs.push({ id: 'm' + Date.now().toString(36), ts: new Date().toISOString(), text, sent: false });
    save('msgs'); render();
    const ok = await sync();
    toast(ok ? 'Gesendet. Ich setze es morgen früh um.' : 'Gespeichert, wird gesendet, sobald du online bist.');
    render();
  }
  else if (a === 'savetok') {
    const v = $('#tok').value.trim();
    const box = $('#tokmsg');
    if (!/^(github_pat_|ghp_)[A-Za-z0-9_]{20,}$/.test(v)) { box.innerHTML = '<div class="err">Das sieht nicht wie ein GitHub-Token aus (beginnt mit github_pat_).</div>'; return; }
    S.token = v; save('token');
    box.innerHTML = '<div class="hint">Teste …</div>';
    try {
      await ghGet('profil.json');
      box.innerHTML = '<div class="okmsg">Verbunden. Dein Feed wird geladen.</div>';
      await loadRemote(); sync();
      setTimeout(() => { view = 'feed'; render(); }, 900);
    } catch (e) { box.innerHTML = `<div class="err">${esc(e.message)}</div>`; }
  }
}

/* ---------- Start ---------- */
render();
loadRemote().then(() => sync());
if ('serviceWorker' in navigator) navigator.serviceWorker.register('sw.js').catch(() => {});
