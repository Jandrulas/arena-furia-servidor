// Arena Furia · servidor online
// Sin librerías: solo Node.js (versión 18 o superior). Arranca con: node server.js
// El anfitrión (el primer jugador de la sala) calcula la partida; el servidor reparte
// las salas, pasa los controles de cada jugador al anfitrión y el estado del juego a los demás.
'use strict';
const http = require('http');
const crypto = require('crypto');

const PORT = process.env.PORT || 8080;
const MAX_PLAYERS = 10;
const QUICK_WAIT = 15;          // segundos que espera una partida rápida antes de empezar
const MAX_MSG = 512 * 1024;     // tamaño máximo de un mensaje
const GUID = '258EAFA5-E914-47DA-95CA-C5AB0DC85B11';

const rooms = new Map();        // código -> sala
const byNick = new Map();
const claims = new Map();      // nick en minúsculas -> id del móvil que lo tiene (nicks únicos)
const didNick = new Map();     // id del móvil -> nick que tiene reservado
// Devuelve true si el nick está libre para este móvil (y lo reserva).
function claimNick(did, nick) {
  if (!did) return true;
  const k = nick.toLowerCase(), cur = claims.get(k);
  if (cur && cur !== did) return false;
  const old = didNick.get(did);
  if (old && old !== k) claims.delete(old);
  claims.set(k, did); didNick.set(did, k);
  return true;
}       // nick en minúsculas -> jugadores conectados con ese nick (para amigos)
let nextId = 1;

/* ---------------- WebSocket mínimo ---------------- */
function frame(op, payload) {
  const len = payload.length;
  let head;
  if (len < 126) head = Buffer.from([0x80 | op, len]);
  else if (len < 65536) { head = Buffer.alloc(4); head[0] = 0x80 | op; head[1] = 126; head.writeUInt16BE(len, 2); }
  else { head = Buffer.alloc(10); head[0] = 0x80 | op; head[1] = 127; head.writeBigUInt64BE(BigInt(len), 2); }
  return Buffer.concat([head, payload]);
}
function sendRaw(c, text) {
  if (!c.open) return;
  try { c.sock.write(frame(1, Buffer.from(text))); } catch (e) { drop(c); }
}
const send = (c, obj) => sendRaw(c, JSON.stringify(obj));

function onData(c, chunk) {
  c.buf = c.buf.length ? Buffer.concat([c.buf, chunk]) : chunk;
  while (c.buf.length >= 2) {
    const b0 = c.buf[0], b1 = c.buf[1], op = b0 & 15, fin = (b0 & 128) !== 0, masked = (b1 & 128) !== 0;
    let len = b1 & 127, off = 2;
    if (len === 126) { if (c.buf.length < 4) return; len = c.buf.readUInt16BE(2); off = 4; }
    else if (len === 127) { if (c.buf.length < 10) return; len = Number(c.buf.readBigUInt64BE(2)); off = 10; }
    if (len > MAX_MSG) return drop(c);
    const need = off + (masked ? 4 : 0) + len;
    if (c.buf.length < need) return;
    let data = c.buf.subarray(off + (masked ? 4 : 0), need);
    if (masked) { const m = c.buf.subarray(off, off + 4); data = Buffer.from(data); for (let i = 0; i < data.length; i++) data[i] ^= m[i & 3]; }
    c.buf = c.buf.subarray(need);
    if (op === 8) return drop(c);
    if (op === 9) { try { c.sock.write(frame(10, data)); } catch (e) {} continue; }
    if (op === 10) { c.pong = Date.now(); continue; }
    if (op === 1 || op === 0) {
      c.frag.push(Buffer.from(data));
      if (fin) { const text = Buffer.concat(c.frag).toString('utf8'); c.frag = []; c.last = Date.now(); onMessage(c, text); }
    }
  }
}

