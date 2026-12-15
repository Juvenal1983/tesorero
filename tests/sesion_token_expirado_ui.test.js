/**
 * tests/sesion_token_expirado_ui.test.js — Recorrido Playwright: guardar con el token expirado.
 *
 * Usa la APP REAL (index.html + js/*) servida en localhost y un servidor Supabase SIMULADO
 * (page.route). No hay red hacia staging ni producción, no se necesitan credenciales ni .env.
 * Toda petición a un host que no sea localhost o el host de staging simulado se aborta y
 * hace fallar la prueba; cualquier petición al host de producción también.
 *
 * El "servidor" rechaza con 401 {"code":"PGRST303","message":"JWT expired"} el token con el
 * que inició sesión, tal como haría PostgREST pasada la hora de vida del token.
 *
 * Recorridos:
 *  U01  Login real por formulario → dashboard → Movimientos
 *  U02  Guardar movimiento + adjunto con token expirado:
 *       · exactamente 1 fila · 1 sola renovación · primer POST 401 y reintento con el MISMO cuerpo
 *       · el adjunto se sube una sola vez, con el contenido exacto, y su ruta queda en la fila
 *       · el movimiento aparece en la lista
 *  U03  Error de permisos (RLS 403) → NO renueva, NO reintenta, el formulario se conserva
 *  U04  Renovación fallida → aparece el reingreso SOBRE el formulario:
 *       · modal, campos y adjunto intactos · 0 filas · 0 objetos subidos
 *       · reingreso con contraseña → la contraseña no queda en ningún almacenamiento ni en el DOM
 *       · Guardar de nuevo → 1 fila, MISMO id que el primer intento, 1 objeto
 *
 * Ejecutar (Windows PowerShell):   npm install ; npx playwright install chromium ; node tests/sesion_token_expirado_ui.test.js
 * Variables opcionales: CHROME_PATH (usar un Chrome ya instalado), HEADED=1 (ver el navegador)
 */
'use strict';

const http = require('http');
const fs = require('fs');
const path = require('path');
const { chromium } = require('playwright');

const RAIZ = path.resolve(__dirname, '..');
const STAGING = 'rucgmytyxpfowznowxwd.supabase.co';
const PROD = 'tmjqzaakzhecbldebyeg.supabase.co';
const PORT = 8811;
const APP = `http://localhost:${PORT}`;
const PASSWORD = 'Clave-Prueba-Nandu-9917';
const EMAIL = 'tesorero.prueba@example.invalid';
const AUTH_ID = 'user-A';
const PNG = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==', 'base64');

let pass = 0, fail = 0; const failures = [];
function ok(c, label, detalle) {
  if (c) { pass++; console.log('  ✅ ' + label); }
  else { fail++; failures.push(label); console.error('  ❌ ' + label + (detalle ? '\n     ' + detalle : '')); }
}

