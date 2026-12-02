// Bitigapp ortak kitap listesi.
// Uygulama bir kitabı kaydettiğinde yalnızca künye bilgilerini (ISBN, başlık, yazar,
// çevirmen, yayınevi, yıl, sayfa, tür, kapak adresi) buraya gönderir. Okuma durumu,
// puan, notlar, ödünç bilgisi gibi kişisel alanlar ve kimin gönderdiği asla tutulmaz.
// Barkod okutulduğunda ve adla arandığında uygulama önce burada arar.
//
// GET  /book?isbn=978...   -> {ok, found, book}
// POST /book  {isbn, title, ...} -> a book saved to someone's library (saves + 1)
// GET  /search?q=dorian gray -> {ok, books: [...]} most saved / picked first
// POST /pick  {isbn, title, ...} -> a search result someone opened or picked (picks + 1);
//                                   unknown books join the list so the next search finds them here
// POST /read {image: base64 jpeg, genres: [...]} -> {ok, info} the title/author/... read from a cover photo
//      by a vision model running on Cloudflare (Workers AI). The photo is not stored anywhere.
//      Limits: READ_DAY per day for everyone together, READ_IP per day per connection (IP kept only as a daily hash).
// GET  /cover?isbn=978...  -> the shared cover image from R2 via the edge cache (404 if none); &check=1 -> {ok, exists}
// POST /cover {isbn, mime, data(base64)} -> a cover a user chose to share; the first one stays
// GET  /desc?isbn=978...&t=başlık&a=yazar -> {ok, d, src} the book's back-cover text. Looked up once (Google Books,
//      Turkish edition first), then kept here so every reader gets it instantly. Empty results are retried after a week.
// Var olan bir kaydın dolu alanları değiştirilmez, yalnızca boş alanları doldurulur.

const ALLOWED = ['https://bitigapp.com', 'https://www.bitigapp.com', 'https://yazgiminerva.github.io'];

function cors(req) {
  const o = req.headers.get('Origin') || '';
  return {
    'Access-Control-Allow-Origin': ALLOWED.includes(o) ? o : ALLOWED[0],
    'Access-Control-Allow-Methods': 'GET, POST, OPTIONS',
    'Access-Control-Allow-Headers': 'Content-Type, Authorization',
    'Access-Control-Max-Age': '86400',
    'Vary': 'Origin',
  };
}
const json = (req, body, extra = {}) =>
  new Response(JSON.stringify(body), {headers: {...cors(req), 'Content-Type': 'application/json; charset=utf-8', ...extra}});

// ISBN-13 (978/979) ya da ISBN-10, sağlama basamağıyla birlikte doğrulanır
function normIsbn(v) {
  const s = String(v || '').replace(/[^0-9Xx]/g, '').toUpperCase();
  if (/^97[89]\d{10}$/.test(s)) {
    let sum = 0;
    for (let i = 0; i < 12; i++) sum += +s[i] * (i % 2 ? 3 : 1);
    return (10 - (sum % 10)) % 10 === +s[12] ? s : null;
  }
  if (/^\d{9}[\dX]$/.test(s)) {
    let sum = 0;
    for (let i = 0; i < 10; i++) sum += (s[i] === 'X' ? 10 : +s[i]) * (10 - i);
    if (sum % 11) return null;
    // ISBN-10'u 978'li ISBN-13'e çevir, tek bir anahtar kullanalım
    const b = '978' + s.slice(0, 9);
    let t = 0;
    for (let i = 0; i < 12; i++) t += +b[i] * (i % 2 ? 3 : 1);
    return b + ((10 - (t % 10)) % 10);
  }
  return null;
}
const clean = (v, max) => typeof v === 'string' ? v.replace(/[\u0000-\u001f<>]/g, ' ').replace(/\s+/g, ' ').trim().slice(0, max) : '';
const int = (v, lo, hi) => { const n = parseInt(v, 10); return Number.isFinite(n) && n >= lo && n <= hi ? n : null; };
// arama anahtarı: küçük harf, Türkçe harfler sadeleşir (ı→i, ş→s ...), noktalama boşluk olur
const norm = s => String(s || '').toLocaleLowerCase('tr').replace(/ı/g, 'i').normalize('NFD').replace(/[̀-ͯ]/g, '').replace(/[^\p{L}\p{N}]+/gu, ' ').trim();
const skOf = r => ' ' + norm([r.title, r.author, r.translator, r.publisher].join(' ')) + ' ';
const COLS = 'isbn, title, author, translator, publisher, year, pages, genre, cover, saves, picks';
const READ_MODEL = '@cf/google/gemma-4-26b-a4b-it', READ_DAY = 1000, READ_IP = 30;

export default {
  async fetch(req, env) {
    try { return await handle(req, env); }
    catch (e) { return json(req, {ok: false, error: 'Aracıda hata', detail: String(e && e.message || e)}); }
  },
};