/* ---------------- Salas ---------------- */
function newCode() {
  const L = 'ABCDEFGHJKLMNPQRSTUVWXYZ23456789';
  let s;
  do { s = ''; for (let i = 0; i < 5; i++) s += L[crypto.randomInt(L.length)]; } while (rooms.has(s));
  return s;
}
function createRoom(mode, pub) {
  const r = { code: newCode(), mode, pub, host: null, clients: [], started: false, count: 0, timer: null };
  rooms.set(r.code, r);
  return r;
}
const playerInfo = c => ({ id: c.id, nick: c.nick, look: c.look, lv: c.lv, plv: c.plv });
function lobby(r) {
  const msg = JSON.stringify({ t: 'lobby', code: r.code, pub: r.pub, mode: r.mode, host: r.host && r.host.id, cfg: r.cfg || null, players: r.clients.map(playerInfo) });
  r.clients.forEach(c => sendRaw(c, msg));
}
function join(c, r) {
  r.clients.push(c);
  c.room = r;
  if (!r.host) r.host = c;
  send(c, { t: 'joined', you: c.id, code: r.code, host: r.host.id, mode: r.mode, pub: r.pub });
  lobby(r);
  if (r.pub) quickTimer(r);
}
function quickTimer(r) {
  if (r.started || r.timer || r.clients.length < 2) return;
  r.count = QUICK_WAIT;
  r.timer = setInterval(() => {
    if (r.started || r.clients.length < 2) { clearInterval(r.timer); r.timer = null; r.clients.forEach(c => send(c, { t: 'count', s: 0 })); return; }
    r.count--;
    r.clients.forEach(c => send(c, { t: 'count', s: r.count }));
    if (r.count <= 0 || r.clients.length >= MAX_PLAYERS) { clearInterval(r.timer); r.timer = null; if (r.host) send(r.host, { t: 'autostart' }); }
  }, 1000);
}
function leaveRoom(c) {
  const r = c.room;
  if (!r) return;
  c.room = null;
  r.clients = r.clients.filter(x => x !== c);
  if (!r.clients.length) { if (r.timer) clearInterval(r.timer); rooms.delete(r.code); return; }
  if (r.host === c) {
    if (r.started) {
      r.clients.forEach(x => { send(x, { t: 'hostLeft' }); x.room = null; });
      if (r.timer) clearInterval(r.timer);
      rooms.delete(r.code);
      return;
    }
    r.host = r.clients[0];
  } else if (r.started && r.host) send(r.host, { t: 'left', id: c.id });
  if (!r.started) lobby(r);
}
function setNick(c, n) {
  if (c.reg) { const o = byNick.get(c.nick.toLowerCase()); if (o) { o.delete(c); if (!o.size) byNick.delete(c.nick.toLowerCase()); } }
  c.nick = n; c.reg = true;
  const k = n.toLowerCase(); if (!byNick.has(k)) byNick.set(k, new Set()); byNick.get(k).add(c);
}
function unNick(c) { if (!c.reg) return; const o = byNick.get(c.nick.toLowerCase()); if (o) { o.delete(c); if (!o.size) byNick.delete(c.nick.toLowerCase()); } c.reg = false; }
const clean = (s, n) => String(s == null ? '' : s).replace(/[\u0000-\u001f<>]/g, '').slice(0, n);