// ── JWT y "servidor Supabase" simulado ──────────────────────────────────────
const b64u = o => Buffer.from(JSON.stringify(o)).toString('base64').replace(/=/g, '').replace(/\+/g, '-').replace(/\//g, '_');
let _n = 0;
const jwt = (sub, seg = 3600) => b64u({ alg: 'HS256', typ: 'JWT' }) + '.' + b64u({ sub, role: 'authenticated', exp: Math.floor(Date.now() / 1000) + seg, n: ++_n }) + '.firma';
const ANON = jwt('anon', 3600 * 24 * 365);

function nuevoServidor() {
  return {
    expirados: new Set(), validos: new Set(),
    refrescos: 0, refrescoFalla: false, passwordOk: PASSWORD,
    movs: [], objetos: new Map(), log: [],
    forzar403: false, externos: [], prod: [],
  };
}
const sesion = (tok, n) => ({ access_token: tok, token_type: 'bearer', expires_in: 3600, expires_at: Math.floor(Date.now() / 1000) + 3600, refresh_token: 'r' + n,
  user: { id: AUTH_ID, aud: 'authenticated', role: 'authenticated', email: EMAIL, app_metadata: {}, user_metadata: {}, created_at: '2026-01-01T00:00:00Z' } });

const CORS = { 'access-control-allow-origin': '*', 'access-control-allow-headers': '*', 'access-control-allow-methods': '*', 'access-control-expose-headers': '*' };
const resp = (route, status, body) => route.fulfill({ status, headers: { ...CORS, 'content-type': 'application/json' }, body: JSON.stringify(body) });

async function manejar(sb, route) {
  const req = route.request(); const url = new URL(req.url()); const m = req.method(); const p = url.pathname;
  if (m === 'OPTIONS') return route.fulfill({ status: 204, headers: CORS });
  const tok = (req.headers()['authorization'] || '').replace(/^Bearer /, '');
  const entrada = { m, p, tok, body: req.postData() || null };
  sb.log.push(entrada);

  // Auth
  if (p === '/auth/v1/token') {
    const g = url.searchParams.get('grant_type');
    if (g === 'password') {
      const b = JSON.parse(req.postData() || '{}');
      if (b.password !== sb.passwordOk) return resp(route, 400, { error: 'invalid_grant', error_description: 'Invalid login credentials' });
      const t = jwt(AUTH_ID); sb.validos.add(t); return resp(route, 200, sesion(t, _n));
    }
    if (g === 'refresh_token') {
      sb.refrescos++;
      if (sb.refrescoFalla) return resp(route, 400, { error: 'invalid_grant', error_description: 'Invalid Refresh Token: Already Used' });
      const t = jwt(AUTH_ID); sb.validos.add(t); return resp(route, 200, sesion(t, _n));
    }
  }
  if (p === '/auth/v1/user') return resp(route, 200, sesion('x', 0).user);
  if (p === '/auth/v1/logout') return route.fulfill({ status: 204, headers: CORS });

  // Todo lo demás exige token de usuario vigente (como PostgREST/Storage)
  const esUsuario = tok && tok !== ANON;
  if (esUsuario && sb.expirados.has(tok)) {
    if (p.startsWith('/storage/')) return resp(route, 400, { statusCode: '403', error: 'Unauthorized', message: 'exp claim timestamp check failed' });
    return resp(route, 401, { code: 'PGRST303', message: 'JWT expired' });
  }

  if (p === '/rest/v1/tesorero_cuentas') return resp(route, 200, [{ id: 'cta-1', auth_id: AUTH_ID, nombre: 'Tesorero Prueba', email: EMAIL }]);
  if (p === '/rest/v1/cursos') return resp(route, 200, [{ id: 'cur-1', cuenta_id: 'cta-1', nombre: '3° Prueba', anio: 2026, activo: true, cuota_mensual: 5000, cuota_anual: 0 }]);

  if (p === '/rest/v1/movimientos') {
    if (m === 'POST') {
      if (sb.forzar403) return resp(route, 403, { code: '42501', message: 'new row violates row-level security policy for table "movimientos"' });
      const fila = JSON.parse(req.postData());
      if (sb.movs.some(x => x.id === fila.id)) return resp(route, 409, { code: '23505', message: 'duplicate key value violates unique constraint "movimientos_pkey"' });
      sb.movs.push(fila); return resp(route, 201, [fila]);
    }
    if (m === 'PATCH') {
      const id = url.searchParams.get('id').replace(/^eq\./, ''); const fila = sb.movs.find(x => x.id === id);
      if (!fila) return resp(route, 200, []);
      Object.assign(fila, JSON.parse(req.postData())); return resp(route, 200, [fila]);
    }
    if (m === 'GET') {
      const id = url.searchParams.get('id'); const lista = id ? sb.movs.filter(x => 'eq.' + x.id === id) : sb.movs;
      return resp(route, 200, lista);
    }
  }
  if (p.startsWith('/storage/v1/object/comprobantes/') && m === 'POST') {
    sb.objetos.set(decodeURIComponent(p.split('/comprobantes/')[1]), req.postDataBuffer()); return resp(route, 200, { Key: 'ok' });
  }
  if (p.startsWith('/rest/v1/rpc/')) return resp(route, 200, {});
  return resp(route, 200, []);
}

// ── servidor estático de la app ─────────────────────────────────────────────
function servirApp() {
  const mime = { '.html': 'text/html', '.js': 'text/javascript', '.css': 'text/css', '.json': 'application/json', '.png': 'image/png', '.svg': 'image/svg+xml' };
  const srv = http.createServer((q, r) => {
    const u = decodeURIComponent(q.url.split('?')[0]);
    if (u === '/__env.js') { r.writeHead(200, { 'content-type': 'text/javascript' }); return r.end(`window.STAGING_SUPA_URL=${JSON.stringify('https://' + STAGING)};window.STAGING_SUPA_KEY=${JSON.stringify(ANON)};`); }
    const f = path.join(RAIZ, u === '/' ? 'index.html' : u);
    if (!f.startsWith(RAIZ)) { r.writeHead(403); return r.end(); }
    fs.readFile(f, (e, d) => {
      if (e) { r.writeHead(404); return r.end('no'); }
      // Igual que el despliegue y que e12/e15: sustituir el marcador de la CSP por el host de staging.
      if (path.extname(f) === '.html') d = d.toString('utf8').replace(/https:\/\/STAGING_SUPA_HOST/g, 'https://' + STAGING).replace(/wss:\/\/STAGING_SUPA_HOST/g, 'wss://' + STAGING);
      r.writeHead(200, { 'content-type': mime[path.extname(f)] || 'application/octet-stream' }); r.end(d);
    });
  });
  return new Promise(res => srv.listen(PORT, 'localhost', () => res(srv)));
}

// ── helpers de UI ───────────────────────────────────────────────────────────
async function abrir(browser, sb) {
  const ctx = await browser.newContext({ viewport: { width: 1100, height: 900 } });
  await ctx.route('**/*', route => {
    const h = new URL(route.request().url());
    if (h.hostname === 'localhost') return route.continue();
    if (h.hostname === STAGING) return manejar(sb, route);
    if (h.hostname === PROD) { sb.prod.push(h.href); return route.abort(); }
    sb.externos.push(h.href); return route.abort();
  });
  const page = await ctx.newPage();
  page.errores = []; page.consola = [];
  page.on('console', m => { if (['error', 'warning'].includes(m.type())) page.consola.push(m.type() + ': ' + m.text().slice(0, 160)); });
  page.on('pageerror', e => page.errores.push(String(e)));
  await page.goto(APP, { waitUntil: 'domcontentloaded' });
  return { ctx, page };
}

async function login(page, sb) {
  await page.waitForSelector('#l-email', { state: 'visible', timeout: 20000 });
  await page.fill('#l-email', EMAIL); await page.fill('#l-pass', PASSWORD);
  await page.click('[onclick="doLogin()"]');
  try {
    await page.waitForFunction(() => typeof S !== 'undefined' && S.session && S._v9CuentaId, null, { timeout: 20000 });
  } catch (e) {
    const msg = await page.locator('#login-err').textContent().catch(() => '(sin #login-err)');
    console.error('   diagnóstico login → #login-err:', msg, '\n   consola:', page.consola.slice(-6).join(' | '), '\n   peticiones:', (sb ? sb.log.slice(-8).map(x => x.m + ' ' + x.p) : []).join(' ; '));
    throw e;
  }
}
async function irAMovimientos(page) {
  const nav = page.locator('[onclick*="go(\'movimientos\')"]:visible').first();
  if (await nav.count()) await nav.click(); else await page.evaluate(() => go('movimientos'));
  await page.waitForSelector('button:has-text("+ Nuevo movimiento")', { timeout: 15000 });
}
async function llenarMovimiento(page, desc, monto) {
  await page.click('button:has-text("+ Nuevo movimiento")');
  await page.waitForSelector('#mv-desc', { state: 'visible' });
  await page.selectOption('#mv-tipo', 'gasto');
  await page.fill('#mv-desc', desc); await page.fill('#mv-monto', String(monto));
  await page.setInputFiles('#mv-file-arch', { name: 'comprobante.png', mimeType: 'image/png', buffer: PNG });
  await page.waitForFunction(() => window._archivos && window._archivos.length === 1);
}
const guardar = page => page.click('.modal button:has-text("Guardar")');
const posts = sb => sb.log.filter(x => x.m === 'POST' && x.p === '/rest/v1/movimientos');
const expirarSesion = async (page, sb) => { const t = await page.evaluate(() => _authToken); sb.validos.delete(t); sb.expirados.add(t); return t; };

// ── pruebas ─────────────────────────────────────────────────────────────────
(async () => {
  const app = await servirApp();
  const exe = process.env.CHROME_PATH || (fs.existsSync('/usr/bin/google-chrome') ? '/usr/bin/google-chrome' : undefined);
  const browser = await chromium.launch({ headless: !process.env.HEADED, executablePath: exe, args: ['--no-sandbox'] });
  let sbGlobal = [];

  try {
    // ───────── U01 + U02: token expirado, renovación correcta ─────────
    console.log('\n▶ U01–U02  Guardar con token expirado (renovación OK)');
    {
      const sb = nuevoServidor(); sbGlobal.push(sb); const { page, ctx } = await abrir(browser, sb);
      await login(page, sb); ok(true, 'U01 login real por formulario → sesión V9 abierta');
      await irAMovimientos(page);
      await llenarMovimiento(page, 'Compra resmas U02', 12345);
      const viejo = await expirarSesion(page, sb);
      await guardar(page);
      await page.waitForFunction(() => !document.querySelector('#mv-desc'), null, { timeout: 20000 }).catch(() => {});
      await page.waitForFunction(() => (DB.movimientos || []).some(m => m.desc === 'Compra resmas U02'), null, { timeout: 15000 }).catch(() => {});
      // esperar subida diferida del comprobante (setTimeout 500 ms + PATCH)
      await page.waitForFunction(() => (DB.movimientos || []).some(m => m.desc === 'Compra resmas U02' && m.comprobante), null, { timeout: 20000 }).catch(() => {});

      const ps = posts(sb);
      ok(sb.movs.length === 1, 'U02a exactamente 1 fila en movimientos', 'filas=' + sb.movs.length);
      ok(sb.refrescos === 1, 'U02b una sola renovación', 'refrescos=' + sb.refrescos);
      ok(ps.length === 2 && ps[0].tok === viejo && ps[1].tok !== viejo && ps[0].body === ps[1].body, 'U02c primer POST 401 con token viejo y reintento con token nuevo y el MISMO cuerpo', JSON.stringify(ps.map(x => x.tok.slice(-5))));
      ok(sb.objetos.size === 1, 'U02d un solo objeto en Storage', 'objetos=' + sb.objetos.size);
      const [ruta, bytes] = [...sb.objetos.entries()][0] || [];
      ok(bytes && Buffer.compare(bytes, PNG) === 0, 'U02e el adjunto subido es idéntico al original (bytes exactos)');
      ok(sb.movs[0] && sb.movs[0].comprobante === ruta, 'U02f la ruta del adjunto quedó persistida en la fila', JSON.stringify(sb.movs[0] && sb.movs[0].comprobante));
      const nuevoTok = await page.evaluate(() => _authToken);
      ok(nuevoTok !== viejo && sb.validos.has(nuevoTok), 'U02g _authToken quedó sincronizado con el token renovado');
      ok(await page.locator('text=Compra resmas U02').first().isVisible().catch(() => false), 'U02h el movimiento aparece en la lista');
      ok(sb.log.filter(x => x.m === 'PATCH').every(x => x.tok === nuevoTok || x.tok !== viejo), 'U02i el PATCH del adjunto ya usó el token renovado');
      ok(page.errores.length === 0, 'U02j sin errores JS no controlados', page.errores.join(' | '));
      await ctx.close();
    }

    // ───────── U03: error de permisos no renueva ─────────
    console.log('\n▶ U03  Error de permisos (RLS) → no renueva ni reintenta');
    {
      const sb = nuevoServidor(); sbGlobal.push(sb); const { page, ctx } = await abrir(browser, sb);
      await login(page, sb); await irAMovimientos(page);
      await llenarMovimiento(page, 'Sin permiso U03', 999);
      sb.forzar403 = true;
      const base = sb.refrescos;
      await guardar(page);
      await page.waitForTimeout(1500);
      ok(sb.refrescos === base && posts(sb).length === 1 && sb.movs.length === 0, 'U03a 403 por RLS: 0 renovaciones, 1 solo POST, 0 filas', `refrescos=${sb.refrescos - base} posts=${posts(sb).length}`);
      ok(await page.locator('#mv-desc').inputValue() === 'Sin permiso U03' && await page.evaluate(() => window._archivos.length) === 1, 'U03b el formulario y el adjunto se conservan');
      ok(!(await page.locator('#sesion-reingreso').count()), 'U03c no se muestra el reingreso (no es un problema de sesión)');
      await ctx.close();
    }

    // ───────── U04: renovación falla → reingreso sin perder nada ─────────
    console.log('\n▶ U04  Renovación fallida → reingreso conservando formulario y adjunto');
    {
      const sb = nuevoServidor(); sbGlobal.push(sb); const { page, ctx } = await abrir(browser, sb);
      await login(page, sb); await irAMovimientos(page);
      await llenarMovimiento(page, 'Reingreso U04', 4321);
      await page.fill('#mv-obs', 'observación conservada');
      await expirarSesion(page, sb); sb.refrescoFalla = true;
      await guardar(page);
      await page.waitForSelector('#sesion-reingreso', { state: 'visible', timeout: 15000 });
      ok(true, 'U04a aparece el reingreso sobre la pantalla');
      const intento1 = posts(sb)[0] && JSON.parse(posts(sb)[0].body).id;
      ok(sb.movs.length === 0 && sb.objetos.size === 0 && posts(sb).length === 1, 'U04b 0 filas, 0 objetos, sin reintento tras fallar la renovación', `posts=${posts(sb).length}`);
      ok(await page.locator('#mv-desc').inputValue() === 'Reingreso U04' && await page.locator('#mv-obs').inputValue() === 'observación conservada', 'U04c campos del formulario intactos');
      ok(await page.evaluate(() => window._archivos.length === 1 && window._archivos[0].nombre === 'comprobante.png') && (await page.locator('#mv-arch-count').textContent()).startsWith('1'), 'U04d el adjunto sigue cargado');
      ok(await page.locator('#mv-desc').isVisible(), 'U04e el modal no se cerró ni se navegó');

      // contraseña incorrecta → error, sigue el reingreso
      await page.fill('#sesion-re-pass', 'incorrecta'); await page.click('#sesion-re-ok');
      await page.waitForSelector('#sesion-re-err', { state: 'visible' });
      ok(await page.locator('#sesion-re-pass').inputValue() === '', 'U04f la contraseña se vacía del input aun si es incorrecta');

      sb.refrescoFalla = false;
      await page.fill('#sesion-re-pass', PASSWORD); await page.click('#sesion-re-ok');
      await page.waitForSelector('#sesion-reingreso', { state: 'detached', timeout: 15000 });
      ok(true, 'U04g reingreso correcto → la capa desaparece');

      const volcado = await page.evaluate(async () => {
        const out = [];
        for (const s of [localStorage, sessionStorage]) for (let i = 0; i < s.length; i++) out.push(s.key(i) + '=' + s.getItem(s.key(i)));
        out.push(document.cookie);
        if (indexedDB.databases) { for (const d of await indexedDB.databases()) out.push('idb:' + d.name); }
        return out.join('\n');
      });
      ok(!volcado.includes(PASSWORD), 'U04h la contraseña no está en localStorage, sessionStorage ni cookies');
      ok(!(await page.content()).includes(PASSWORD), 'U04i la contraseña no está en el DOM');
      ok(await page.locator('#mv-desc').isVisible() && await page.evaluate(() => window._archivos.length) === 1, 'U04j tras reingresar, formulario y adjunto siguen ahí');

      await guardar(page);
      await page.waitForFunction(() => (DB.movimientos || []).some(m => m.desc === 'Reingreso U04' && m.comprobante), null, { timeout: 20000 }).catch(() => {});
      const ps = posts(sb);
      ok(sb.movs.length === 1, 'U04k tras reingresar y guardar: exactamente 1 fila', 'filas=' + sb.movs.length);
      ok(ps.length === 2 && JSON.parse(ps[1].body).id === intento1 && sb.movs[0].id === intento1, 'U04l el segundo Guardar reutilizó el MISMO id del primer intento');
      ok(sb.objetos.size === 1 && Buffer.compare([...sb.objetos.values()][0], PNG) === 0, 'U04m 1 solo objeto en Storage, con el contenido exacto');
      ok(sb.movs[0] && sb.movs[0].comprobante === [...sb.objetos.keys()][0], 'U04n la ruta del adjunto quedó en la fila');
      ctx.close();
    }

    const externos = sbGlobal.flatMap(s => s.externos), prod = sbGlobal.flatMap(s => s.prod);
    console.log('\n▶ Aislamiento');
    ok(prod.length === 0, 'AIS-1 ninguna petición al host de producción', prod.join(', '));
    ok(externos.length === 0, 'AIS-2 ninguna petición a hosts externos no previstos', externos.join(', '));
  } catch (e) {
    fail++; failures.push('excepción: ' + e.message); console.error('❌ Excepción:', e);
  } finally {
    await browser.close(); app.close();
  }

  console.log('\n──────────────────────────────────────────');
  console.log(`Resultado: ${pass} pasados, ${fail} fallidos`);
  if (fail) { console.error('Fallaron: ' + failures.join(' | ')); process.exit(1); }
})();
