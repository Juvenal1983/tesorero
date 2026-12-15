// js/core/sesion.js — Sesión del tesorero: token vigente, renovación única y reintento acotado.
//
// Problema que resuelve ("JWT expired al guardar"):
//   _authToken se copiaba una sola vez al iniciar sesión y se pasaba tal cual a cada
//   llamada. supabase-js renueva su propia sesión, pero la copia quedaba vencida.
//
// Reglas (todas probadas en tests/sesion.test.js y tests/sesion_token_expirado_ui.test.js):
//   1. tokenVigente() entrega el token actual; si está vencido o por vencer, renueva.
//   2. La renovación es de vuelo único: N llamadas concurrentes comparten UNA renovación.
//   3. Una petición se reintenta como máximo UNA vez, y solo si el servidor indica
//      explícitamente que el token expiró. Un 401/403 por permisos (RLS, 42501,
//      firma inválida) NUNCA renueva ni reintenta.
//   4. _authToken se sincroniza cuando Supabase renueva la sesión (onAuthStateChange).
//   5. Si la renovación falla se muestra un reingreso en una capa SOBRE la pantalla
//      actual: no se navega, no se cierra el modal ni se pierde el adjunto. La contraseña
//      solo vive en el input mientras se envía; no se guarda en ningún almacenamiento.
//   6. Reintentar nunca duplica: quien llama reutiliza el mismo cuerpo (mismo id /
//      idempotency_key) y los adjuntos usan una ruta estable con upsert.
//
// Producción (https://www.eltesorero.cl · tmjqzaakzhecbldebyeg) no se toca desde aquí.

