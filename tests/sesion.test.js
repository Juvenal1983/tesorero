/**
 * tests/sesion.test.js — Sesión del tesorero (JWT expired). Funciones REALES vía vm.
 *
 * Carga js/core/sesion.js, js/core/datos_v9.js y js/features/archivos-storage.js dentro de un
 * contexto vm (mismo patrón que E7 y financiero.test.js). Solo se simulan fetch y authClient;
 * no hay red, no hay credenciales, no se toca staging ni producción.
 *
 * Ejecutar: node tests/sesion.test.js
 *
 *  S01  Token vigente: no renueva
 *  S02  Pista vencida + token sincronizado vigente → usa el sincronizado, sin renovar
 *  S03  Token por vencer (< margen) → una renovación; _authToken sincronizado
 *  S04  8 llamadas concurrentes con token vencido → UNA renovación compartida
 *  S05  401 "JWT expired" → renueva 1 vez y reintenta exactamente 1 vez con el token nuevo
 *  S06  5 peticiones concurrentes expiradas → 1 renovación, cada una reintentada 1 vez
 *  S07  Sigue expirado tras renovar → máximo 1 reintento (2 fetch), sin bucle
 *  S08  403 por RLS (42501) → NO renueva, NO reintenta
 *  S09  401 firma inválida (sin "expired") → NO renueva, NO reintenta
 *  S10  Token anónimo con 401 → NO renueva
 *  S11  Authorization propio del llamador → passthrough, NO renueva
 *  S12  Renovación falla → error sesionExpirada, sin reintento, evento emitido UNA vez
 *  S13  Sesión cambiada durante la renovación → token descartado, _authToken intacto
 *  S14  onAuthStateChange: TOKEN_REFRESHED sincroniza; SIGNED_OUT limpia; otra cuenta se ignora
 *  S15  crearMovimientoV9 con token expirado → UNA fila; ambos envíos con el MISMO id/cuerpo
 *  S16  Respuesta perdida + reintento → 409 duplicado se resuelve a la fila existente (1 fila)
 *  S17  guardarPinV9 con token expirado → renueva y reintenta una vez
 *  S18  Subida de adjunto: ruta estable por adjunto; con renovación → 1 solo objeto
 *  S19  Adjuntos distintos → rutas distintas
 *  S20  Subida: renovación fallida → null, nada subido, adjunto conserva su _sid
 */
'use strict';

const fs = require('fs');
const path = require('path');
const vm = require('vm');

let pass = 0, fail = 0; const failures = [];
function ok(c, label, detail) {
  if (c) { pass++; console.log('  ✅ ' + label); }
  else { fail++; failures.push(label); console.error('  ❌ ' + label + (detail ? '\n     ' + detail : '')); }
}
const raiz = path.resolve(__dirname, '..');
const leer = f => fs.readFileSync(path.join(raiz, f), 'utf8');

