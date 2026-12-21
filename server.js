'use strict';
// 101 Okey çevrimiçi sunucu — harici paket gerektirmez (sadece Node.js).
// Sunucu oyunun kurallarını bilmez: odaları, koltukları, sırayı ve en son oyun durumunu tutar,
// hamleleri (durum paketlerini) oyunculara iletir. Bağlantı SSE (Server-Sent Events) ile yapılır.
const http = require('http'), fs = require('fs'), path = require('path'), crypto = require('crypto');
const PORT = +process.env.PORT || 3000;
const INDEX = path.join(__dirname, 'public', 'index.html');
const rooms = new Map();
const LETTERS = 'ABCDEFGHJKLMNPRSTUVYZ';

const clean = (s, n) => String(s == null ? '' : s).replace(/[\u0000-\u001f<>"]/g, '').trim().slice(0, n);
const rnd = () => crypto.randomBytes(12).toString('hex');
function newCode() { let c; do { c = ''; for (let i = 0; i < 4; i++) c += LETTERS[crypto.randomInt(LETTERS.length)]; } while (rooms.has(c)); return c; }

function pub(r, p) {
  const o = {
    code: r.code, hands: r.hands, phase: r.phase, bots: r.bots,
    seats: r.seats.map(t => { if (!t) return null; const q = r.players.get(t); return { name: q.name, online: q.res.size > 0, host: !!q.host }; })
  };
  if (p) o.you = { seat: p.seat, host: !!p.host };
  return o;
}
function send(res, ev, d) { try { res.write('event: ' + ev + '\ndata: ' + JSON.stringify(d) + '\n\n'); } catch (e) { /* kapalı bağlantı */ } }
function bcRoom(r) { r.players.forEach(p => p.res.forEach(res => send(res, 'room', pub(r, p)))); }
function bc(r, ev, d) { r.players.forEach(p => p.res.forEach(res => send(res, ev, d))); }
function readBody(req) {
  return new Promise((ok, no) => {
    let b = '', n = 0;
    req.on('data', c => { n += c.length; if (n > 400000) { no(new Error('big')); req.destroy(); } else b += c; });
    req.on('end', () => { try { ok(b ? JSON.parse(b) : {}); } catch (e) { no(e); } });
    req.on('error', no);
  });
}
const J = (res, s, d) => { res.writeHead(s, { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store' }); res.end(JSON.stringify(d)); };

function auth(b) {
  const r = rooms.get(String(b.code || '').toUpperCase());
  if (!r) return {};
  const p = r.players.get(String(b.token || ''));
  return { r, p };
}

async function api(req, res, url) {
  const route = url.pathname;
  if (route === '/api/health') return J(res, 200, { ok: true, rooms: rooms.size });

  if (route === '/api/events' && req.method === 'GET') {
    const r = rooms.get(String(url.searchParams.get('code') || '').toUpperCase());
    const p = r && r.players.get(String(url.searchParams.get('token') || ''));
    if (!p) return J(res, 404, { err: 'Oda ya da oyuncu bulunamadı' });
    res.writeHead(200, { 'Content-Type': 'text/event-stream; charset=utf-8', 'Cache-Control': 'no-cache, no-transform', 'Connection': 'keep-alive', 'X-Accel-Buffering': 'no' });
    res.write('retry: 2000\n\n');
    p.res.add(res); p.seen = Date.now();
    send(res, 'room', pub(r, p));
    if (r.state) send(res, 'state', { ver: r.ver, from: -1, init: true, state: r.state });
    r.chat.forEach(m => send(res, 'chat', m));
    bcRoom(r);
    req.on('close', () => { p.res.delete(res); p.seen = Date.now(); bcRoom(r); });
    return;
  }
  if (req.method !== 'POST') return J(res, 405, { err: 'Yöntem desteklenmiyor' });
  let b;
  try { b = await readBody(req); } catch (e) { return J(res, 400, { err: 'Geçersiz istek' }); }

  if (route === '/api/create') {
    const code = newCode(), token = rnd();
    const r = { code, hands: Math.max(1, Math.min(12, +b.hands || 3)), phase: 'lobby', seats: [null, null, null, null], bots: [], players: new Map(), state: null, ver: 0, curTurn: -1, curOver: false, chat: [], last: Date.now() };
    const p = { name: clean(b.name, 20) || 'Oyuncu', seat: -1, host: true, res: new Set(), seen: Date.now() };
    r.players.set(token, p); rooms.set(code, r);
    return J(res, 200, { token, room: pub(r, p) });
  }
  const { r, p } = auth(b);
  if (!r) return J(res, 404, { err: 'Oda bulunamadı' });
  r.last = Date.now();

  if (route === '/api/join') {
    if (p) { if (b.name) p.name = clean(b.name, 20) || p.name; bcRoom(r); return J(res, 200, { token: b.token, room: pub(r, p) }); }
    if (r.phase !== 'lobby') return J(res, 403, { err: 'Oyun başladı, yeni oyuncu alınamıyor' });
    if (r.players.size >= 8) return J(res, 403, { err: 'Oda dolu' });
    const token = rnd(), q = { name: clean(b.name, 20) || 'Oyuncu', seat: -1, host: false, res: new Set(), seen: Date.now() };
    r.players.set(token, q); bcRoom(r);
    return J(res, 200, { token, room: pub(r, q) });
  }
  if (!p) return J(res, 403, { err: 'Oyuncu doğrulanamadı' });

  if (route === '/api/seat') {
    if (r.phase !== 'lobby') return J(res, 403, { err: 'Oyun başladı' });
    const s = parseInt(b.seat, 10);
    if (p.seat >= 0) { r.seats[p.seat] = null; p.seat = -1; }
    if (s >= 0 && s < 4) {
      if (r.seats[s] || r.bots.includes(s)) { bcRoom(r); return J(res, 409, { err: 'Koltuk dolu' }); }
      r.seats[s] = [...r.players.entries()].find(([, q]) => q === p)[0]; p.seat = s;
    }
    bcRoom(r); return J(res, 200, { ok: true });
  }
  if (route === '/api/bot') {
    if (!p.host || r.phase !== 'lobby') return J(res, 403, { err: 'Sadece ev sahibi' });
    const s = parseInt(b.seat, 10);
    if (!(s >= 0 && s < 4)) return J(res, 400, { err: 'Koltuk' });
    if (b.on) { if (r.seats[s]) return J(res, 409, { err: 'Koltuk dolu' }); if (!r.bots.includes(s)) r.bots.push(s); }
    else r.bots = r.bots.filter(x => x !== s);
    bcRoom(r); return J(res, 200, { ok: true });
  }
  if (route === '/api/start') {
    if (!p.host) return J(res, 403, { err: 'Sadece ev sahibi başlatabilir' });
    if (p.seat < 0) return J(res, 409, { err: 'Önce kendine bir koltuk seç' });
    for (let i = 0; i < 4; i++) if (!r.seats[i] && !r.bots.includes(i)) return J(res, 409, { err: 'Dört koltuk da dolu olmalı (oyuncu ya da bot)' });
    r.phase = 'play'; bcRoom(r); return J(res, 200, { ok: true });
  }
  if (route === '/api/state') {
    if (r.phase !== 'play' || p.seat < 0) return J(res, 403, { err: 'Oyun başlamadı' });
    const st = typeof b.state === 'string' ? b.state : '';
    if (!st || st.length > 300000) return J(res, 413, { err: 'Durum paketi geçersiz' });
    let C; try { C = JSON.parse(st); } catch (e) { return J(res, 400, { err: 'Bozuk durum' }); }
    if (!Number.isInteger(C.turn) || C.turn < 0 || C.turn > 3) return J(res, 400, { err: 'Bozuk sıra' });
    const okAuth = !r.state ? p.host : (p.seat === r.curTurn || (p.host && (r.bots.includes(r.curTurn) || r.curOver)));
    if (!okAuth) return J(res, 403, { err: 'Sıra sende değil' });
    if (b.baseVer !== r.ver) return J(res, 409, { err: 'Durum eski', ver: r.ver, state: r.state });
    r.ver++; r.state = st; r.curTurn = C.turn; r.curOver = !!C.over;
    bc(r, 'state', { ver: r.ver, from: p.seat, state: st });
    return J(res, 200, { ver: r.ver });
  }
  if (route === '/api/chat') {
    const m = { seat: p.seat, f: clean(b.f, 20) || p.name, t: clean(b.t, 200) };
    if (!m.t) return J(res, 400, { err: 'Boş mesaj' });
    r.chat.push(m); if (r.chat.length > 50) r.chat.shift();
    bc(r, 'chat', m); return J(res, 200, { ok: true });
  }
  return J(res, 404, { err: 'Bilinmeyen adres' });
}

let indexCache = null;
const server = http.createServer((req, res) => {
  const url = new URL(req.url, 'http://x');
  if (url.pathname.startsWith('/api/')) return api(req, res, url).catch(() => { try { J(res, 500, { err: 'Sunucu hatası' }); } catch (e) { /* yoksay */ } });
  if (url.pathname === '/' || url.pathname === '/index.html') {
    try { if (!indexCache || process.env.NODE_ENV !== 'production') indexCache = fs.readFileSync(INDEX); } catch (e) { res.writeHead(500); return res.end('index.html bulunamadı'); }
    res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8', 'Cache-Control': 'no-cache', 'X-Content-Type-Options': 'nosniff' });
    return res.end(indexCache);
  }
  if (url.pathname === '/healthz') { res.writeHead(200); return res.end('ok'); }
  res.writeHead(404); res.end('Bulunamadı');
});
// SSE bağlantılarını canlı tut ve eski odaları temizle
setInterval(() => { rooms.forEach(r => r.players.forEach(p => p.res.forEach(res => { try { res.write(': ping\n\n'); } catch (e) { /* yoksay */ } }))); }, 20000);
setInterval(() => {
  const now = Date.now();
  rooms.forEach((r, c) => { let on = false; r.players.forEach(p => { if (p.res.size) on = true; }); if (!on && now - r.last > 4 * 3600 * 1000) rooms.delete(c); });
}, 10 * 60 * 1000);
server.listen(PORT, () => console.log('101 Okey sunucusu ' + PORT + ' portunda çalışıyor'));
module.exports = server;