(function () {
  'use strict';

  const MARGEN_SEG = 30; // renovar si faltan menos de 30 s para vencer

  let _renovando = null;      // promesa compartida de la renovación en curso
  let _perdida = false;       // true mientras falte reingresar
  const _stats = { renovaciones: 0, reintentos: 0, perdidas: 0 };

  // ── utilidades de token ────────────────────────────────────────────────────
  function _payload(token) {
    try {
      const parte = String(token).split('.')[1];
      if (!parte) return null;
      const b64 = parte.replace(/-/g, '+').replace(/_/g, '/');
      const pad = b64 + '='.repeat((4 - (b64.length % 4)) % 4);
      const txt = (typeof atob === 'function') ? atob(pad) : Buffer.from(pad, 'base64').toString('binary');
      return JSON.parse(decodeURIComponent(escape(txt)));
    } catch (_) { return null; }
  }

  function _ahora() { return (api._reloj ? api._reloj() : Date.now()) / 1000; }

  /** true solo si el token es un JWT con `exp` que ya venció (o vence en < margen). */
  function esExpirado(token, margen) {
    if (!token) return false;
    const p = _payload(token);
    if (!p || typeof p.exp !== 'number') return false; // no se puede saber → no renovar
    return p.exp - _ahora() < (margen == null ? MARGEN_SEG : margen);
  }

  function _leer() { return (typeof _authToken !== 'undefined') ? _authToken : null; }
  function _escribir(t) { if (typeof _authToken !== 'undefined') _authToken = t; }
  function _epoca() { return (typeof _v9SessionId !== 'undefined') ? _v9SessionId : 0; }
  function _anon() { return (typeof SUPA_KEY !== 'undefined') ? SUPA_KEY : null; }

  /**
   * ¿La respuesta dice que el TOKEN expiró? Solo eso autoriza renovar.
   * PostgREST: 401 {"code":"PGRST303","message":"JWT expired"}
   * Storage:   400/401/403 {"message":"exp claim timestamp check failed"} / "jwt expired"
   * Errores de permisos (RLS 42501, "permission denied", firma inválida) NO coinciden.
   */
  function esTokenExpirado(status, cuerpo) {
    if (status !== 400 && status !== 401 && status !== 403) return false;
    const t = String(cuerpo || '');
    if (/row-level security|permission denied|42501|insufficient_privilege/i.test(t)) return false;
    return /jwt expired|PGRST303|exp claim timestamp check failed|token (has )?expired|"exp" claim/i.test(t);
  }

  function _errSesion(msg, causa) {
    const e = new Error('[sesion] ' + msg);
    e.sesionExpirada = true;
    e._sesion = true;
    if (causa) e.causa = causa;
    return e;
  }

  // ── sincronización con supabase-js ─────────────────────────────────────────
  function _sincronizar(token) {
    _escribir(token || null);
    if (token) _perdida = false;
  }

  function iniciar() {
    if (typeof authClient === 'undefined' || !authClient || !authClient.auth) return false;
    if (api._suscrito) return true;
    api._suscrito = true;
    authClient.auth.onAuthStateChange(function (evento, session) {
      // Solo asignaciones: supabase-js no admite llamadas a auth dentro de este callback.
      if (evento === 'SIGNED_OUT') { _escribir(null); return; }
      if (!session || !session.access_token) return;
      if (evento !== 'TOKEN_REFRESHED' && evento !== 'SIGNED_IN' && evento !== 'USER_UPDATED') return;
      // No mezclar usuarios: si hay sesión de app, el token debe ser de esa misma cuenta.
      const authId = (typeof S !== 'undefined' && S && S.session) ? S.session.authId : null;
      if (authId && session.user && session.user.id && session.user.id !== authId) return;
      _sincronizar(session.access_token);
    });
    return true;
  }

  // ── renovación de vuelo único ──────────────────────────────────────────────
  function renovar() {
    if (_renovando) return _renovando;
    const epoca = _epoca();
    const p = (async function () {
      _stats.renovaciones++;
      try {
        if (typeof authClient === 'undefined' || !authClient) throw _errSesion('No hay cliente de autenticación.');
        const r = await authClient.auth.refreshSession();
        const tok = r && r.data && r.data.session && r.data.session.access_token;
        if (!tok || (r && r.error)) {
          throw _errSesion((r && r.error && r.error.message) || 'No se pudo renovar la sesión.', r && r.error);
        }
        if (_epoca() !== epoca) {
          const stale = new Error('[sesion] Sesión cambiada durante la renovación — token descartado.');
          stale._staleSession = true;
          throw stale;
        }
        _sincronizar(tok);
        return tok;
      } catch (e) {
        if (!e._sesion && !e._staleSession) e = _errSesion(e && e.message || 'Error al renovar.', e);
        if (e._sesion) _notificarPerdida(e);
        throw e;
      }
    })();
    _renovando = p;
    p.then(function () {}, function () {}).then(function () { if (_renovando === p) _renovando = null; });
    return p;
  }

  /** Token a usar ahora. `hint` = token que el llamador tenía (puede estar desactualizado). */
  async function tokenVigente(hint) {
    const actual = _leer();
    const anon = _anon();
    let t = hint || actual;
    if (!t) return null;
    if (anon && t === anon) return t;
    // Un hint vencido que ya fue reemplazado por el token sincronizado: usar el actual.
    if (hint && actual && hint !== actual && esExpirado(hint) && !esExpirado(actual)) t = actual;
    if (!esExpirado(t)) return t;
    return renovar();
  }

  /**
   * fetch autenticado. Pone Authorization con el token vigente; si el servidor responde
   * que el token expiró, renueva (una sola vez, compartida) y reintenta UNA vez.
   * El cuerpo debe poder reenviarse (string / Blob / ArrayBuffer); un stream no se reintenta.
   */
  async function fetchAuth(url, opts, hint) {
    opts = opts || {};
    const base = opts.headers || {};
    const propio = Object.keys(base).some(function (k) { return k.toLowerCase() === 'authorization'; });
    if (propio) return fetch(url, opts); // el llamador administra su propia autorización

    const anon = _anon();
    const conAuth = function (tok) { return Object.assign({}, opts, { headers: Object.assign({}, base, { Authorization: 'Bearer ' + tok }) }); };

    const tok = (await tokenVigente(hint)) || anon;
    const res = await fetch(url, conAuth(tok));
    if (res.ok || !tok || tok === anon) return res;

    let cuerpo = '';
    try { cuerpo = await res.clone().text(); } catch (_) {}
    if (!esTokenExpirado(res.status, cuerpo)) return res;                 // permisos u otro error: no renovar
    if (typeof ReadableStream !== 'undefined' && opts.body instanceof ReadableStream) return res;

    const nuevo = await renovar();                                        // lanza si no se pudo renovar
    if (!nuevo || nuevo === tok) return res;                              // nada que reintentar
    _stats.reintentos++;
    return fetch(url, conAuth(nuevo));                                    // único reintento
  }

  // ── pérdida de sesión: reingreso sin perder el formulario ──────────────────
  function _notificarPerdida(err) {
    _perdida = true;
    _stats.perdidas++;
    try { if (typeof window !== 'undefined' && window.dispatchEvent) window.dispatchEvent(new CustomEvent('sesion:expirada', { detail: { motivo: err && err.message } })); } catch (_) {}
    mostrarReingreso();
  }

  function mostrarReingreso() {
    if (typeof document === 'undefined' || !document.body) return;
    if (document.getElementById('sesion-reingreso')) return; // una sola capa
    const email = (typeof S !== 'undefined' && S && S.session && S.session.email) || '';
    const cap = document.createElement('div');
    cap.id = 'sesion-reingreso';
    cap.setAttribute('role', 'dialog');
    cap.setAttribute('aria-modal', 'true');
    cap.style.cssText = 'position:fixed;inset:0;z-index:2147483000;background:rgba(0,0,0,.55);display:flex;align-items:center;justify-content:center;padding:16px;font-family:inherit';
    const esc = function (s) { return String(s || '').replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;'); };
    cap.innerHTML =
      '<div style="background:#fff;color:#222;max-width:380px;width:100%;border-radius:14px;padding:20px;box-shadow:0 10px 40px rgba(0,0,0,.3)">' +
      '<div style="font-size:17px;font-weight:700;margin-bottom:6px">Tu sesión expiró</div>' +
      '<div style="font-size:13px;color:#555;margin-bottom:12px">Vuelve a ingresar para continuar. Lo que estabas escribiendo y tu adjunto se conservan; después pulsa <strong>Guardar</strong> otra vez.</div>' +
      '<input id="sesion-re-email" type="email" readonly value="' + esc(email) + '" style="width:100%;box-sizing:border-box;padding:10px;margin-bottom:8px;border:1px solid #ccc;border-radius:8px;background:#f5f5f5">' +
      '<input id="sesion-re-pass" type="password" autocomplete="current-password" placeholder="Contraseña" style="width:100%;box-sizing:border-box;padding:10px;margin-bottom:8px;border:1px solid #ccc;border-radius:8px">' +
      '<div id="sesion-re-err" style="display:none;color:#b42318;font-size:12px;margin-bottom:8px"></div>' +
      '<div style="display:flex;gap:8px"><button id="sesion-re-ok" type="button" style="flex:1;padding:10px;border:0;border-radius:8px;background:#1d6b4f;color:#fff;font-weight:700;cursor:pointer">Volver a ingresar</button>' +
      '<button id="sesion-re-cerrar" type="button" style="padding:10px 12px;border:1px solid #ccc;border-radius:8px;background:#fff;cursor:pointer">Ahora no</button></div></div>';
    document.body.appendChild(cap);
    const $ = function (id) { return document.getElementById(id); };
    $('sesion-re-cerrar').onclick = function () { cap.remove(); };
    $('sesion-re-ok').onclick = async function () {
      const pass = $('sesion-re-pass').value;
      $('sesion-re-pass').value = '';              // la contraseña no permanece ni en el DOM
      const err = $('sesion-re-err');
      if (!pass) { err.textContent = 'Ingresa tu contraseña.'; err.style.display = ''; return; }
      const btn = $('sesion-re-ok'); btn.disabled = true; btn.textContent = 'Ingresando…';
      try {
        const r = await authClient.auth.signInWithPassword({ email: email, password: pass });
        const tok = r && r.data && r.data.session && r.data.session.access_token;
        if (!tok || r.error) throw new Error((r && r.error && r.error.message) || 'Credenciales incorrectas.');
        const authId = (typeof S !== 'undefined' && S && S.session) ? S.session.authId : null;
        if (authId && r.data.user && r.data.user.id !== authId) {
          try { await authClient.auth.signOut(); } catch (_) {}
          throw new Error('Debes ingresar con la misma cuenta que tenías abierta.');
        }
        _sincronizar(tok);
        cap.remove();
        if (typeof showToast === 'function') showToast('✅ Sesión restablecida. Pulsa Guardar para continuar.');
      } catch (e) {
        err.textContent = (e && e.message) || 'No se pudo ingresar.'; err.style.display = '';
        btn.disabled = false; btn.textContent = 'Volver a ingresar';
      }
    };
    setTimeout(function () { const i = $('sesion-re-pass'); if (i) i.focus(); }, 0);
  }

  const api = {
    MARGEN_SEG: MARGEN_SEG,
    esExpirado: esExpirado,
    esTokenExpirado: esTokenExpirado,
    tokenVigente: tokenVigente,
    renovar: renovar,
    fetchAuth: fetchAuth,
    iniciar: iniciar,
    mostrarReingreso: mostrarReingreso,
    get perdida() { return _perdida; },
    stats: _stats,
    _reloj: null,   // inyectable en pruebas
    _suscrito: false,
  };

  globalThis.Sesion = api;
  // Los scripts son `defer`: authClient (config.js) ya existe cuando este corre.
  iniciar();
})();
