'use strict';
/* Chaty Host Runner: el motor que de verdad ejecuta los bots.
   Corre en una máquina que esté siempre encendida (VPS, PC, Termux). Solo necesita node, npm y git.
   Se conecta HACIA el panel (no hace falta abrir puertos). */
const fs = require('fs'), path = require('path'), cp = require('child_process'), crypto = require('crypto');

let file = {}; try { file = JSON.parse(fs.readFileSync(path.join(__dirname, 'config.json'), 'utf8')); } catch (e) {}
const CFG = k => process.env[k] || file[k] || '';
const HOST = String(CFG('HOST_URL')).replace(/\/$/, ''), KEY = CFG('RUNNER_KEY');
const ROOT = path.resolve(CFG('SERVERS_DIR') || path.join(__dirname, 'servers'));
const ANY_REPO = !!CFG('ALLOW_ANY_REPO');
let EXTRA = {}; try { EXTRA = JSON.parse(CFG('EXTRA_ENV') || '{}'); } catch (e) {}
if (!HOST || !KEY) { console.log('Falta HOST_URL o RUNNER_KEY (ver config.example.json)'); process.exit(1); }
fs.mkdirSync(ROOT, { recursive: true });

const now = () => Math.floor(Date.now() / 1000);
const sleep = ms => new Promise(r => setTimeout(r, ms));
const hmac = s => crypto.createHmac('sha256', KEY).update(s).digest('base64url');
const same = (a, b) => { a = Buffer.from(String(a)); b = Buffer.from(String(b)); return a.length === b.length && crypto.timingSafeEqual(a, b); };
const REPO_OK = /^https:\/\/github\.com\/[A-Za-z0-9_.-]{1,100}\/[A-Za-z0-9_.-]{1,100}?(\.git)?\/?$/;
const START_OK = /^(npm start|npm run [A-Za-z0-9:_-]{1,40}|node [A-Za-z0-9_.\/-]{1,80})$/;
const RESERVED = /^(PATH|HOME|SHELL|USER|NODE_OPTIONS|RUNNER_KEY|HOST_SECRET|LD_.*|npm_.*|NPM_.*|GIT_.*)$/;

async function post(a, body, timeout = 15000) {
  const r = await fetch(HOST + '/api', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ a, key: KEY, ...body }), signal: AbortSignal.timeout(timeout) });
  const j = await r.json().catch(() => ({})); if (!r.ok) throw new Error(j.err || 'HTTP ' + r.status); return j;
}

/* ---------- estado por servidor ---------- */
const S = new Map();
const st = sid => { if (!S.has(sid)) S.set(sid, { sid, proc: null, status: 'offline', restarts: 0, stopping: false, chain: Promise.resolve(), buf: [], timer: null, meta: null }); return S.get(sid); };
const dirOf = sid => path.join(ROOT, sid), appOf = sid => path.join(ROOT, sid, 'app');
const metaFile = sid => path.join(dirOf(sid), 'meta.json');
const loadMeta = sid => { const s = st(sid); if (!s.meta) { try { s.meta = JSON.parse(fs.readFileSync(metaFile(sid), 'utf8')); } catch (e) { s.meta = null; } } return s.meta; };
const saveMeta = (sid, m) => { st(sid).meta = m; fs.mkdirSync(dirOf(sid), { recursive: true }); fs.writeFileSync(metaFile(sid), JSON.stringify(m)); };
const workdir = sid => path.join(appOf(sid), (loadMeta(sid) || {}).dir || '');