function readRec(b) {
  const isbn = normIsbn(b && b.isbn);
  const title = clean(b && b.title, 300);
  if (!isbn || !title) return null;
  const cover = clean(b.cover, 500);
  const rec = {
    isbn, title, author: clean(b.author, 200), translator: clean(b.translator, 200), publisher: clean(b.publisher, 200),
    genre: clean(b.genre, 60), cover: /^https:\/\//.test(cover) ? cover : '',
    year: int(b.year, 1450, 2100), pages: int(b.pages, 1, 20000),
  };
  rec.sk = skOf(rec);
  return rec;
}
async function readBody(req) {
  const raw = await req.text();
  if (raw.length > 4000) return {err: 'Çok büyük'};
  try { return {b: JSON.parse(raw)}; } catch (e) { return {err: 'Geçersiz veri'}; }
}
// Yeni kayıt ekle; varsa yalnızca boş alanları doldur ve sayacı artır
function upsert(env, rec, kind) {
  const now = new Date().toISOString();
  const s0 = kind === 'save' ? 1 : 0, p0 = kind === 'pick' ? 1 : 0;
  return env.DB.prepare(`INSERT INTO books (isbn, title, author, translator, publisher, year, pages, genre, cover, saves, picks, sk, created_at, updated_at)
      VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9, ?11, ?12, ?13, ?10, ?10)
      ON CONFLICT(isbn) DO UPDATE SET
        author = CASE WHEN IFNULL(author, '') = '' THEN excluded.author ELSE author END,
        translator = CASE WHEN IFNULL(translator, '') = '' THEN excluded.translator ELSE translator END,
        publisher = CASE WHEN IFNULL(publisher, '') = '' THEN excluded.publisher ELSE publisher END,
        genre = CASE WHEN IFNULL(genre, '') = '' THEN excluded.genre ELSE genre END,
        cover = CASE WHEN IFNULL(cover, '') = '' THEN excluded.cover ELSE cover END,
        year = IFNULL(year, excluded.year),
        pages = IFNULL(pages, excluded.pages),
        saves = saves + ?11,
        picks = picks + ?12,
        sk = '',
        updated_at = ?10`)
    .bind(rec.isbn, rec.title, rec.author, rec.translator, rec.publisher, rec.year, rec.pages, rec.genre, rec.cover, now, s0, p0, rec.sk).run();
}
// eski ya da güncellenmiş kayıtların arama anahtarını doldur
async function fillKeys(env) {
  const {results} = await env.DB.prepare("SELECT isbn, title, author, translator, publisher FROM books WHERE sk = '' LIMIT 400").all();
  if (!results || !results.length) return;
  await env.DB.batch(results.map(r => env.DB.prepare('UPDATE books SET sk = ? WHERE isbn = ?').bind(skOf(r), r.isbn)));
}

async function search(req, env, url) {
  const q = norm(url.searchParams.get('q')).slice(0, 100);
  const words = [...new Set(q.split(' ').filter(w => w.length >= 2))].slice(0, 6);
  const isbn = normIsbn(q.replace(/ /g, ''));
  if (!words.length && !isbn) return json(req, {ok: true, books: []});
  await fillKeys(env);
  let rows;
  if (isbn) rows = (await env.DB.prepare(`SELECT ${COLS} FROM books WHERE isbn = ?`).bind(isbn).all()).results || [];
  else {
    const where = words.map((_, i) => `sk LIKE ?${i + 1}`).join(' AND ');
    rows = (await env.DB.prepare(`SELECT ${COLS} FROM books WHERE ${where} ORDER BY (saves * 3 + picks) DESC LIMIT 60`)
      .bind(...words.map(w => '%' + w + '%')).all()).results || [];
  }
  // başlığında geçenler önce, sonra en çok kaydedilen ve açılanlar
  const score = r => { const t = ' ' + norm(r.title) + ' '; return words.filter(w => t.includes(w)).length * 1000 + (r.saves || 0) * 3 + (r.picks || 0); };
  rows.sort((a, b) => score(b) - score(a));
  return json(req, {ok: true, books: rows.slice(0, 30)}, {'Cache-Control': 'no-store'});
}