const b64u = o => Buffer.from(JSON.stringify(o)).toString('base64').replace(/=/g, '').replace(/\+/g, '-').replace(/\//g, '_');
let _n = 0;
function jwt(expEnSeg, sub = 'user-A') {
  const exp = Math.floor(Date.now() / 1000) + expEnSeg;
  return b64u({ alg: 'HS256', typ: 'JWT' }) + '.' + b64u({ sub, exp, n: ++_n }) + '.firma';
}
const json = (status, body) => new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json' } });
const EXPIRED = { code: 'PGRST303', message: 'JWT expired' };
const ANON = jwt(3600 * 24 * 365, 'anon');

/** Crea un contexto con los módulos REALES y un servidor falso controlable. */
function entorno({ tokenInicial } = {}) {
  const srv = {
    llamadas: [],            // { url, method, auth, body }
    expirados: new Set(),    // tokens que el "servidor" considera expirados
    movs: [],                // filas insertadas en movimientos
    objetos: new Map(),      // storage: ruta → bytes
    perderRespuestaPost: false,
    siempreExpirado: false,
    handler: null,
  };
  const eventos = [];
  const authCbs = [];
  const auth = {
    refrescos: 0, retardo: 0, falla: false, siguiente: () => jwt(3600),
    async refreshSession() {
      auth.refrescos++;
      if (auth.retardo) await new Promise(r => setTimeout(r, auth.retardo));
      if (auth.falla) return { data: { session: null }, error: { message: 'Invalid Refresh Token: Already Used' } };
      return { data: { session: { access_token: auth.siguiente(), user: { id: 'user-A' } } }, error: null };
    },
    onAuthStateChange(cb) { authCbs.push(cb); return { data: { subscription: {} } }; },
    async signOut() {}, async signInWithPassword() { return { data: null, error: { message: 'x' } }; },
  };

  const fetchMock = async (url, opts = {}) => {
    const h = opts.headers || {};
    const authz = h.Authorization || h.authorization || '';
    const token = authz.replace(/^Bearer /, '');
    const reg = { url, method: opts.method || 'GET', auth: token, body: opts.body };
    srv.llamadas.push(reg);
    if (srv.handler) { const r = srv.handler(reg, srv); if (r) return r; }
    if (token !== ANON && (srv.siempreExpirado || srv.expirados.has(token))) return json(401, EXPIRED);
    if (/\/rest\/v1\/movimientos/.test(url) && reg.method === 'POST') {
      const fila = JSON.parse(opts.body);
      if (srv.movs.some(m => m.id === fila.id)) return json(409, { code: '23505', message: 'duplicate key value violates unique constraint' });
      srv.movs.push(fila);
      if (srv.perderRespuestaPost) { srv.perderRespuestaPost = false; throw new TypeError('network error'); }
      return json(201, [fila]);
    }
    if (/\/rest\/v1\/movimientos\?id=eq\./.test(url)) {
      const id = decodeURIComponent(url.match(/id=eq\.([^&]+)/)[1]);
      return json(200, srv.movs.filter(m => m.id === id));
    }
    if (/\/rpc\/tesorero_set_pin/.test(url)) return json(200, { ok: true });
    if (/\/storage\/v1\/object\/comprobantes\//.test(url)) {
      srv.objetos.set(url.split('/comprobantes/')[1], opts.body);
      return json(200, { Key: 'ok' });
    }
    return json(200, []);
  };

  const ctx = vm.createContext({
    console, Response, Blob, setTimeout, clearTimeout, Promise, JSON, Date, Math, Buffer,
    atob: s => Buffer.from(s, 'base64').toString('binary'),
    btoa: s => Buffer.from(s, 'binary').toString('base64'),
    fetch: fetchMock, authClient: { auth },
    CustomEvent: class { constructor(t, i) { this.type = t; this.detail = i && i.detail; } },
    window: { dispatchEvent: e => eventos.push(e) },
    uid: () => 'id' + (++_n),
    showToast: () => {}, DB: {}, ReadableStream: globalThis.ReadableStream,
  });
  vm.runInContext(`
    let _authToken = ${JSON.stringify(tokenInicial || null)};
    let _v9SessionId = 0;
    const SUPA_URL = 'https://rucgmytyxpfowznowxwd.supabase.co';
    const SUPA_KEY = ${JSON.stringify(ANON)};
    const V9_RELACIONAL = true;
    let S = { session: { authId: 'user-A', email: 'tesorero@example.invalid' }, _v9CuentaId: 'cta-1', cursoId: 'cur-1' };
  `, ctx);
  for (const f of ['js/core/sesion.js', 'js/core/datos_v9.js', 'js/features/archivos-storage.js']) vm.runInContext(leer(f), ctx, { filename: f });
  const get = n => vm.runInContext(n, ctx);
  return { ctx, srv, auth, eventos, authCbs, get, Sesion: ctx.Sesion };
}

const URL_MOV = 'https://rucgmytyxpfowznowxwd.supabase.co/rest/v1/movimientos';
const peticion = (e, hint) => e.Sesion.fetchAuth(URL_MOV + '?select=*', { method: 'GET', headers: { apikey: 'k' } }, hint);

(async () => {
  console.log('\n▶ Núcleo: token vigente y renovación');
  {
    const t = jwt(3600); const e = entorno({ tokenInicial: t });
    const r = await e.Sesion.tokenVigente(t);
    ok(r === t && e.auth.refrescos === 0, 'S01 token vigente → no renueva');
  }
  {
    const viejo = jwt(-10), nuevo = jwt(3600); const e = entorno({ tokenInicial: nuevo });
    const r = await e.Sesion.tokenVigente(viejo);
    ok(r === nuevo && e.auth.refrescos === 0, 'S02 pista vencida + token sincronizado vigente → usa el sincronizado');
  }
  {
    const porVencer = jwt(5); const e = entorno({ tokenInicial: porVencer });
    const r = await e.Sesion.tokenVigente();
    ok(e.auth.refrescos === 1 && r !== porVencer && e.get('_authToken') === r, 'S03 por vencer → 1 renovación y _authToken sincronizado');
  }
  {
    const e = entorno({ tokenInicial: jwt(-60) }); e.auth.retardo = 25;
    const rs = await Promise.all(Array.from({ length: 8 }, () => e.Sesion.tokenVigente()));
    ok(e.auth.refrescos === 1 && new Set(rs).size === 1, 'S04 8 concurrentes → UNA renovación compartida', 'refrescos=' + e.auth.refrescos);
  }

  console.log('\n▶ fetchAuth: cuándo renovar y reintentar');
  {
    const t = jwt(3600); const e = entorno({ tokenInicial: t }); e.srv.expirados.add(t);
    const res = await peticion(e, t);
    const a = e.srv.llamadas;
    ok(res.ok && a.length === 2 && e.auth.refrescos === 1 && a[0].auth === t && a[1].auth === e.get('_authToken') && a[1].auth !== t,
      'S05 401 JWT expired → 1 renovación + exactamente 1 reintento con token nuevo', JSON.stringify(a.map(x => x.auth.slice(-6))));
  }
  {
    const t = jwt(3600); const e = entorno({ tokenInicial: t }); e.srv.expirados.add(t); e.auth.retardo = 20;
    const rs = await Promise.all(Array.from({ length: 5 }, () => peticion(e, t)));
    ok(rs.every(r => r.ok) && e.auth.refrescos === 1 && e.srv.llamadas.length === 10, 'S06 5 concurrentes → 1 renovación, 5 reintentos (10 fetch)', 'refrescos=' + e.auth.refrescos + ' fetch=' + e.srv.llamadas.length);
  }
  {
    const t = jwt(3600); const e = entorno({ tokenInicial: t }); e.srv.siempreExpirado = true;
    const res = await peticion(e, t);
    ok(res.status === 401 && e.srv.llamadas.length === 2 && e.auth.refrescos === 1, 'S07 sigue expirado tras renovar → máx. 1 reintento (2 fetch), sin bucle');
  }
  {
    const t = jwt(3600); const e = entorno({ tokenInicial: t });
    e.srv.handler = () => json(403, { code: '42501', message: 'new row violates row-level security policy for table "movimientos"' });
    const res = await peticion(e, t);
    ok(res.status === 403 && e.srv.llamadas.length === 1 && e.auth.refrescos === 0, 'S08 403 por RLS → no renueva ni reintenta');
  }
  {
    const t = jwt(3600); const e = entorno({ tokenInicial: t });
    e.srv.handler = () => json(401, { code: 'PGRST301', message: 'JWSInvalidSignature' });
    const res = await peticion(e, t);
    ok(res.status === 401 && e.srv.llamadas.length === 1 && e.auth.refrescos === 0, 'S09 401 firma inválida → no renueva ni reintenta');
  }
  {
    const e = entorno({ tokenInicial: null });
    e.srv.handler = () => json(401, EXPIRED);
    const res = await peticion(e, undefined);
    ok(res.status === 401 && e.srv.llamadas.length === 1 && e.auth.refrescos === 0, 'S10 token anónimo → no renueva');
  }
  {
    const t = jwt(3600); const e = entorno({ tokenInicial: t }); e.srv.expirados.add('propio');
    const res = await e.Sesion.fetchAuth(URL_MOV, { headers: { Authorization: 'Bearer propio' } });
    ok(res.status === 401 && e.srv.llamadas.length === 1 && e.auth.refrescos === 0, 'S11 Authorization propio → passthrough');
  }

  console.log('\n▶ Fallo de renovación y sesión cambiada');
  {
    const t = jwt(3600); const e = entorno({ tokenInicial: t }); e.srv.expirados.add(t); e.auth.falla = true; e.auth.retardo = 15;
    const rs = await Promise.allSettled([peticion(e, t), peticion(e, t), peticion(e, t)]);
    ok(rs.every(r => r.status === 'rejected' && r.reason.sesionExpirada), 'S12a todas fallan con sesionExpirada');
    ok(e.srv.llamadas.length === 3 && e.auth.refrescos === 1, 'S12b sin reintento; 1 sola renovación', 'fetch=' + e.srv.llamadas.length);
    ok(e.eventos.length === 1 && e.eventos[0].type === 'sesion:expirada' && e.Sesion.perdida === true, 'S12c evento sesion:expirada emitido UNA vez');
  }
  {
    const t = jwt(-60); const e = entorno({ tokenInicial: t }); e.auth.retardo = 20;
    const p = e.Sesion.tokenVigente(t).catch(x => x);
    vm.runInContext('_v9SessionId++', e.ctx);
    const r = await p;
    ok(r && r._staleSession === true && e.get('_authToken') === t, 'S13 sesión cambiada durante la renovación → descartado, _authToken intacto');
  }
  {
    const e = entorno({ tokenInicial: jwt(3600) }); const cb = e.authCbs[0];
    const nuevo = jwt(3600);
    cb('TOKEN_REFRESHED', { access_token: nuevo, user: { id: 'user-A' } });
    ok(e.get('_authToken') === nuevo, 'S14a TOKEN_REFRESHED sincroniza _authToken');
    cb('SIGNED_IN', { access_token: jwt(3600), user: { id: 'otra-cuenta' } });
    ok(e.get('_authToken') === nuevo, 'S14b SIGNED_IN de otra cuenta se ignora');
    cb('SIGNED_OUT', null);
    ok(e.get('_authToken') === null, 'S14c SIGNED_OUT limpia _authToken');
  }

  console.log('\n▶ Escrituras reales: sin duplicados al reintentar');
  {
    const t = jwt(3600); const e = entorno({ tokenInicial: t }); e.srv.expirados.add(t);
    const fila = await e.ctx.crearMovimientoV9('cta-1', 'cur-1', { id: 'mov-fijo', tipo: 'gasto', desc: 'Pizza', monto: 5000, fecha: '2026-12-15' }, t);
    const posts = e.srv.llamadas.filter(x => x.method === 'POST');
    ok(e.srv.movs.length === 1 && fila.id === 'mov-fijo', 'S15a UNA fila en movimientos');
    ok(posts.length === 2 && posts[0].body === posts[1].body, 'S15b ambos envíos con el MISMO cuerpo (mismo id)');
    ok(posts[0].auth === t && posts[1].auth !== t, 'S15c el primero usó el token vencido y el reintento el renovado');
  }
  {
    const t = jwt(3600); const e = entorno({ tokenInicial: t }); e.srv.perderRespuestaPost = true;
    let primero; try { await e.ctx.crearMovimientoV9('cta-1', 'cur-1', { id: 'mov-x', tipo: 'gasto', desc: 'A', monto: 100 }, t); } catch (x) { primero = x; }
    const fila = await e.ctx.crearMovimientoV9('cta-1', 'cur-1', { id: 'mov-x', tipo: 'gasto', desc: 'A', monto: 100 }, t);
    ok(primero && e.srv.movs.length === 1 && fila.id === 'mov-x', 'S16 respuesta perdida + reintento con mismo id → 409 resuelto a la fila existente (1 fila)');
  }
  {
    const t = jwt(3600); const e = entorno({ tokenInicial: t }); e.srv.expirados.add(t);
    const r = await e.ctx.guardarPinV9('cta-1', 'alu-1', '1234', t);
    const rpc = e.srv.llamadas.filter(x => /set_pin/.test(x.url));
    ok(r.ok && rpc.length === 2 && e.auth.refrescos === 1, 'S17 guardarPinV9 con token expirado → renueva y reintenta una vez');
  }

  console.log('\n▶ Adjuntos');
  const archivo = () => ({ nombre: 'comprobante.png', tipo: 'image/png', data: 'data:image/png;base64,' + Buffer.from('PNGDATA').toString('base64') });
  {
    const t = jwt(3600); const e = entorno({ tokenInicial: t }); e.srv.expirados.add(t);
    const a = archivo();
    const r1 = await e.ctx.subirArchivoStorage(a, 'mov-1');
    const r2 = await e.ctx.subirArchivoStorage(a, 'mov-1'); // "Subir pendientes" / reintento
    ok(r1 && r2 && r1.storagePath === r2.storagePath && e.srv.objetos.size === 1, 'S18a mismo adjunto → misma ruta; 1 solo objeto en Storage', 'objetos=' + e.srv.objetos.size);
    ok(e.srv.llamadas.filter(x => /storage/.test(x.url)).length === 3 && e.auth.refrescos === 1, 'S18b 1 intento vencido + reintento + resubida; 1 renovación');
    const bytes = Buffer.from(await e.srv.objetos.get(r1.storagePath).arrayBuffer()).toString();
    ok(bytes === 'PNGDATA', 'S18c el objeto subido conserva el contenido exacto del adjunto');
  }
  {
    const t = jwt(3600); const e = entorno({ tokenInicial: t });
    const r1 = await e.ctx.subirArchivoStorage(archivo(), 'mov-1'), r2 = await e.ctx.subirArchivoStorage(archivo(), 'mov-1');
    ok(r1.storagePath !== r2.storagePath && e.srv.objetos.size === 2, 'S19 adjuntos distintos → rutas distintas');
  }
  {
    const t = jwt(3600); const e = entorno({ tokenInicial: t }); e.srv.expirados.add(t); e.auth.falla = true;
    const a = archivo(); const r = await e.ctx.subirArchivoStorage(a, 'mov-1');
    ok(r === null && e.srv.objetos.size === 0 && !!a._sid && a.data.startsWith('data:'), 'S20 renovación fallida → null, nada subido, el adjunto conserva su _sid y su data');
  }

  console.log('\n──────────────────────────────────────────');
  console.log(`Resultado: ${pass} pasados, ${fail} fallidos`);
  if (fail) { console.error('Fallaron: ' + failures.join(' | ')); process.exit(1); }
})().catch(e => { console.error('❌ Fatal:', e); process.exit(2); });
