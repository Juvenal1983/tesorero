# Evidencia — sesión del tesorero (JWT expired)

Fecha: 2026-12-15 · Base: `d3f7c7e` · Entorno: simulado (sin red, sin credenciales). Producción intacta; M005, M006 y M007 NO ejecutadas.

## Causa
`_authToken` se copiaba una vez al iniciar sesión y se pasaba tal cual a cada llamada; nadie lo renovaba ni reintentaba ante 401.

## Cambio
- `js/core/sesion.js` (nuevo): `tokenVigente`, `renovar` (vuelo único), `fetchAuth` (un único reintento solo si el servidor dice "token expirado"), sincronización con `onAuthStateChange`, reingreso en capa superpuesta (contraseña nunca almacenada).
- `_v9Fetch`, `guardarPinV9`, `sbFetch`, subida/firma de comprobantes y respaldo automático pasan por `Sesion.fetchAuth`.
- Sin duplicados: `saveMov` reutiliza un id estable entre envíos fallidos; `crearMovimientoV9` resuelve un 409 por el mismo id a la fila existente; cada adjunto tiene ruta estable (`_sid`) con `x-upsert`.

## Resultados
| Suite | Resultado |
|---|---|
| `node tests/sesion.test.js` (funciones reales vía vm) | 28/28 |
| `node tests/sesion_token_expirado_ui.test.js` (Playwright, app real, 2 corridas) | 30/30 y 30/30 |
| `node tests/financiero.test.js` | 46/46 (sin regresión) |
| `node tests/m005_registro_v9.test.js` | 9/9 (sin regresión) |

Control negativo: con `_v9Fetch` sin `Sesion` las pruebas fallan reproduciendo `HTTP 401 {"code":"PGRST303","message":"JWT expired"}`.

## Alcance
Servidor Supabase simulado: demuestra la lógica del cliente, no el comportamiento real de staging. Falta contrastar con el token real del tesorero en staging.
Rutas legadas (`tesorero_datos`: acceso.js listados, integraciones-legacy, guardado `beforeunload`) siguen usando el token directo; no son V9.