function onMessage(c, text) {
  let m;
  try { m = JSON.parse(text); } catch (e) { return; }
  if (!m || typeof m.t !== 'string') return;
  const r = c.room;
  switch (m.t) {
    case 'hello': {
      if (r) leaveRoom(c);
      { const nk = clean(m.nick, 14) || 'Jugador'; if (!claimNick(clean(m.did, 40), nk)) return send(c, { t: 'nickTaken', nick: nk }); setNick(c, nk); }
      c.look = m.look && typeof m.look === 'object' ? { h: +m.look.h || 0, s: +m.look.s || 0, a: m.look.a && typeof m.look.a === 'object' ? { hat: clean(m.look.a.hat, 20) || null, face: clean(m.look.a.face, 20) || null } : { hat: null, face: null } } : { h: 0, s: 0, a: { hat: null, face: null } };
      c.lv = Math.max(1, Math.min(10, +m.lv || 1));
      c.plv = Math.max(1, Math.min(999, +m.plv || 1));
      const mode = ['dm', 'ctf'].includes(m.mode) ? m.mode : 'br';
      if (m.kind === 'code') {
        const room = rooms.get(clean(m.code, 8).toUpperCase());
        if (!room) return send(c, { t: 'err', msg: 'No existe ninguna sala con ese código.' });
        if (room.started) return send(c, { t: 'err', msg: 'Esa partida ya ha empezado.' });
        if (room.clients.length >= MAX_PLAYERS) return send(c, { t: 'err', msg: 'La sala está llena.' });
        return join(c, room);
      }
      if (m.kind === 'create') return join(c, createRoom(mode, false));
      let room = null;
      for (const x of rooms.values()) if (x.pub && !x.started && x.mode === mode && x.clients.length < MAX_PLAYERS) { room = x; break; }
      return join(c, room || createRoom(mode, true));
    }
    case 'cfg':            // ajustes de la partida personalizada (mapa y bots), solo el anfitrión
      if (r && r.host === c && !r.started) {
        r.cfg = { map: clean(m.map, 20) || 'random', bots: m.bots !== false };
        lobby(r);
      }
      return;
    case 'start':
      if (r && r.host === c && !r.started) {
        r.started = true;
        if (r.timer) { clearInterval(r.timer); r.timer = null; }
        r.clients.forEach(x => send(x, { t: 'starting' }));
      }
      return;
    case 'init': case 'snap': case 'end':
      if (r && r.host === c) r.clients.forEach(x => { if (x !== c) sendRaw(x, text); });
      return;
    case 'in':
      if (r && r.started && r.host && r.host !== c) { m.id = c.id; sendRaw(r.host, JSON.stringify(m)); }
      return;
    case 'leave':
      leaveRoom(c);
      return;
    case 'reg': {
      const nk = clean(m.nick, 14) || 'Jugador';
      if (!claimNick(clean(m.did, 40), nk)) { send(c, { t: 'nickTaken', nick: nk }); return; }
      setNick(c, nk);
      send(c, { t: 'regok' });
      return;
    }
    case 'fq': {           // estado de la lista de amigos
      const L = Array.isArray(m.n) ? m.n.slice(0, 60) : [];
      send(c, { t: 'fs', l: L.map(x => {
        const n = clean(x, 14), set = byNick.get(n.toLowerCase());
        let st = 0, code = null;
        if (set) for (const y of set) {
          if (y === c) continue;
          st = Math.max(st, 1);
          if (y.room) { if (y.room.started) st = Math.max(st, 3); else if (st < 3) { st = 2; code = y.room.code; } }
        }
        return { n, s: st, c: st === 2 ? code : null };
      }) });
      return;
    }
    case 'inv': {          // invitar a un amigo a mi sala
      if (!r || r.started) return send(c, { t: 'invr', ok: false, msg: 'Primero entra en una sala.' });
      if (Date.now() - (c.invT || 0) < 1200) return;
      c.invT = Date.now();
      const to = clean(m.to, 14), set = byNick.get(to.toLowerCase());
      let n = 0;
      if (set) for (const y of set) if (y !== c) { send(y, { t: 'invited', from: c.nick, code: r.code, mode: r.mode }); n++; }
      send(c, { t: 'invr', ok: n > 0, to, msg: n ? '' : to + ' no está conectado ahora mismo.' });
      return;
    }
    case 'fadd': {         // avisar a alguien de que le he añadido
      const set = byNick.get(clean(m.to, 14).toLowerCase());
      if (set) for (const y of set) if (y !== c) send(y, { t: 'fadded', from: c.nick });
      return;
    }
    case 'ping':
      send(c, { t: 'pong', at: m.at });
      return;
  }
}

/* ---------------- Servidor HTTP + upgrade ---------------- */
const clients = new Set();
function drop(c) {
  if (!c.open) return;
  c.open = false;
  clients.delete(c);
  unNick(c);
  leaveRoom(c);
  try { c.sock.end(frame(8, Buffer.alloc(0))); } catch (e) {}
  try { c.sock.destroy(); } catch (e) {}
}
const server = http.createServer((req, res) => {
  let players = 0; for (const r of rooms.values()) players += r.clients.length;
  res.writeHead(200, { 'Content-Type': 'text/plain; charset=utf-8' });
  res.end('Arena Furia: servidor online funcionando. Salas: ' + rooms.size + ' · Jugadores en salas: ' + players + ' · Conectados: ' + clients.size + ' · Con nick: ' + byNick.size + '\n');
});
server.on('upgrade', (req, sock) => {
  const key = req.headers['sec-websocket-key'];
  if (!key || String(req.headers.upgrade || '').toLowerCase() !== 'websocket') { sock.destroy(); return; }
  const accept = crypto.createHash('sha1').update(key + GUID).digest('base64');
  sock.write('HTTP/1.1 101 Switching Protocols\r\nUpgrade: websocket\r\nConnection: Upgrade\r\nSec-WebSocket-Accept: ' + accept + '\r\n\r\n');
  sock.setNoDelay(true);
  const c = { id: nextId++, sock, buf: Buffer.alloc(0), frag: [], open: true, room: null, last: Date.now(), pong: Date.now(), nick: 'Jugador' };
  clients.add(c);
  sock.on('data', d => { try { onData(c, d); } catch (e) { drop(c); } });
  sock.on('close', () => drop(c));
  sock.on('error', () => drop(c));
});
// Comprueba cada 20 s que los jugadores siguen conectados.
setInterval(() => {
  const now = Date.now();
  for (const c of clients) {
    if (now - Math.max(c.last, c.pong) > 60000) { drop(c); continue; }
    try { c.sock.write(frame(9, Buffer.alloc(0))); } catch (e) { drop(c); }
  }
}, 20000);
server.listen(PORT, () => console.log('Arena Furia servidor escuchando en el puerto ' + PORT));
