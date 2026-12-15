// js/features/movimientos-guardado.js — extraído de la copia de demostración.
async function saveMov(){
  const desc=document.getElementById('mv-desc').value.trim();
  const monto=parseInt(document.getElementById('mv-monto').value);
  if(!desc||!monto){alert('Completa descripción y monto.');return;}

  const archivosLocales = window._archivos ? [...window._archivos] : [];
  const movData = {
    cursoId:    S.cursoId,
    tipo:       document.getElementById('mv-tipo').value,
    desc,
    monto,
    categoria:  document.getElementById('mv-cat').value,
    fecha:      document.getElementById('mv-fecha').value,
    responsable:document.getElementById('mv-resp').value,
    visible:    document.getElementById('mv-visible').value==='true',
    obs:        document.getElementById('mv-obs').value,
    creadoPor:  S.session?.id||'',
    archivos:   archivosLocales,
    _pendienteStorage: archivosLocales.length > 0,
  };

  // ── V9_RELACIONAL: persistir en Supabase ──────────────────────────────────
  if (typeof V9_RELACIONAL !== 'undefined' && V9_RELACIONAL) {
    if (!S._v9CuentaId) { alert('⚠️ Sesión relacional no inicializada (falta _v9CuentaId).'); return; }
    const btn = document.querySelector('[onclick*="saveMov"]');
    if (btn) { btn.disabled = true; btn.textContent = 'Guardando…'; }
    try {
      // Id estable por envío: si el guardado falla (p. ej. sesión vencida) y el usuario
      // vuelve a pulsar Guardar, se reutiliza el MISMO id → no se crea una segunda fila.
      if (!window._mvIdPendiente) window._mvIdPendiente = uid();
      movData.id = window._mvIdPendiente;
      const dbRow = await crearMovimientoV9(S._v9CuentaId, S.cursoId, movData, _authToken);
      window._mvIdPendiente = null;
      if (!DB.movimientos) DB.movimientos = [];
      if (!DB.movimientos.some(m => m.id === dbRow.id)) {
        DB.movimientos.push(_mapMovimiento({ ...dbRow, archivos: archivosLocales }));
      }
      window._archivos = [];
      closeModal();
      go('movimientos');
      // Subir comprobantes y persistir URLs en PostgreSQL
      if (archivosLocales.length) {
        showToast('⏳ Subiendo comprobante...');
        setTimeout(async () => {
          try {
            const urls = await subirArchivosStorage(archivosLocales, dbRow.id);
            if (!urls?.length) {
              showToast('⚠️ No se pudo subir el comprobante — queda pendiente. Usa "↑ Subir pendientes" para reintentar.');
              return;
            }
            // ── Corrección #3/#5: persistir storagePath, no URL firmada ─────
            // subirArchivosStorage devuelve { storagePath, nombre, tipo } por
            // cada archivo nuevo. La URL firmada se genera on-demand al abrir.
            // Para compatibilidad con datos legados, aceptar también 'url'.
            const todosPersistidos = urls.every(u => u.storagePath || u.url);
            const primerArchivo    = urls.find(u => u.storagePath || u.url) || {};
            // Priorizar storagePath; caer a url si es un archivo legado
            const primerRef = primerArchivo.storagePath || primerArchivo.url || null;

            // Persistir en PostgreSQL: campo archivos (JSONB) + comprobante (storagePath)
            const patchData = { archivos: urls };
            if (primerRef) patchData.comprobante = primerRef;
            await actualizarMovimientoV9(S._v9CuentaId, dbRow.id, patchData, _authToken);

            // Actualizar caché local solo tras confirmación del servidor
            const idx = (DB.movimientos||[]).findIndex(m => m.id === dbRow.id);
            if (idx >= 0) {
              DB.movimientos[idx].archivos   = urls;
              if (primerRef) DB.movimientos[idx].comprobante = primerRef;
              if (todosPersistidos) delete DB.movimientos[idx]._pendienteStorage;
            }
            showToast(todosPersistidos ? '✅ Comprobante guardado correctamente' : '⚠️ Comprobante guardado parcialmente');
            go('movimientos');
          } catch(e) {
            console.warn('[saveMov v9] Error subiendo/persistiendo comprobante:', e);
            showToast('⚠️ Error al guardar comprobante: ' + (e.message || e));
          }
        }, 500);
      }
    } catch (err) {
      console.error('[saveMov v9]', err);
      if (err && err.sesionExpirada) {
        // El formulario y el adjunto siguen intactos; el reingreso aparece sobre la pantalla.
        showToast('🔒 Tu sesión expiró. Vuelve a ingresar y pulsa Guardar otra vez (no se perdió nada).', '#E24B4A');
      } else {
        showToast('❌ Error al guardar movimiento: ' + (err.message || err), '#E24B4A');
      }
      if (btn) { btn.disabled = false; btn.textContent = 'Guardar'; }
    }
    return;
  }
  // ── legado: blob local ────────────────────────────────────────────────────
  if(!DB.movimientos) DB.movimientos=[];
  const movId = uid();
  const mov = { id:movId, ...movData };
  DB.movimientos.push(mov);
  window._archivos = [];
  saveDB();
  closeModal();
  go('movimientos');
  if(archivosLocales.length){
    showToast('⏳ Subiendo comprobante...');
    setTimeout(async ()=>{
      try{
        const urls = await subirArchivosStorage(archivosLocales, movId);
        const idx = (DB.movimientos||[]).findIndex(m=>m.id===movId);
        if(idx>=0 && urls && urls.length){
          const todosConUrl = urls.every(u=>u.url);
          DB.movimientos[idx].archivos = urls;
          if(todosConUrl) delete DB.movimientos[idx]._pendienteStorage;
          saveDB();
          if(todosConUrl){ showToast('✅ Comprobante subido correctamente'); }
          else { showToast('⚠️ Comprobante guardado localmente — pendiente de subir'); }
          go('movimientos');
        } else {
          showToast('⚠️ No se pudo subir el comprobante — queda pendiente. Usa "↑ Subir pendientes" para reintentar.');
        }
      }catch(e){
        console.warn('Error subiendo comprobante:', e);
        showToast('⚠️ Error al subir comprobante — queda pendiente');
      }
    }, 500);
  }
}

function bindModal(){ /* bindings done inline via onclick */ }

// ─── COMPROBANTES ────────────────────────────────────────────────────
// Devuelve siempre un array de {data,nombre,tipo}, compatible con formato antiguo