/* ---------- logs hacia el panel (en lotes) ---------- */
function log(sid, s, x) {
  const q = st(sid); q.buf.push({ t: now(), s, x: String(x).slice(0, 2000) }); if (q.buf.length > 1500) q.buf.splice(0, q.buf.length - 1000);
  if (q.buf.length >= 50) flush(sid); else if (!q.timer) q.timer = setTimeout(() => flush(sid), 1200);
}
async function flush(sid) {
  const q = st(sid); clearTimeout(q.timer); q.timer = null; if (!q.buf.length) return;
  const lines = q.buf.splice(0, 100);
  try { await post('rn_logs', { sid, lines }); } catch (e) { q.buf.unshift(...lines); q.timer = setTimeout(() => flush(sid), 5000); return; }
  if (q.buf.length) q.timer = setTimeout(() => flush(sid), 300);
}
const sys = (sid, x) => log(sid, 'sys', x);
function setStatus(sid, status) { st(sid).status = status; post('rn_status', { sid, status }).catch(() => {}); }
function pipeLines(sid, stream, kind) {
  let rest = '';
  stream.on('data', d => { rest += d.toString('utf8'); const p = rest.split(/\r?\n/); rest = p.pop(); for (const l of p) log(sid, kind, l.replace(/\x1b\[[0-9;]*[A-Za-z]/g, '')); });
  stream.on('end', () => { if (rest) log(sid, kind, rest); });
}

/* ---------- ejecutar comandos auxiliares (git, npm) ---------- */
function envFor(sid, extra = {}) {
  const m = loadMeta(sid) || {}, home = path.join(dirOf(sid), 'home'); fs.mkdirSync(home, { recursive: true });
  const user = {}; for (const [k, v] of Object.entries(m.env || {})) if (/^[A-Za-z_][A-Za-z0-9_]{0,40}$/.test(k) && !RESERVED.test(k)) user[k] = String(v);
  return { PATH: process.env.PATH, HOME: home, LANG: 'C.UTF-8', TERM: 'dumb', FORCE_COLOR: '0', GIT_TERMINAL_PROMPT: '0', NODE_OPTIONS: '--max-old-space-size=256', npm_config_update_notifier: 'false', npm_config_fund: 'false', npm_config_audit: 'false', ...EXTRA, ...user, ...extra };
}
function sh(sid, cmd, args, cwd, ms = 600000) {
  return new Promise(res => {
    sys(sid, '$ ' + cmd + ' ' + args.join(' '));
    const p = cp.spawn(cmd, args, { cwd, env: envFor(sid), stdio: ['ignore', 'pipe', 'pipe'] });
    const t = setTimeout(() => { sys(sid, 'Tiempo agotado, cancelando…'); p.kill('SIGKILL'); }, ms);
    pipeLines(sid, p.stdout, 'out'); pipeLines(sid, p.stderr, 'out');   // git y npm escriben avisos normales por stderr
    p.on('error', e => { clearTimeout(t); sys(sid, 'No pude ejecutar ' + cmd + ': ' + e.message); res(127); });
    p.on('close', c => { clearTimeout(t); res(c); });
  });
}

/* ---------- verificación (otra vez, por seguridad) ---------- */
function checkBails(pkg) {
  const deps = { ...pkg.optionalDependencies, ...pkg.devDependencies, ...pkg.dependencies }, names = Object.keys(deps);
  const isC = v => /chaty-?bail(s|eys)?|chaty-baileys/i.test(String(v));
  const real = names.filter(k => /baileys|whatsapp-web|wa-?automate|venom|open-wa/i.test(k) && k !== 'chaty-bails' && !isC(deps[k]));
  if (real.length) return 'Este bot usa ' + real.join(', ') + ' (WhatsApp original), no chaty-bails.';
  if (!(names.includes('chaty-bails') || names.some(k => isC(deps[k])))) return 'El bot no usa chaty-bails.';
  return null;
}

/* ---------- proceso del bot ---------- */
function startProc(sid) {
  const s = st(sid), m = loadMeta(sid);
  if (s.proc) return sys(sid, 'El bot ya está encendido.');
  if (!m || !fs.existsSync(workdir(sid))) { sys(sid, 'No hay bot instalado. Ve a Startup.'); return setStatus(sid, 'error'); }
  if (!START_OK.test(m.start || '')) { sys(sid, 'Comando de inicio no permitido.'); return setStatus(sid, 'error'); }
  const [cmd, ...args] = m.start.split(' ');
  sys(sid, '▶ Iniciando: ' + m.start);
  const p = cp.spawn(cmd, args, { cwd: workdir(sid), env: envFor(sid), stdio: ['pipe', 'pipe', 'pipe'], detached: true });
  s.proc = p; s.stopping = false; s.since = Date.now(); m.desired = 'running'; saveMeta(sid, m);
  p.stdin.on('error', () => {}); pipeLines(sid, p.stdout, 'out'); pipeLines(sid, p.stderr, 'err');
  p.on('error', e => { sys(sid, 'Error al iniciar: ' + e.message); });
  p.on('spawn', () => setStatus(sid, 'running'));
  p.on('exit', (code, sig) => {
    s.proc = null; const up = Date.now() - (s.since || 0);
    if (s.stopping) { sys(sid, '■ Detenido.'); return setStatus(sid, 'offline'); }
    sys(sid, '⚠ El bot se cerró (' + (sig || 'código ' + code) + ').');
    if (up > 120000) s.restarts = 0;
    const mm = loadMeta(sid);
    if (mm && mm.desired === 'running' && s.restarts < 5) { s.restarts++; setStatus(sid, 'crashed'); sys(sid, 'Reintentando en 5 s (' + s.restarts + '/5)…'); setTimeout(() => { if (!st(sid).proc && !st(sid).stopping && (loadMeta(sid) || {}).desired === 'running') startProc(sid); }, 5000); }
    else setStatus(sid, 'crashed');
  });
}
function stopProc(sid, force) {
  const s = st(sid); if (!s.proc) return Promise.resolve();
  const p = s.proc; s.stopping = true;
  return new Promise(res => {
    p.once('exit', () => res());
    try { process.kill(-p.pid, force ? 'SIGKILL' : 'SIGTERM'); } catch (e) { try { p.kill(force ? 'SIGKILL' : 'SIGTERM'); } catch (x) {} }
    if (!force) setTimeout(() => { try { process.kill(-p.pid, 'SIGKILL'); } catch (e) {} }, 6000);
  });
}

/* ---------- archivos (solo dentro de app/) ---------- */
function safe(sid, rel) {
  const base = fs.realpathSync(appOf(sid)), t = path.resolve(base, '.' + path.sep + String(rel || ''));
  if (t !== base && !t.startsWith(base + path.sep)) throw new Error('Ruta no permitida');
  let probe = t; while (!fs.existsSync(probe) && probe !== base) probe = path.dirname(probe);
  const real = fs.realpathSync(probe); if (real !== base && !real.startsWith(base + path.sep)) throw new Error('Ruta no permitida');
  return { base, t };
}
const files = {
  ls(sid, rel) {
    const { t } = safe(sid, rel); const out = [];
    for (const n of fs.readdirSync(t)) { if (n === '.git' && !rel) continue; try { const x = fs.lstatSync(path.join(t, n)); out.push({ n, d: x.isDirectory(), s: x.size, m: Math.floor(x.mtimeMs / 1000) }); } catch (e) {} }
    out.sort((a, b) => b.d - a.d || a.n.localeCompare(b.n)); return { entries: out.slice(0, 400), more: out.length > 400 };
  },
  read(sid, rel) {
    const { t } = safe(sid, rel), x = fs.statSync(t); if (x.isDirectory()) throw new Error('Es una carpeta');
    if (x.size > 100 * 1024) throw new Error('Archivo muy grande para verlo (máx. 100 KB)');
    const b = fs.readFileSync(t); if (b.includes(0)) throw new Error('Archivo binario'); return { text: b.toString('utf8') };
  },
  rm(sid, rel) {
    const { base, t } = safe(sid, rel);
    if (t === base || t === path.join(base, '.git') || t.startsWith(path.join(base, '.git') + path.sep)) throw new Error('Eso no se puede borrar');
    fs.rmSync(t, { recursive: true, force: true }); return { ok: 1 };
  }
};

/* ---------- comandos del panel ---------- */
async function exec(c) {
  const sid = c.sid, s = st(sid);
  if (c.kind === 'install') {
    const m = { repo: c.repo, branch: c.branch, dir: c.dir || '', start: c.start, env: c.env || {}, desired: 'running' };
    if ((!ANY_REPO && !REPO_OK.test(m.repo)) || !/^[A-Za-z0-9_.\/-]{1,60}$/.test(m.branch) || /\.\./.test(m.dir)) { sys(sid, 'Repositorio no permitido.'); return setStatus(sid, 'error'); }
    await stopProc(sid); saveMeta(sid, m); setStatus(sid, 'installing');
    fs.rmSync(appOf(sid), { recursive: true, force: true }); fs.mkdirSync(dirOf(sid), { recursive: true });
    sys(sid, '⬇ Descargando el repositorio…');
    if (await sh(sid, 'git', ['clone', '--depth', '1', '--branch', m.branch, '--', m.repo, 'app'], dirOf(sid), 300000) !== 0) { sys(sid, '✖ No pude descargar el repositorio.'); return setStatus(sid, 'error'); }
    let pkg; try { pkg = JSON.parse(fs.readFileSync(path.join(workdir(sid), 'package.json'), 'utf8')); } catch (e) { sys(sid, '✖ No encontré package.json en la carpeta indicada.'); return setStatus(sid, 'error'); }
    const bad = checkBails(pkg); if (bad) { sys(sid, '✖ ' + bad); return setStatus(sid, 'error'); }
    sys(sid, '📦 Instalando dependencias…');
    if (await sh(sid, 'npm', ['install', '--omit=dev', '--no-audit', '--no-fund'], workdir(sid)) !== 0) { sys(sid, '✖ Falló npm install.'); return setStatus(sid, 'error'); }
    sys(sid, '✔ Instalado.'); s.restarts = 0; return startProc(sid);
  }
  const m = loadMeta(sid);
  switch (c.kind) {
    case 'config': if (m) { if (START_OK.test(c.start || '')) m.start = c.start; m.env = c.env || {}; saveMeta(sid, m); sys(sid, '⚙ Configuración guardada. Reinicia para aplicarla.'); } break;
    case 'start': if (m) { s.restarts = 0; startProc(sid); } break;
    case 'stop': if (m) { m.desired = 'stopped'; saveMeta(sid, m); } sys(sid, 'Deteniendo…'); await stopProc(sid); if (!s.proc) setStatus(sid, 'offline'); break;
    case 'kill': if (m) { m.desired = 'stopped'; saveMeta(sid, m); } await stopProc(sid, true); setStatus(sid, 'offline'); break;
    case 'restart': sys(sid, 'Reiniciando…'); await stopProc(sid); s.restarts = 0; startProc(sid); break;
    case 'update': {
      if (!m) return; const was = !!s.proc || m.desired === 'running'; await stopProc(sid); setStatus(sid, 'installing');
      sys(sid, '⬇ Buscando cambios en el repositorio…');
      const ok = await sh(sid, 'git', ['fetch', '--depth', '1', 'origin', m.branch], appOf(sid), 300000) === 0 && await sh(sid, 'git', ['reset', '--hard', 'FETCH_HEAD'], appOf(sid), 120000) === 0;
      if (!ok) { sys(sid, '✖ No pude actualizar.'); return setStatus(sid, 'error'); }
      let pkg; try { pkg = JSON.parse(fs.readFileSync(path.join(workdir(sid), 'package.json'), 'utf8')); } catch (e) { sys(sid, '✖ El repositorio ya no tiene package.json.'); return setStatus(sid, 'error'); }
      const bad = checkBails(pkg); if (bad) { sys(sid, '✖ ' + bad); return setStatus(sid, 'error'); }
      if (await sh(sid, 'npm', ['install', '--omit=dev', '--no-audit', '--no-fund'], workdir(sid)) !== 0) { sys(sid, '✖ Falló npm install.'); return setStatus(sid, 'error'); }
      sys(sid, '✔ Actualizado.'); if (was) { s.restarts = 0; startProc(sid); } else setStatus(sid, 'offline'); break;
    }
    case 'destroy': if (m) { m.desired = 'stopped'; } await stopProc(sid); await flush(sid); fs.rmSync(dirOf(sid), { recursive: true, force: true }); S.delete(sid); break;
  }
}
async function quick(c) {   // comandos rápidos: no esperan a una instalación en curso
  const sid = c.sid; let result;
  try {
    if (c.kind === 'stdin') { const p = st(sid).proc; if (!p) throw new Error('El bot no está encendido'); p.stdin.write(String(c.line).slice(0, 300) + '\n'); sys(sid, '> ' + c.line); result = { ok: 1 }; }
    else { if (!fs.existsSync(appOf(sid))) throw new Error('Aún no hay archivos: instala tu bot en Startup'); result = files[c.kind](sid, c.path); }
  } catch (e) { result = { err: e.message }; }
  await post('rn_result', { cid: c.cid, result }).catch(() => {});
}
function handle(c) {
  if (!/^[a-f0-9]{10}$/.test(String(c.sid))) return;
  if (['stdin', 'ls', 'read', 'rm'].includes(c.kind)) return quick(c);
  const s = st(c.sid); s.chain = s.chain.then(() => exec(c)).catch(e => { sys(c.sid, 'Error interno: ' + e.message); });
}

/* ---------- bucle principal ---------- */
const STATE = path.join(ROOT, '..', 'runner-state.json');
async function main() {
  console.log('Chaty Host Runner → ' + HOST);
  for (const sid of fs.readdirSync(ROOT).filter(d => /^[a-f0-9]{10}$/.test(d))) {   // reanudar lo que estaba encendido
    const m = loadMeta(sid); if (m && m.desired === 'running' && fs.existsSync(workdir(sid))) { console.log('Reanudando ' + sid); startProc(sid); }
  }
  let last; try { last = JSON.parse(fs.readFileSync(STATE, 'utf8')).last; } catch (e) {}
  let fails = 0;
  for (;;) {
    try {
      if (last == null) { last = (await post('rn_poll', { since: -1 })).last; fs.writeFileSync(STATE, JSON.stringify({ last })); console.log('Conectado al panel ✔'); }
      const r = await post('rn_poll', { since: last, wait: 20 }, 50000); fails = 0;
      for (const it of r.commands || []) {
        if (!same(hmac(it.c), it.sig)) { console.log('Comando con firma inválida: ignorado'); continue; }
        const c = JSON.parse(it.c); if (now() - c.t > 600 && c.kind !== 'destroy') continue;
        handle(c);
      }
      if (r.last !== last) { last = r.last; fs.writeFileSync(STATE, JSON.stringify({ last })); }
    } catch (e) { fails++; if (fails === 1 || fails % 10 === 0) console.log('Sin conexión con el panel (' + e.message + '). Reintentando…'); await sleep(Math.min(3000 * fails, 30000)); }
  }
}
const bye = async () => { await Promise.all([...S.keys()].map(sid => stopProc(sid))); process.exit(0); };
process.on('SIGINT', bye); process.on('SIGTERM', bye);
main();