async function sha(t) { const d = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(t)); return [...new Uint8Array(d)].slice(0, 12).map(b => b.toString(16).padStart(2, '0')).join(''); }
// count one read; false if today's shared or per-connection limit is used up
async function takeRead(req, env) {
  const day = new Date().toISOString().slice(0, 10), ip = req.headers.get('CF-Connecting-IP') || 'x';
  const k = 'ip:' + await sha(day + '|' + ip + '|bitigapp');
  const rows = (await env.DB.prepare('SELECT k, n FROM ailimit WHERE day = ? AND k IN (?, ?)').bind(day, 'all', k).all()).results || [];
  const n = key => (rows.find(r => r.k === key) || {n: 0}).n;
  if (n('all') >= READ_DAY) return {ok: false, why: 'day'};
  if (n(k) >= READ_IP) return {ok: false, why: 'ip'};
  const up = 'INSERT INTO ailimit (day, k, n) VALUES (?, ?, 1) ON CONFLICT(day, k) DO UPDATE SET n = n + 1';
  await env.DB.batch([env.DB.prepare(up).bind(day, 'all'), env.DB.prepare(up).bind(day, k), env.DB.prepare('DELETE FROM ailimit WHERE day < ?').bind(day)]);
  return {ok: true, left: READ_DAY - n('all') - 1};
}
function readPrompt(genres) {
  const g = (Array.isArray(genres) ? genres : []).filter(x => typeof x === 'string').map(x => clean(x, 30)).filter(Boolean).slice(0, 40);
  return `Bu fotoğraf bir kitaba ait (çoğunlukla ön kapak; arka kapak ya da kitap sırtı da olabilir). Kitabın bilgilerini fotoğrafta YAZANLARA göre çıkar.
Kurallar:
- Başlık ve yazar adını Türkçe yazım kurallarına uygun, normal büyük-küçük harfle yaz; kapakta hepsi büyük harfle yazsa bile ("KÜRK MANTOLU MADONNA" -> "Kürk Mantolu Madonna").
- Fotoğrafta görmediğin alanları null bırak, asla uydurma. Çeviri kitapsa ve çevirmen görünüyorsa "translator" alanına yaz.
${g.length ? `- "genre": kitabı tanıyorsan ya da kapaktan anlaşılıyorsa şu listeden TAM OLARAK birini yaz: ${g.join(', ')}. Emin değilsen null.\n` : ''}- "box_2d": fotoğraftaki kitabın (kapağın) sınırları, [ymin, xmin, ymax, xmax] biçiminde, 0-1000 aralığına ölçeklenmiş tam sayılar. Kitap seçilemiyorsa null.
- "isbn" yalnızca fotoğrafta yazıyorsa, sadece rakamlarla.
Yalnızca tek bir JSON nesnesi döndür, başka hiçbir şey yazma:
{"title":"...","author":"...","translator":null,"publisher":"...","isbn":null,"genre":null,"year":null,"box_2d":[60,180,940,820]}`;
}
async function readCoverAI(req, env) {
  const raw = await req.text();
  if (raw.length > 1600000) return json(req, {ok: false, error: 'Fotoğraf çok büyük'});
  let b; try { b = JSON.parse(raw); } catch (e) { return json(req, {ok: false, error: 'Geçersiz veri'}); }
  const data = typeof (b && b.image) === 'string' ? b.image : '';
  if (data.length < 2000 || !/^[A-Za-z0-9+/]+={0,2}$/.test(data)) return json(req, {ok: false, error: 'Geçersiz fotoğraf'});
  const head = atob(data.slice(0, 16));
  if (!(head.charCodeAt(0) === 0xFF && head.charCodeAt(1) === 0xD8)) return json(req, {ok: false, error: 'Fotoğraf JPEG olmalı'});
  if (!env.AI) return json(req, {ok: false, error: 'Kapak okuma şu an kapalı'});
  const t = await takeRead(req, env);
  if (!t.ok) return json(req, {ok: false, limit: t.why, error: t.why === 'day' ? 'Bugünlük kapak okuma hakkı doldu' : 'Bugün bu bağlantıdan çok fazla kapak okundu'});
  // the model "thinks" before answering unless told not to; ask for the answer only (fall back to a longer budget)
  const messages = [{role: 'user', content: [{type: 'text', text: readPrompt(b.genres)}, {type: 'image_url', image_url: {url: 'data:image/jpeg;base64,' + data}}]}];
  const textOf = o => String((o && (o.response ?? (o.choices && o.choices[0] && o.choices[0].message && o.choices[0].message.content))) || '');
  const tries = [{chat_template_kwargs: {enable_thinking: false}}, {reasoning_effort: 'none'}, {max_tokens: 1500}];
  let out = null, txt = '';
  for (let i = 0; i < tries.length && !txt.trim(); i++) {
    try { out = await env.AI.run(READ_MODEL, {messages, max_tokens: 300, temperature: 0, ...tries[i]}); txt = textOf(out); }
    catch (e) {}
  }
  let info = null;
  try { info = JSON.parse(txt); } catch (e) { const m = txt.match(/\{[\s\S]*\}/); if (m) try { info = JSON.parse(m[0]); } catch (x) {} }
  if (!info || typeof info !== 'object') return json(req, {ok: false, error: 'Kapaktaki yazılar okunamadı'});
  const pick = {};
  for (const k of ['title', 'author', 'translator', 'publisher', 'genre']) pick[k] = typeof info[k] === 'string' ? clean(info[k], 300) || null : null;
  pick.isbn = info.isbn ? String(info.isbn).replace(/[^0-9Xx]/g, '').slice(0, 13) || null : null;
  pick.year = int(info.year, 1450, 2100);
  pick.box_2d = Array.isArray(info.box_2d) && info.box_2d.length === 4 && info.box_2d.every(v => Number.isFinite(+v)) ? info.box_2d.map(v => Math.max(0, Math.min(1000, Math.round(+v)))) : null;
  return json(req, {ok: true, info: pick, left: t.left});
}

// --- back-cover texts, shared by everyone ---
const GB_KEY = 'AIzaSyD2ZTPknzPHoihZfxAgtYsvDWs_5QcBuoU', DESC_RETRY = 7 * 864e5, DESC_IP = 400;
const plain = h => String(h || '').replace(/<br\s*\/?>|<\/p>/gi, '\n').replace(/<[^>]+>/g, '')
  .replace(/&nbsp;/g, ' ').replace(/&amp;/g, '&').replace(/&quot;/g, '"').replace(/&#39;|&apos;/g, "'").replace(/&lt;/g, '<').replace(/&gt;/g, '>')
  .replace(/&#(\d+);/g, (_, n) => String.fromCharCode(+n)).replace(/[ \t]+/g, ' ').replace(/\n\s*\n+/g, '\n\n').trim();
function descKeys(url) {
  const ks = [], isbn = normIsbn(url.searchParams.get('isbn'));
  if (isbn) ks.push('i:' + isbn);
  const t = norm(clean(url.searchParams.get('t'), 200).split(':')[0]), a = norm(clean(url.searchParams.get('a'), 200).split(',')[0]).split(' ').pop() || '';
  if (t) ks.push('w:' + t + '|' + a);
  return {ks, isbn, t: clean(url.searchParams.get('t'), 200), a: clean(url.searchParams.get('a'), 200)};
}
async function descFromGoogle(isbn, t, a) {
  const tries = [];
  if (isbn) tries.push('isbn:' + isbn);
  if (t) tries.push('intitle:"' + t.split(':')[0] + '"' + (a ? ' inauthor:"' + a.split(',')[0] + '"' : ''));
  for (const q of tries) {
    try {
      const r = await fetch('https://www.googleapis.com/books/v1/volumes?maxResults=5&key=' + GB_KEY + '&q=' + encodeURIComponent(q), {headers: {Referer: 'https://bitigapp.com/'}});
      if (!r.ok) continue;
      const j = await r.json();
      const items = (j.items || []).map(i => i.volumeInfo || {}).filter(v => v.description);
      const v = items.find(x => x.language === 'tr') || items[0];
      if (v) return plain(v.description).slice(0, 4000);
    } catch (e) {}
  }
  return '';
}
async function desc(req, env, url) {
  const {ks, isbn, t, a} = descKeys(url);
  if (!ks.length) return json(req, {ok: false, error: 'ISBN ya da başlık gerekli'});
  const rows = (await env.DB.prepare(`SELECT k, d, at FROM descs WHERE k IN (${ks.map(() => '?').join(',')})`).bind(...ks).all()).results || [];
  const hit = rows.find(r => r.d) || null;
  if (hit) return json(req, {ok: true, d: hit.d, src: 'pool'}, {'Cache-Control': 'public, max-age=86400'});
  if (rows.length && rows.every(r => Date.now() - r.at < DESC_RETRY)) return json(req, {ok: true, d: '', src: 'none'});
  // only this part costs a Google query: keep it fair per connection
  const day = new Date().toISOString().slice(0, 10), ik = 'd:' + await sha(day + '|' + (req.headers.get('CF-Connecting-IP') || 'x') + '|desc');
  const used = await env.DB.prepare('SELECT n FROM ailimit WHERE day = ? AND k = ?').bind(day, ik).first();
  if (used && used.n >= DESC_IP) return json(req, {ok: false, limit: 'ip'});
  await env.DB.prepare('INSERT INTO ailimit (day, k, n) VALUES (?, ?, 1) ON CONFLICT(day, k) DO UPDATE SET n = n + 1').bind(day, ik).run();
  const d = await descFromGoogle(isbn, t, a), now = Date.now();
  const put = 'INSERT INTO descs (k, d, src, at) VALUES (?, ?, ?, ?) ON CONFLICT(k) DO UPDATE SET d = CASE WHEN excluded.d <> \'\' THEN excluded.d ELSE descs.d END, src = excluded.src, at = excluded.at';
  await env.DB.batch(ks.map(k => env.DB.prepare(put).bind(k, d, d ? 'google' : '', now)));
  return json(req, {ok: true, d, src: d ? 'google' : 'none'});
}

// --- genre of a book: Google categories of any edition first, then (only if asked) a short AI guess from a given list ---
const GENRE_AI_DAY = 2000, GENRE_IP = 300;
async function genre(req, env, url) {
  const {ks, isbn, t, a} = descKeys(url);
  if (!ks.length) return json(req, {ok: false, error: 'ISBN ya da başlık gerekli'});
  const wantAI = url.searchParams.get('ai') === '1';
  const gl = String(url.searchParams.get('gl') || '').split('|').map(x => clean(x, 30)).filter(Boolean).slice(0, 40);
  const gk = ks.map(k => 'g:' + k);
  const rows = (await env.DB.prepare(`SELECT k, d FROM descs WHERE k IN (${gk.map(() => '?').join(',')})`).bind(...gk).all()).results || [];
  let cache = {}; for (const r of rows) { try { Object.assign(cache, JSON.parse(r.d || '{}')); } catch (e) {} }
  const save = async () => { const d = JSON.stringify(cache); await env.DB.batch(gk.map(k => env.DB.prepare('INSERT INTO descs (k, d, src, at) VALUES (?, ?, ?, ?) ON CONFLICT(k) DO UPDATE SET d = excluded.d, at = excluded.at').bind(k, d, 'genre', Date.now()))); };
  const day = new Date().toISOString().slice(0, 10), ip = 'g:' + await sha(day + '|' + (req.headers.get('CF-Connecting-IP') || 'x') + '|genre');
  const bump = async k => { const u = await env.DB.prepare('SELECT n FROM ailimit WHERE day = ? AND k = ?').bind(day, k).first(); await env.DB.prepare('INSERT INTO ailimit (day, k, n) VALUES (?, ?, 1) ON CONFLICT(day, k) DO UPDATE SET n = n + 1').bind(day, k).run(); return u ? u.n : 0; };
  if (!cache.cats) {
    if (await bump(ip) >= GENRE_IP) return json(req, {ok: false, limit: 'ip'});
    const cats = new Set(), tries = [];
    if (isbn) tries.push('isbn:' + isbn);
    if (t) tries.push('intitle:"' + t.split(':')[0] + '"' + (a ? ' inauthor:"' + a.split(',')[0] + '"' : ''));
    for (const q of tries) {
      try {
        const r = await fetch('https://www.googleapis.com/books/v1/volumes?maxResults=10&key=' + GB_KEY + '&q=' + encodeURIComponent(q), {headers: {Referer: 'https://bitigapp.com/'}});
        if (r.ok) for (const it of ((await r.json()).items || [])) for (const c of ((it.volumeInfo || {}).categories || [])) cats.add(String(c).slice(0, 80));
      } catch (e) {}
      if (cats.size) break;
    }
    cache.cats = [...cats].slice(0, 8); await save();
  }
  if (wantAI && !cache.ai && gl.length && t && env.AI) {
    if (await bump('genre-ai') < GENRE_AI_DAY) {
      const prompt = `Kitap: "${t}"${a ? ' — ' + a : ''}.${cache.cats && cache.cats.length ? `\nGoogle Books kategorileri (bazen hatalı olabilir): ${cache.cats.join(', ')}.` : ''}\nBu kitabın türü aşağıdakilerden hangisi? Kitabı tanıyorsan bilgine göre seç. Yalnızca listedeki adı aynen yaz, başka hiçbir şey yazma.\n${gl.join(', ')}`;
      try {
        const out = await env.AI.run(READ_MODEL, {messages: [{role: 'user', content: prompt}], max_tokens: 20, temperature: 0, chat_template_kwargs: {enable_thinking: false}});
        const txt = String((out && (out.response ?? (out.choices && out.choices[0] && out.choices[0].message && out.choices[0].message.content))) || '').trim().replace(/[.\s"'*]+$/, '').replace(/^["'*\s]+/, '');
        const hit = gl.find(g => g.toLocaleLowerCase('tr') === txt.toLocaleLowerCase('tr')) || gl.find(g => txt.toLocaleLowerCase('tr').includes(g.toLocaleLowerCase('tr')));
        if (hit) { cache.ai = hit; await save(); }
      } catch (e) {}
    }
  }
  return json(req, {ok: true, cats: cache.cats || [], ai: cache.ai || ''}, cache.ai || (cache.cats && cache.cats.length) ? {'Cache-Control': 'public, max-age=86400'} : {});
}

// --- reports: a profile, club or chat message flagged by a user; kept for the owner to review ---
const REPORT_IP = 30, REPORT_KINDS = ['profile', 'club', 'clubmsg', 'review', 'quote', 'list'];
async function report(req, env) {
  const raw = await req.text(); if (raw.length > 4000) return json(req, {ok: false, error: 'Çok uzun'});
  let b; try { b = JSON.parse(raw); } catch (e) { return json(req, {ok: false, error: 'Geçersiz veri'}); }
  const kind = String(b.kind || ''), target = clean(b.target, 200), reason = clean(b.reason, 60), note = clean(b.note, 400), by = clean(b.by, 64);
  if (!REPORT_KINDS.includes(kind) || !target || !reason) return json(req, {ok: false, error: 'Eksik bilgi'});
  const day = new Date().toISOString().slice(0, 10), ip = await sha(day + '|' + (req.headers.get('CF-Connecting-IP') || 'x') + '|report');
  const u = await env.DB.prepare('SELECT n FROM ailimit WHERE day = ? AND k = ?').bind(day, 'r:' + ip).first();
  if (u && u.n >= REPORT_IP) return json(req, {ok: false, error: 'Bugün çok fazla bildirim gönderdin'});
  await env.DB.batch([
    env.DB.prepare('INSERT INTO ailimit (day, k, n) VALUES (?, ?, 1) ON CONFLICT(day, k) DO UPDATE SET n = n + 1').bind(day, 'r:' + ip),
    env.DB.prepare('INSERT INTO reports (at, kind, target, reason, note, by, ip) VALUES (?, ?, ?, ?, ?, ?, ?)').bind(Date.now(), kind, target, reason, note, by, ip.slice(0, 16))]);
  return json(req, {ok: true});
}

// --- signed-in user from a Firebase ID token (RS256, Google's public keys) ---
const FB_PROJECT = 'kitapligim-80e6a';
let jwkCache = {at: 0, keys: null};
const b64u = s => Uint8Array.from(atob(s.replace(/-/g, '+').replace(/_/g, '/') + '==='.slice((s.length + 3) % 4)), c => c.charCodeAt(0));
async function fbUser(req) {
  const h = req.headers.get('Authorization') || '', tok = h.startsWith('Bearer ') ? h.slice(7) : '';
  const parts = tok.split('.'); if (parts.length !== 3) return null;
  try {
    const head = JSON.parse(new TextDecoder().decode(b64u(parts[0]))), body = JSON.parse(new TextDecoder().decode(b64u(parts[1])));
    if (head.alg !== 'RS256' || body.aud !== FB_PROJECT || body.iss !== 'https://securetoken.google.com/' + FB_PROJECT) return null;
    const now = Date.now() / 1000; if (!(body.exp > now) || !(body.iat < now + 300) || !body.sub || body.email_verified !== true) return null;
    if (!jwkCache.keys || Date.now() - jwkCache.at > 3600e3) {
      const r = await fetch('https://www.googleapis.com/service_accounts/v1/jwk/securetoken@system.gserviceaccount.com');
      jwkCache = {at: Date.now(), keys: (await r.json()).keys || []};
    }
    const jwk = jwkCache.keys.find(k => k.kid === head.kid); if (!jwk) return null;
    const key = await crypto.subtle.importKey('jwk', jwk, {name: 'RSASSA-PKCS1-v1_5', hash: 'SHA-256'}, false, ['verify']);
    const ok = await crypto.subtle.verify('RSASSA-PKCS1-v1_5', key, b64u(parts[2]), new TextEncoder().encode(parts[0] + '.' + parts[1]));
    return ok ? {uid: body.sub} : null;
  } catch (e) { return null; }
}

// --- public reader content: reviews (one per book per person), quotes, lists; helpful votes / likes ---
const UGC_DAY = 200, UGC_ROW = 'id, kind, uid, work, isbn, title, author, cover, rating, page, spoiler, name, body, items, who, votes, at, up';
const ugcOut = r => { let who = {}, items = []; try { who = JSON.parse(r.who || '{}'); } catch (e) {} try { items = r.items ? JSON.parse(r.items) : []; } catch (e) {} return {...r, who, items}; };
const okCover = u => typeof u === 'string' && /^https:\/\/[^\s"'<>]{1,400}$/.test(u) ? u : '';
async function ugcGet(req, env, url) {
  const q = url.searchParams, rows = sql => env.DB.prepare(sql);
  const mine = q.get('me') || '';
  let list = [];
  if (url.pathname === '/ugc/book') {
    const work = clean(q.get('work'), 200); if (!work) return json(req, {ok: false});
    const [rv, qt] = await Promise.all([
      rows(`SELECT ${UGC_ROW} FROM ugc WHERE kind = 'review' AND work = ? ORDER BY votes DESC, at DESC LIMIT 40`).bind(work).all(),
      rows(`SELECT ${UGC_ROW} FROM ugc WHERE kind = 'quote' AND work = ? ORDER BY votes DESC, at DESC LIMIT 40`).bind(work).all()]);
    list = [...rv.results, ...qt.results];
  } else if (url.pathname === '/ugc/user') {
    const uid = clean(q.get('uid'), 64); if (!uid) return json(req, {ok: false});
    list = (await rows(`SELECT ${UGC_ROW} FROM ugc WHERE uid = ? ORDER BY at DESC LIMIT 120`).bind(uid).all()).results;
  } else if (url.pathname === '/ugc/feed') {
    const uids = String(q.get('uids') || '').split(',').map(x => clean(x, 64)).filter(Boolean).slice(0, 80);
    const since = +q.get('since') || 0; if (!uids.length) return json(req, {ok: true, items: []});
    list = (await rows(`SELECT ${UGC_ROW} FROM ugc WHERE uid IN (${uids.map(() => '?').join(',')}) AND at > ? ORDER BY at DESC LIMIT 120`).bind(...uids, since).all()).results;
  } else if (url.pathname === '/ugc/lists') {
    list = (await rows(`SELECT ${UGC_ROW} FROM ugc WHERE kind = 'list' ORDER BY votes DESC, up DESC LIMIT 40`).all()).results;
  } else if (url.pathname === '/ugc/item') {
    const id = +q.get('id'); list = (await rows(`SELECT ${UGC_ROW} FROM ugc WHERE id = ?`).bind(id).all()).results;
  } else return json(req, {ok: false, error: 'Bilinmeyen istek'});
  let voted = [];
  if (mine && list.length) voted = (await rows(`SELECT id FROM ugc_vote WHERE uid = ? AND id IN (${list.map(() => '?').join(',')})`).bind(clean(mine, 64), ...list.map(r => r.id)).all()).results.map(r => r.id);
  return json(req, {ok: true, items: list.map(ugcOut), voted});
}
async function ugcPost(req, env) {
  const u = await fbUser(req); if (!u) return json(req, {ok: false, error: 'Oturum doğrulanamadı', auth: false});
  const raw = await req.text(); if (raw.length > 30000) return json(req, {ok: false, error: 'Çok uzun'});
  let b; try { b = JSON.parse(raw); } catch (e) { return json(req, {ok: false, error: 'Geçersiz veri'}); }
  const day = new Date().toISOString().slice(0, 10), lk = 'u:' + u.uid;
  const used = await env.DB.prepare('SELECT n FROM ailimit WHERE day = ? AND k = ?').bind(day, lk).first();
  if (used && used.n >= UGC_DAY) return json(req, {ok: false, error: 'Bugünlük sınıra ulaştın'});
  await env.DB.prepare('INSERT INTO ailimit (day, k, n) VALUES (?, ?, 1) ON CONFLICT(day, k) DO UPDATE SET n = n + 1').bind(day, lk).run();
  const who = JSON.stringify({name: clean(b.who && b.who.name, 30), user: clean(b.who && b.who.user, 24), av: b.who && typeof b.who.av === 'object' ? b.who.av : null}).slice(0, 1500);
  const now = Date.now(), op = String(b.op || '');
  const book = {work: clean(b.work, 200), isbn: clean(b.isbn, 20).replace(/[^0-9Xx]/g, ''), title: clean(b.title, 200), author: clean(b.author, 200), cover: okCover(b.cover)};
  if (op === 'review') {
    const body = String(b.body || '').replace(/\u0000/g, '').trim().slice(0, 3000), rating = Math.max(0, Math.min(5, Math.round(+b.rating || 0)));
    if (!book.work || !book.title || (!body && !rating)) return json(req, {ok: false, error: 'Eksik bilgi'});
    await env.DB.prepare(`INSERT INTO ugc (kind, uid, work, isbn, title, author, cover, rating, spoiler, body, who, at, up) VALUES ('review', ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
      ON CONFLICT(uid, work) WHERE kind = 'review' DO UPDATE SET rating = excluded.rating, spoiler = excluded.spoiler, body = excluded.body, who = excluded.who, cover = excluded.cover, up = excluded.up`)
      .bind(u.uid, book.work, book.isbn, book.title, book.author, book.cover, rating, b.spoiler ? 1 : 0, body, who, now, now).run();
    return json(req, {ok: true});
  }
  if (op === 'quote') {
    const body = String(b.body || '').replace(/\u0000/g, '').trim().slice(0, 600), page = Math.max(0, Math.min(5000, Math.round(+b.page || 0)));
    if (!book.work || !book.title || body.length < 2) return json(req, {ok: false, error: 'Eksik bilgi'});
    const r = await env.DB.prepare(`INSERT INTO ugc (kind, uid, work, isbn, title, author, cover, page, body, who, at, up) VALUES ('quote', ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`)
      .bind(u.uid, book.work, book.isbn, book.title, book.author, book.cover, page, body, who, now, now).run();
    return json(req, {ok: true, id: r.meta && r.meta.last_row_id});
  }
  if (op === 'list') {
    const name = clean(b.name, 60), body = String(b.body || '').replace(/\u0000/g, '').trim().slice(0, 280);
    const items = (Array.isArray(b.items) ? b.items : []).slice(0, 60).map(x => ({title: clean(x && x.title, 200), author: clean(x && x.author, 200), cover: okCover(x && x.cover), isbn: clean(x && x.isbn, 20)})).filter(x => x.title);
    if (!name) return json(req, {ok: false, error: 'Listenin adı gerekli'});
    const id = +b.id || 0;
    if (id) {
      const r = await env.DB.prepare(`UPDATE ugc SET name = ?, body = ?, items = ?, who = ?, up = ? WHERE id = ? AND uid = ? AND kind = 'list'`).bind(name, body, JSON.stringify(items), who, now, id, u.uid).run();
      return json(req, {ok: !!(r.meta && r.meta.changes), id});
    }
    const cnt = await env.DB.prepare(`SELECT COUNT(*) AS n FROM ugc WHERE uid = ? AND kind = 'list'`).bind(u.uid).first();
    if (cnt && cnt.n >= 50) return json(req, {ok: false, error: 'En fazla 50 liste'});
    const r = await env.DB.prepare(`INSERT INTO ugc (kind, uid, name, body, items, who, at, up) VALUES ('list', ?, ?, ?, ?, ?, ?, ?)`).bind(u.uid, name, body, JSON.stringify(items), who, now, now).run();
    return json(req, {ok: true, id: r.meta && r.meta.last_row_id});
  }
  if (op === 'del') {
    const id = +b.id || 0;
    await env.DB.batch([env.DB.prepare('DELETE FROM ugc WHERE id = ? AND uid = ?').bind(id, u.uid), env.DB.prepare('DELETE FROM ugc_vote WHERE id = ? AND NOT EXISTS (SELECT 1 FROM ugc WHERE id = ?)').bind(id, id)]);
    return json(req, {ok: true});
  }
  if (op === 'vote' || op === 'unvote') {
    const id = +b.id || 0, it = await env.DB.prepare('SELECT uid FROM ugc WHERE id = ?').bind(id).first();
    if (!it || it.uid === u.uid) return json(req, {ok: false});
    if (op === 'vote') {
      const r = await env.DB.prepare('INSERT OR IGNORE INTO ugc_vote (id, uid, at) VALUES (?, ?, ?)').bind(id, u.uid, now).run();
      if (r.meta && r.meta.changes) await env.DB.prepare('UPDATE ugc SET votes = votes + 1 WHERE id = ?').bind(id).run();
    } else {
      const r = await env.DB.prepare('DELETE FROM ugc_vote WHERE id = ? AND uid = ?').bind(id, u.uid).run();
      if (r.meta && r.meta.changes) await env.DB.prepare('UPDATE ugc SET votes = MAX(0, votes - 1) WHERE id = ?').bind(id).run();
    }
    return json(req, {ok: true});
  }
  if (op === 'wipe') { // account deleted: remove everything this person wrote
    await env.DB.batch([env.DB.prepare('DELETE FROM ugc_vote WHERE uid = ?').bind(u.uid), env.DB.prepare('DELETE FROM ugc_vote WHERE id IN (SELECT id FROM ugc WHERE uid = ?)').bind(u.uid), env.DB.prepare('DELETE FROM ugc WHERE uid = ?').bind(u.uid)]);
    return json(req, {ok: true});
  }
  return json(req, {ok: false, error: 'Bilinmeyen işlem'});
}

// --- cover image pass-through so the app can read a cover's colours (for book spines); only images, small, cached at the edge ---
const PX_IP = 1500, PX_MAX = 1500000;
async function px(req, env, url) {
  let u; try { u = new URL(url.searchParams.get('u') || ''); } catch (e) { return new Response('Geçersiz', {status: 400, headers: cors(req)}); }
  if (u.protocol !== 'https:' || /^(localhost|127\.|10\.|192\.168\.|169\.254\.|\[)/.test(u.hostname) || !u.hostname.includes('.')) return new Response('Geçersiz', {status: 400, headers: cors(req)});
  const cache = caches.default, ck = new Request(url.origin + '/px?u=' + encodeURIComponent(u.href));
  const hit = await cache.match(ck); if (hit) { const h = new Headers(hit.headers); for (const [x, y] of Object.entries(cors(req))) h.set(x, y); return new Response(hit.body, {headers: h}); }
  const day = new Date().toISOString().slice(0, 10), k = 'p:' + await sha(day + '|' + (req.headers.get('CF-Connecting-IP') || 'x') + '|px');
  const used = await env.DB.prepare('SELECT n FROM ailimit WHERE day = ? AND k = ?').bind(day, k).first();
  if (used && used.n >= PX_IP) return new Response('Sınır', {status: 429, headers: cors(req)});
  await env.DB.prepare('INSERT INTO ailimit (day, k, n) VALUES (?, ?, 1) ON CONFLICT(day, k) DO UPDATE SET n = n + 1').bind(day, k).run();
  let r; try { r = await fetch(u.href, {headers: {Referer: 'https://bitigapp.com/', 'User-Agent': 'Bitigapp/1.0'}, redirect: 'follow'}); } catch (e) { return new Response('Ulaşılamadı', {status: 502, headers: cors(req)}); }
  const type = (r.headers.get('Content-Type') || '').split(';')[0].trim();
  if (!r.ok || !/^image\/(jpeg|png|webp|gif)$/.test(type)) return new Response('Resim değil', {status: 415, headers: cors(req)});
  const buf = await r.arrayBuffer(); if (buf.byteLength > PX_MAX) return new Response('Çok büyük', {status: 413, headers: cors(req)});
  const res = new Response(buf, {headers: {...cors(req), 'Content-Type': type, 'Cache-Control': 'public, max-age=2592000'}});
  try { await cache.put(ck, res.clone()); } catch (e) {}
  return res;
}

async function handle(req, env) {
  if (req.method === 'OPTIONS') return new Response(null, {headers: cors(req)});
  const url = new URL(req.url);
  if (url.searchParams.get('ping')) return json(req, {ok: true, version: 21, r2: !!env.COVERS});
  // writes only from the app's own page
  if (req.method === 'POST' && !ALLOWED.includes(req.headers.get('Origin') || '')) return json(req, {ok: false, error: 'İzin yok'});
  if (url.pathname === '/cover') return cover(req, env, url);
  if (url.pathname === '/px' && req.method === 'GET') return px(req, env, url);
  if (url.pathname === '/search' && req.method === 'GET') return search(req, env, url);
  if (url.pathname === '/desc' && req.method === 'GET') return desc(req, env, url);
  if (url.pathname === '/genre' && req.method === 'GET') return genre(req, env, url);
  if (url.pathname === '/report' && req.method === 'POST') return report(req, env);
  if (url.pathname.startsWith('/ugc/') && req.method === 'GET') return ugcGet(req, env, url);
  if (url.pathname === '/ugc' && req.method === 'POST') return ugcPost(req, env);
  if (url.pathname === '/read' && req.method === 'POST') return readCoverAI(req, env);
  if (url.pathname === '/pick' && req.method === 'POST') {
    const {b, err} = await readBody(req); if (err) return json(req, {ok: false, error: err});
    const rec = readRec(b); if (!rec) return json(req, {ok: false, error: 'ISBN ve başlık gerekli'});
    await upsert(env, rec, 'pick');
    return json(req, {ok: true, isbn: rec.isbn});
  }
  if (url.pathname !== '/book') return json(req, {ok: false, error: 'Bilinmeyen adres'});

  if (req.method === 'GET') {
    const isbn = normIsbn(url.searchParams.get('isbn'));
    if (!isbn) return json(req, {ok: false, error: 'Geçersiz ISBN'});
    const row = await env.DB.prepare('SELECT isbn, title, author, translator, publisher, year, pages, genre, cover FROM books WHERE isbn = ?').bind(isbn).first();
    const pc = await coverExists(env, isbn);
    const poolUrl = pc ? `${url.origin}/cover?isbn=${isbn}` : '';
    if (row && poolUrl && !row.cover) row.cover = poolUrl;
    return json(req, {ok: true, found: !!row, book: row || null, poolCover: poolUrl});
  }

  if (req.method === 'POST') {
    const {b, err} = await readBody(req); if (err) return json(req, {ok: false, error: err});
    const rec = readRec(b); if (!rec) return json(req, {ok: false, error: 'ISBN ve başlık gerekli'});
    const r = await upsert(env, rec, 'save');
    return json(req, {ok: true, isbn: rec.isbn, changes: r.meta && r.meta.changes});
  }
  return json(req, {ok: false, error: 'Desteklenmeyen istek'});
}

// --- shared cover photos: kept in R2 (file storage), served through Cloudflare's edge cache ---
// Safety brakes so the free allowance is never exceeded: the bucket is private (only this Worker reaches it),
// at most COVER_DAY new covers per day, and no new uploads once COVER_MAX bytes are stored.
const COVER_MAX = 8e9, COVER_DAY = 5000, COVER_TTL = 2592000;
const coverKey = isbn => 'p/' + isbn + '.jpg';
function b64bytes(data) { const bin = atob(data), bytes = new Uint8Array(bin.length); for (let i = 0; i < bin.length; i++) bytes[i] = bin.charCodeAt(i); return bytes; }
async function coverExists(env, isbn) {
  return !!(await env.DB.prepare('SELECT 1 AS x FROM r2objs WHERE k = ? UNION ALL SELECT 1 FROM covers WHERE isbn = ? LIMIT 1').bind(coverKey(isbn), isbn).first());
}
async function r2put(env, key, bytes, mime) {
  await env.COVERS.put(key, bytes, {httpMetadata: {contentType: mime, cacheControl: 'public, max-age=' + COVER_TTL}});
  await env.DB.prepare('INSERT INTO r2objs (k, size, at) VALUES (?, ?, ?) ON CONFLICT(k) DO UPDATE SET size = excluded.size, at = excluded.at').bind(key, bytes.length, Date.now()).run();
}
async function cover(req, env, url) {
  if (req.method === 'GET') {
    const isbn = normIsbn(url.searchParams.get('isbn'));
    if (!isbn) return json(req, {ok: false, error: 'Geçersiz ISBN'});
    if (url.searchParams.get('check')) {
      const ex = await coverExists(env, isbn);
      return json(req, {ok: true, exists: ex, url: ex ? `${url.origin}/cover?isbn=${isbn}` : ''});
    }
    // 1) edge cache, 2) R2, 3) the old copy in D1 (moved to R2 on first view)
    const cache = caches.default, ck = new Request(`${url.origin}/cover?isbn=${isbn}`);
    const hit = await cache.match(ck); if (hit) return hit;
    let body = null, mime = 'image/jpeg';
    const obj = env.COVERS ? await env.COVERS.get(coverKey(isbn)) : null;
    if (obj) { body = await obj.arrayBuffer(); mime = (obj.httpMetadata && obj.httpMetadata.contentType) || mime; }
    else {
      const row = await env.DB.prepare('SELECT mime, data FROM covers WHERE isbn = ?').bind(isbn).first();
      if (!row) return new Response('Kapak yok', {status: 404, headers: cors(req)});
      const bytes = b64bytes(row.data); body = bytes.buffer; mime = row.mime;
      if (env.COVERS) try { await r2put(env, coverKey(isbn), bytes, mime); } catch (e) {}
    }
    const res = new Response(body, {headers: {...cors(req), 'Content-Type': mime, 'Cache-Control': 'public, max-age=' + COVER_TTL}});
    try { await cache.put(ck, res.clone()); } catch (e) {}
    return res;
  }
  if (req.method === 'POST') {
    const raw = await req.text();
    if (raw.length > 420000) return json(req, {ok: false, error: 'Fotoğraf çok büyük'});
    let b; try { b = JSON.parse(raw); } catch (e) { return json(req, {ok: false, error: 'Geçersiz veri'}); }
    const isbn = normIsbn(b && b.isbn);
    const data = typeof (b && b.data) === 'string' ? b.data : '';
    if (!isbn) return json(req, {ok: false, error: 'Geçersiz ISBN'});
    if (data.length < 2000 || !/^[A-Za-z0-9+/]+={0,2}$/.test(data)) return json(req, {ok: false, error: 'Geçersiz fotoğraf'});
    // check the file really is a JPEG or PNG
    const head = atob(data.slice(0, 16));
    const isJpg = head.charCodeAt(0) === 0xFF && head.charCodeAt(1) === 0xD8 && head.charCodeAt(2) === 0xFF;
    const isPng = head.slice(1, 4) === 'PNG';
    if (!isJpg && !isPng) return json(req, {ok: false, error: 'Geçersiz fotoğraf'});
    // the first shared cover for a book stays
    if (await coverExists(env, isbn)) return json(req, {ok: true, created: false, url: `${url.origin}/cover?isbn=${isbn}`});
    if (!env.COVERS) return json(req, {ok: false, error: 'Kapak deposu hazır değil'});
    // brakes: daily uploads and total size
    const day = new Date().toISOString().slice(0, 10);
    const [used, tot] = await Promise.all([
      env.DB.prepare('SELECT n FROM ailimit WHERE day = ? AND k = ?').bind(day, 'cover-up').first(),
      env.DB.prepare('SELECT COALESCE(SUM(size), 0) AS b FROM r2objs').first()]);
    if ((used && used.n >= COVER_DAY) || (tot && tot.b >= COVER_MAX)) return json(req, {ok: false, limit: 'cover', error: 'Kapak paylaşımı bugünlük dolu'});
    await env.DB.prepare('INSERT INTO ailimit (day, k, n) VALUES (?, ?, 1) ON CONFLICT(day, k) DO UPDATE SET n = n + 1').bind(day, 'cover-up').run();
    await r2put(env, coverKey(isbn), b64bytes(data), isPng ? 'image/png' : 'image/jpeg');
    return json(req, {ok: true, created: true, url: `${url.origin}/cover?isbn=${isbn}`});
  }
  return json(req, {ok: false, error: 'Desteklenmeyen istek'});
}
