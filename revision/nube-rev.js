// nube-rev.js — App de revisiones AC·LLAR conectada a la nube (Supabase)
// ---------------------------------------------------------------------------
// La app sigue funcionando igual en el móvil. Lo que cambia por debajo:
//  · Login (el mismo usuario que el cockpit).
//  · La flota y las bajas vienen del cockpit.
//  · Al guardar, la revisión queda en el móvil y se sube sola a la nube en
//    cuanto hay conexión (cola "pendiente de subir"). Sin cobertura no se pierde.
//  · Las fotos se suben al almacenamiento de la nube; en la revisión quedan
//    como referencia 'sb:<ruta>' y se descargan cuando hacen falta.
//  · El historial es compartido entre todos los usuarios.
//  · El número de OT (N) lo asigna la nube, sin repetir entre dispositivos.
//  · Cada revisión nueva queda "pendiente de confirmar" para el cockpit.
// ---------------------------------------------------------------------------
(function () {
  const SB_URL = "https://mvpibmwvmluxstitecqc.supabase.co";
  const SB_KEY = "sb_publishable_hfgeruPRIDzswATlpbi3ww_ohEzZap0";
  const AUTH_KEY = "sb-mvpibmwvmluxstitecqc-auth-token";
  const MAIN_DOC = "ac-cockpit-data-v1";
  const BUCKET = "revisiones";
  const sb = window.supabase.createClient(SB_URL, SB_KEY, { auth: { persistSession: true, autoRefreshToken: true } });

  const Nube = window.Nube = { sb, user: "", syncing: false, lastSync: null, error: null, ready: false };
  const isRef = (p) => typeof p === "string" && p.startsWith("sb:");
  const online = () => navigator.onLine !== false;
  const esc = (s) => String(s == null ? "" : s).replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;").replace(/"/g, "&quot;");

  // ================= base de datos local (añade almacén de fotos) =================
  window.openDB = function () {
    return new Promise((resolve, reject) => {
      if (dbInstance) { resolve(dbInstance); return; }
      const req = indexedDB.open(DB_NAME, 2);
      req.onupgradeneeded = (e) => {
        const db = e.target.result;
        if (!db.objectStoreNames.contains("inspections")) db.createObjectStore("inspections", { keyPath: "id" });
        if (!db.objectStoreNames.contains("cache")) db.createObjectStore("cache", { keyPath: "vehId" });
        if (!db.objectStoreNames.contains("meta")) db.createObjectStore("meta", { keyPath: "key" });
        if (!db.objectStoreNames.contains("photos")) db.createObjectStore("photos", { keyPath: "path" });
      };
      req.onsuccess = (e) => { dbInstance = e.target.result; resolve(dbInstance); };
      req.onerror = (e) => reject(e.target.error);
    });
  };
  const metaGet = async (k) => { try { const m = await dbGet("meta", k); return m ? m.value : undefined; } catch { return undefined; } };
  const metaSet = (k, v) => dbPut("meta", { key: k, value: v });

  // ================= fotos =================
  async function sha1(str) {
    const buf = await crypto.subtle.digest("SHA-1", new TextEncoder().encode(str));
    return [...new Uint8Array(buf)].map((b) => b.toString(16).padStart(2, "0")).join("");
  }
  function dataUrlToBlob(dataUrl) {
    const i = dataUrl.indexOf(",");
    const head = dataUrl.slice(0, i), raw = dataUrl.slice(i + 1);
    const mime = (head.match(/data:([^;,]+)/) || [])[1] || "image/jpeg";
    // Tolerante: quita espacios/saltos, convierte base64 "url-safe" y completa el relleno.
    // (Una foto con base64 mal formado bloqueaba la subida de toda la revisión: AC-323, 14-oct-2026.)
    let b64 = /;base64/i.test(head) ? raw : btoa(unescape(encodeURIComponent(decodeURIComponent(raw))));
    b64 = b64.replace(/[\s]/g, "").replace(/-/g, "+").replace(/_/g, "/").replace(/[^A-Za-z0-9+/=]/g, "").replace(/=+$/, "");
    if (b64.length % 4 === 1) b64 = b64.slice(0, -1);
    while (b64.length % 4) b64 += "=";
    const bin = atob(b64); const u = new Uint8Array(bin.length);
    for (let i = 0; i < bin.length; i++) u[i] = bin.charCodeAt(i);
    return new Blob([u], { type: mime });
  }
  const blobToDataUrl = (blob) => new Promise((res, rej) => { const r = new FileReader(); r.onload = () => res(r.result); r.onerror = rej; r.readAsDataURL(blob); });
  const NO_PHOTO = "data:image/svg+xml," + encodeURIComponent('<svg xmlns="http://www.w3.org/2000/svg" width="200" height="200"><rect width="200" height="200" fill="#F1F5F9"/><text x="100" y="92" font-size="13" text-anchor="middle" fill="#64748B" font-family="sans-serif">Foto en la OT de OneDrive</text><text x="100" y="115" font-size="10" text-anchor="middle" fill="#94A3B8" font-family="sans-serif">(más de 45 días) o sin conexión</text></svg>');

  // keepLocal=false: no guardar copia en el móvil (historial antiguo importado).
  // Ninguna llamada de red puede quedarse colgada: con mala cobertura una subida podía no
  // terminar nunca y bloquear toda la sincronización hasta reiniciar la app (AC-323, 14-oct-2026).
  const conTiempo = (p, ms, que) => Promise.race([p, new Promise((_, rej) => setTimeout(() => rej(new Error("Tiempo agotado (" + que + "): se reintentará")), ms))]);
  async function uploadPhoto(recId, dataUrl, keepLocal = true) {
    if (isRef(dataUrl) || typeof dataUrl !== "string" || !dataUrl.startsWith("data:")) return dataUrl;
    const path = recId + "/" + (await sha1(dataUrl)) + ".jpg";
    // La caché local de fotos es solo una optimización: si el almacenamiento del móvil no
    // responde (lleno o bloqueado), se sigue adelante sin ella en vez de quedarse esperando.
    const cached = await conTiempo(dbGet("photos", path), 5000, "cach\u00E9").catch(() => null);
    if (!(cached && cached.up)) {
      let blob;
      try { blob = dataUrlToBlob(dataUrl); } catch (e) {
        // Foto dañada en el móvil: no se puede recuperar. Se descarta ESA foto y la revisión sube igual.
        console.warn("[revisiones] foto dañada descartada", path, e);
        try { diag({ paso: "foto-danada", id: recId, len: dataUrl.length, head: dataUrl.slice(0, 40), msg: String(e && e.message || e) }); } catch (x) {}
        return null;
      }
      const { error } = await conTiempo(sb.storage.from(BUCKET).upload(path, blob, { contentType: "image/jpeg", upsert: true }), 90000, "foto");
      if (error) throw error;
      await conTiempo(dbPut("photos", keepLocal ? { path, data: dataUrl, up: true, at: Date.now() } : { path, up: true, at: Date.now() }), 5000, "cach\u00E9").catch((e) => console.warn("[revisiones] cach\u00E9 de foto", e));
    }
    return "sb:" + path;
  }
  // Reduce una foto ya hecha (para el historial antiguo, que se guardó a 2000 px).
  const recompress = (dataUrl, maxPx, q) => new Promise((resolve) => {
    if (isRef(dataUrl) || typeof dataUrl !== "string" || !dataUrl.startsWith("data:image")) return resolve(dataUrl);
    const img = new Image();
    img.onload = () => {
      try {
        const sc = Math.min(maxPx / img.width, maxPx / img.height, 1);
        const cv = document.createElement("canvas");
        cv.width = Math.round(img.width * sc); cv.height = Math.round(img.height * sc);
        cv.getContext("2d").drawImage(img, 0, 0, cv.width, cv.height);
        const out = cv.toDataURL("image/jpeg", q);
        resolve(out.length < dataUrl.length ? out : dataUrl);
      } catch (e) { resolve(dataUrl); }
    };
    img.onerror = () => resolve(dataUrl);
    img.src = dataUrl;
  });
  async function resolvePhoto(p) {
    if (!isRef(p)) return p;
    const path = p.slice(3);
    // La caché local de fotos es solo una optimización: si el almacenamiento del móvil no
    // responde (lleno o bloqueado), se sigue adelante sin ella en vez de quedarse esperando.
    const cached = await conTiempo(dbGet("photos", path), 5000, "cach\u00E9").catch(() => null);
    if (cached && cached.data) return cached.data;
    if (!online()) return NO_PHOTO;
    try {
      const { data, error } = await sb.storage.from(BUCKET).download(path);
      if (error) throw error;
      const url = await blobToDataUrl(new Blob([data], { type: "image/jpeg" }));
      await dbPut("photos", { path, data: url, up: true, at: Date.now() });
      return url;
    } catch (e) { return NO_PHOTO; }
  }
  // Aplica fn a todas las fotos de una revisión (o de una entrada de caché).
  async function mapPhotos(rec, fn) {
    const r = JSON.parse(JSON.stringify(rec));
    const arr = async (a) => (Array.isArray(a) ? (await Promise.all(a.map(fn))).filter((x) => x != null) : a);
    if (Array.isArray(r.genPhotos)) r.genPhotos = await arr(r.genPhotos);
    for (const d of r.dmgs || []) { if (d.photos) d.photos = await arr(d.photos); if (d.d && d.d.photos) d.d.photos = await arr(d.d.photos); }
    for (const k of Object.keys(r.itemsSnapshot || {})) { const it = r.itemsSnapshot[k]; if (it && it.d && it.d.photos) it.d.photos = await arr(it.d.photos); }
    return r;
  }
  const hydrate = (rec) => mapPhotos(rec, resolvePhoto);

  // Red de seguridad: cualquier <img> que se pinte con una referencia "sb:"
  // (p. ej. la caché de "daños previos" reconstruida tras una sincronización)
  // se resuelve al vuelo con la foto real (móvil o nube).
  const BLANK_IMG = "data:image/gif;base64,R0lGODlhAQABAIAAAP///wAAACH5BAEAAAAALAAAAAABAAEAAAICRAEAOw==";
  function fixImg(img) {
    const ref = img.getAttribute("src");
    if (!ref || !ref.startsWith("sb:")) return;
    img.dataset.sbRef = ref;
    img.src = BLANK_IMG;
    resolvePhoto(ref).then((url) => { if (img.dataset.sbRef === ref) img.src = url; });
  }
  new MutationObserver((muts) => {
    for (const m of muts) {
      if (m.type === "attributes") { if (m.target.tagName === "IMG") fixImg(m.target); continue; }
      for (const n of m.addedNodes) {
        if (n.nodeType !== 1) continue;
        if (n.tagName === "IMG") fixImg(n);
        else if (n.querySelectorAll) n.querySelectorAll('img[src^="sb:"]').forEach(fixImg);
      }
    }
  }).observe(document.documentElement, { childList: true, subtree: true, attributes: true, attributeFilter: ["src"] });
  document.querySelectorAll('img[src^="sb:"]').forEach(fixImg);

  // ================= caché de daños (sale del historial) =================
  function recomputeCache() {
    const latest = {};
    for (const r of state.records) {
      if (!r.veh || !r.veh.id) continue;
      const cur = latest[r.veh.id];
      if (!cur || new Date(r.date) > new Date(cur.date)) latest[r.veh.id] = r;
    }
    state.cache = {};
    for (const [vehId, r] of Object.entries(latest)) {
      if (r.dmgs && r.dmgs.length) {
        state.cache[vehId] = { vehId, date: r.date, plate: r.veh.plate, dmgs: r.dmgs.map((d) => ({ code: d.c, name: d.name, d: { ty: d.ty, gr: d.gr, rep: d.rep, pt: d.pt, fc: d.fc, photos: d.photos || [] } })) };
      }
    }
  }
  function sortRecords() { state.records.sort((a, b) => new Date(b.date) - new Date(a.date)); }
  function setLocal(rec) {
    const i = state.records.findIndex((x) => x.id === rec.id);
    if (i >= 0) state.records[i] = rec; else state.records.push(rec);
  }
  const stripLocal = (r) => { const o = { ...r }; for (const k of Object.keys(o)) if (k.startsWith("_")) delete o[k]; return o; };
  const pendingCount = () => state.records.filter((r) => r._sync === "pendiente" || r._sync === "borrar").length;
  function softRender() { if (state.view === "home" || state.view === "settings") render(); else refreshPill(); }

  // ================= subida =================
  // Diagnóstico remoto: qué ve el móvil al intentar subir (solo lo lee el administrador).
  const diag = (info) => { try { Promise.resolve(sb.from("rev_diag").insert({ device: typeof EQUIPO !== "undefined" ? EQUIPO : "", info: { v: 18, ...info } })).catch(() => {}); } catch (e) {} };
  async function push() {
    // Red de seguridad: si una subida anterior quedó "colgada" más de 5 min, se libera.
    if (Nube.syncing && Nube.syncingSince && Date.now() - Nube.syncingSince > 300000) Nube.syncing = false;
    if (Nube.syncing || !online() || !Nube.user) return;
    Nube.syncing = true; Nube.syncingSince = Date.now(); refreshPill();
    try {
      const queue = state.records.filter((r) => r._sync === "pendiente" || r._sync === "borrar").sort((a, b) => new Date(a.date) - new Date(b.date));
      const hoy = state.records.filter((r) => String(r.date || "").slice(0, 10) >= new Date(Date.now() - 2 * 864e5).toISOString().slice(0, 10));
      diag({ paso: "inicio", cola: queue.map((r) => ({ id: r.id, veh: r.veh && r.veh.id, sync: r._sync })), recientes: hoy.map((r) => ({ id: r.id, veh: r.veh && r.veh.id, sync: r._sync, estado: r._estado, rev: r.revNum })), total: state.records.length });
      for (const rec of queue) {
        let paso = "fotos";
        try {
          if (rec._sync === "borrar") {
            const { error } = await sb.from("revisiones").update({ deleted: true }).eq("id", rec.id);
            if (error) throw error;
            await dbDelete("inspections", rec.id);
            state.records = state.records.filter((x) => x.id !== rec.id);
            continue;
          }
          const src = rec._historica ? await mapPhotos(rec, (p) => recompress(p, 1600, 0.75)) : rec;
          const withRefs = await mapPhotos(src, (p) => uploadPhoto(rec.id, p, !rec._historica));
          paso = "preparar";
          const payload = stripLocal(withRefs);
          delete payload.revNum;
          paso = "guardar";
          const { data, error } = await conTiempo(sb.rpc("guardar_revision", {
            p_id: rec.id, p_veh: rec.veh.id, p_fecha: rec.date, p_data: payload,
            p_historica: !!rec._historica, p_revnum: rec.revNum != null ? rec.revNum : null,
          }), 60000, "guardar");
          if (error) throw error;
          // Si mientras subía se volvió a editar, no pisar la versión nueva.
          const now = state.records.find((x) => x.id === rec.id);
          if (now && now !== rec && now._sync === "pendiente" && now._rev !== rec._rev) continue;
          const done = { ...withRefs, revNum: data.revnum, _estado: data.estado, _inspector: rec._inspector || Nube.user, _sync: "ok" };
          setLocal(done);
          await conTiempo(dbPut("inspections", done), 10000, "guardar en el m\u00F3vil").catch((e) => console.warn("[revisiones] guardar local", e));
        } catch (e) {
          Nube.error = (e && e.message) || String(e);
          console.warn("[revisiones] no se pudo subir", rec.id, e);
          diag({ paso: "error", en: paso, id: rec.id, veh: rec.veh && rec.veh.id, msg: Nube.error, stack: String((e && e.stack) || "").slice(0, 800) });
        }
      }
      if (!state.records.some((r) => r._sync === "pendiente")) Nube.error = null;
      sortRecords(); recomputeCache();
    } finally {
      Nube.syncing = false; Nube.lastSync = new Date();
      softRender();
    }
  }

  // ================= bajada =================
  async function pullFleet() {
    const { data, error } = await sb.from("cockpit_items").select("data,deleted").eq("doc", MAIN_DOC).eq("col", "vehicles");
    if (error) throw error;
    const vs = (data || []).filter((r) => !r.deleted && r.data && r.data.id).map((r) => r.data);
    if (!vs.length) return;
    state.fleet = vs.map((v) => ({ id: v.id, plate: v.plate || "", vin: v.vin || "", brand: v.brand || "", model: v.model || "", sede: v.location || "" }));
    state.bajas = {}; for (const v of vs) if (v.baja) state.bajas[v.id] = true;
    await metaSet("fleet", state.fleet); await metaSet("bajas", state.bajas);
  }
  async function pullOffsets() {
    const { data, error } = await sb.from("rev_offsets").select("veh_id,offset");
    if (error) throw error;
    state.revOffsets = {}; for (const r of data || []) state.revOffsets[r.veh_id] = r.offset;
    await metaSet("revOffsets", state.revOffsets);
  }
  async function pullRevisiones() {
    let cursor = await metaGet("cursor");
    const since = cursor ? new Date(new Date(cursor).getTime() - 15000).toISOString() : null;
    const PAGE = 200;
    for (let from = 0; ; from += PAGE) {
      let q = sb.from("revisiones").select("id,veh_id,revnum,estado,inspector,data,deleted,updated_at");
      if (since) q = q.gt("updated_at", since);
      const { data, error } = await q.order("updated_at").order("id").range(from, from + PAGE - 1);
      if (error) throw error;
      for (const row of data || []) {
        if (!cursor || row.updated_at > cursor) cursor = row.updated_at;
        const id = Number(row.id);
        const local = state.records.find((x) => x.id === id);
        if (local && (local._sync === "pendiente" || local._sync === "borrar")) continue; // lo de este móvil manda hasta subirlo
        if (row.deleted) {
          if (local) { await dbDelete("inspections", id).catch(() => {}); state.records = state.records.filter((x) => x.id !== id); }
          continue;
        }
        const rec = { ...row.data, id, revNum: row.revnum, _estado: row.estado, _inspector: row.inspector, _sync: "ok" };
        await dbPut("inspections", rec);
        setLocal(rec);
      }
      if (!data || data.length < PAGE) break;
    }
    if (cursor) await metaSet("cursor", cursor);
  }
  async function pull() {
    if (!online() || !Nube.user) return;
    try {
      await pullFleet();
      await pullOffsets().catch(() => {});
      await pullRevisiones();
      sortRecords(); recomputeCache();
      Nube.lastSync = new Date();
    } catch (e) {
      console.warn("[revisiones] no se pudo actualizar", e);
    }
    softRender();
  }
  async function syncAll() { await push(); await pull(); }
  Nube.sync = syncAll;
  Nube.diag = diag;

  // Limpieza: las fotos guardadas en el móvil de hace más de 30 días ya están en la nube.
  async function cleanupLocalPhotos() {
    try {
      const all = await dbGetAll("photos");
      const limit = Date.now() - 30 * 864e5;
      for (const p of all) if (p.up && p.at < limit) await dbDelete("photos", p.path);
    } catch {}
  }

  // ================= indicador de estado =================
  function pillHtml() {
    const n = pendingCount();
    let txt, bg, fg;
    if (!online()) { txt = n ? "Sin conexión · " + n + " por subir" : "Sin conexión"; bg = "#FEF3C7"; fg = "#92400E"; }
    else if (Nube.syncing) { txt = "Subiendo…"; bg = "#FFEDD5"; fg = "#9A3412"; }
    else if (n) { txt = "" + n + " por subir" + (Nube.error ? " · error (toca)" : ""); bg = "#FEE2E2"; fg = "#991B1B"; }
    else { txt = "Al día"; bg = "#DCFCE7"; fg = "#166534"; }
    return `<span id="nube-pill" data-action="sync-now" style="display:inline-block;margin-top:4px;font-size:11px;font-weight:700;padding:3px 8px;border-radius:10px;background:${bg};color:${fg};cursor:pointer">${txt}</span>`;
  }
  function refreshPill() { const el = document.getElementById("nube-pill"); if (el) el.outerHTML = pillHtml(); }
  window.nubePill = pillHtml;
  window.syncBadge = function (r) {
    let b = "";
    if (r._sync === "pendiente") b = `<span style="background:#FEE2E2;color:#991B1B">Pendiente de subir</span>`;
    else if (r._estado === "pendiente") b = `<span style="background:#FFEDD5;color:#9A3412">En el cockpit · por confirmar</span>`;
    else if (r._estado === "editada") b = `<span style="background:#FEF3C7;color:#92400E">Editada · por confirmar</span>`;
    else if (r._estado === "confirmada") b = `<span style="background:#DCFCE7;color:#166534">Confirmada en cockpit</span>`;
    const who = r._inspector ? `<span style="background:#F1F5F9;color:#475569">${esc(String(r._inspector).split("@")[0])}</span>` : "";
    return `<div style="display:flex;gap:6px;flex-wrap:wrap;margin-top:4px;font-size:11px;font-weight:700">${b.replace(/<span style="/, '<span style="padding:2px 7px;border-radius:6px;')}${who.replace(/<span style="/, '<span style="padding:2px 7px;border-radius:6px;')}</div>`;
  };

  // ================= funciones de la app que cambian =================
  // Guardar: igual que antes, pero queda en cola para subir a la nube.
  window.saveInspection = async function () {
    const c = state.currentInsp;
    const items = c.items;
    const dmgList = Object.entries(items).filter(([, v]) => v && v.s === "dmg");
    const missB = EQB.filter((e) => c.equip[e.id] === "miss");
    const missO = EQO.filter((e) => c.optInc[e.id] && c.optRet[e.id] === "miss");
    const missAll = [...missB, ...missO];
    const now = new Date().toISOString();
    const prev = state.records.find((r) => r.id === c.id);
    const insp = {
      id: c.id, date: c.date, startedAt: c.startedAt || c.date,
      finishedAt: c.finishedAt || now,
      editedAt: state.editingId ? now : undefined,
      revNum: c.revNum, veh: c.veh, fuel: c.fuel, km: c.km != null ? c.km : null, notes: c.notes || "",
      ag: c.ag, equip: c.equip, optInc: c.optInc, optRet: c.optRet, genPhotos: c.genPhotos,
      itemsSnapshot: JSON.parse(JSON.stringify(items)),
      dmgs: dmgList.map(([code, v]) => ({ c: code, name: (ALL.find((i) => i.code === code) || {}).name, ...v.d })),
      miss: missAll.map((e) => e.name),
      stats: {
        tot: ALL.length, rev: Object.keys(items).length,
        ok: Object.values(items).filter((i) => i && i.s === "ok").length,
        dmg: dmgList.length, na: Object.values(items).filter((i) => i && i.s === "na").length, miss: missAll.length,
      },
      _sync: "pendiente", _rev: Date.now(),
      _estado: prev ? prev._estado : undefined,
      _inspector: (prev && prev._inspector) || Nube.user,
      _historica: prev ? prev._historica : undefined,
    };
    try {
      await dbPut("inspections", insp);
      setLocal(insp); sortRecords(); recomputeCache();
      toast(online() ? "Guardada · subiendo a la nube…" : "Guardada en el móvil · se subirá al tener conexión", "ok");
      state.currentInsp = null; state.editingId = null; state.view = "home"; state.tab = "history";
      render();
      if (window.Borrador) Borrador.limpiar(); // ya está guardada: el borrador sobra
      push();
    } catch (e) {
      toast("Error al guardar: " + (e.message || e), "err");
    }
  };

  window.deleteRecord = async function (id) {
    const rec = state.records.find((r) => r.id === id);
    if (!rec) return;
    const aviso = rec._estado === "confirmada" ? "\n\nOjo: esta OT ya está confirmada en el cockpit. Borrarla aquí NO quita sus daños del cockpit." : "";
    if (!(await uiConfirm("¿Borrar esta inspección para todos los usuarios? No se puede deshacer." + aviso, {ok:'Borrar',danger:true}))) return;
    const mark = { ...rec, _sync: "borrar" };
    await dbPut("inspections", mark);
    setLocal(mark); recomputeCache();
    toast("Borrada", "ok");
    render();
    push();
  };

  const origLoadRecord = window.loadRecord;
  window.loadRecord = async function (r) {
    toast("Cargando fotos…");
    const full = await hydrate(r);
    if (state.cache[r.veh.id]) state.cache[r.veh.id] = await hydrate(state.cache[r.veh.id]);
    return origLoadRecord(full);
  };
  const origNewInspection = window.newInspection;
  window.newInspection = async function (veh) {
    if (state.cache[veh.id]) state.cache[veh.id] = await hydrate(state.cache[veh.id]);
    return origNewInspection(veh);
  };

  window.downloadReport = async function (r) {
    if (r.revNum == null && r._estado !== "historica") {
      toast("Esta OT aún no tiene número: se asigna al subirla a la nube. Prueba de nuevo con conexión.", "err");
      if (online()) push();
      return;
    }
    try {
      toast("Preparando OT…");
      const full = await hydrate(r);
      const html = buildExportHTML(full, r.revNum);
      const fname = `OT · ${r.veh?.id || "SIN-ID"} · ${r.veh?.plate || ""}${r.revNum != null ? " (" + r.revNum + ")" : ""}.html`;
      downloadBlob(new Blob([html], { type: "text/html;charset=utf-8" }), fname);
      toast("Descargado como " + fname, "ok");
    } catch (e) { toast("Error: " + (e.message || e), "err"); }
  };

  // Presencia: identifica el equipo (navegador) de forma estable y avisa cada 2 min.
  const EQUIPO = (() => {
    const u = navigator.userAgent || "";
    const os = /Android/.test(u) ? "Android" : /iPhone|iPad/.test(u) ? "iPhone" : /Windows/.test(u) ? "Windows" : /Mac OS/.test(u) ? "Mac" : /Linux/.test(u) ? "Linux" : "Equipo";
    const br = /Edg\//.test(u) ? "Edge" : /SamsungBrowser/.test(u) ? "Samsung" : /Chrome\//.test(u) ? "Chrome" : /Firefox\//.test(u) ? "Firefox" : /Safari\//.test(u) ? "Safari" : "";
    let id = "";
    try { id = localStorage.getItem("acllar_equipo") || ""; if (!id) { id = Math.random().toString(36).slice(2, 7); localStorage.setItem("acllar_equipo", id); } } catch (e) { id = "?"; }
    return (os + (br ? " " + br : "") + " · " + id).slice(0, 40);
  })();
  const esAdmin = () => String(Nube.user || "").trim().toLowerCase() === "sebastian@ac-llar.com";
  window.acRevEsAdmin = esAdmin;

  // ================= gestión de cuentas (solo admin) =================
  // Backend compartido con el cockpit: RPC admin_cuentas / tabla perfiles /
  // Edge Function admin-cuentas. Aquí solo va la pantalla.
  const ROLES_CUENTA = [
    { id: "taller", label: "Administrador/Taller", desc: "ve todo; también revisiones" },
    { id: "comercial", label: "Comercial", desc: "solo Casos, Calendario, Garantías y Expedientes nuevos; sin revisiones" },
    { id: "alquiler", label: "Alquiler", desc: "pestaña Alquiler del cockpit y app de revisiones" },
  ];
  const ADMIN_EMAIL = "sebastian@ac-llar.com";
  Nube.cuentas = {
    async listar() {
      const { data, error } = await sb.rpc("admin_cuentas");
      if (error) throw new Error(error.message);
      const { data: perf } = await sb.from("perfiles").select("email,rol");
      const roles = {}; for (const p of perf || []) roles[p.email] = p.rol;
      return (data || []).map((u) => ({ ...u, rol: String(u.email || "").toLowerCase() === ADMIN_EMAIL ? "admin" : roles[String(u.email || "").toLowerCase()] || null }));
    },
    async setRol(email, rol) {
      const { error } = await sb.from("perfiles").upsert({ email: String(email).toLowerCase(), rol });
      if (error) throw new Error(error.message);
    },
    async accion(body) {
      const { data, error } = await sb.functions.invoke("admin-cuentas", { body });
      if (error) { let msg = error.message; try { const j = error.context && (await error.context.json()); if (j && j.error) msg = j.error; } catch (e) {} throw new Error(msg); }
      if (data && data.error) throw new Error(data.error);
      return data;
    },
  };

  // Pinta/repinta la lista de usuarios dentro de #usuarios-box (en Ajustes).
  window.renderUsuarios = async function () {
    const box = document.getElementById("usuarios-box");
    if (!box || !esAdmin()) return;
    const hace = (d) => { if (!d) return "nunca"; const m = Math.round((Date.now() - Date.parse(d)) / 60000); if (m < 1) return "ahora mismo"; if (m < 60) return "hace " + m + " min"; const h = Math.round(m / 60); if (h < 24) return "hace " + h + " h"; return new Date(d).toLocaleDateString("es-ES", { day: "2-digit", month: "short" }); };
    const fecha = (d) => d ? new Date(d).toLocaleDateString("es-ES", { day: "2-digit", month: "short", year: "numeric" }) : "—";
    const appNom = (a) => a === "revisiones" ? "App revisiones" : a === "cockpit" ? "Cockpit" : (a || "");
    const estado = (u) => {
      if (u.desactivada) return { c: "#9CA3AF", t: "Desactivada" };
      const m = u.visto ? (Date.now() - Date.parse(u.visto)) / 60000 : Infinity;
      if (m <= 3) return { c: "var(--OK)", t: "Activa ahora" };
      if (m <= 30) return { c: "var(--WA)", t: "Activa hace poco" };
      return { c: "#9CA3AF", t: "Sin actividad reciente" };
    };
    let lista;
    try { lista = await Nube.cuentas.listar(); }
    catch (e) { box.innerHTML = `<div class="set-err">No se pudo cargar: ${esc(e.message || e)}</div>`; return; }
    const yo = String(Nube.user || "").toLowerCase();
    const optRol = (sel) => ROLES_CUENTA.map((r) => `<option value="${r.id}"${sel === r.id ? " selected" : ""}>${r.label}</option>`).join("");
    const filas = (lista || []).map((u) => {
      const e = estado(u); const esYo = (u.email || "").toLowerCase() === yo; const esAdm = u.rol === "admin";
      const rolCtrl = esAdm
        ? `<span style="font-size:12px;font-weight:700;color:var(--P)">Administrador</span>`
        : `<select data-ucrol="${esc(u.email)}" style="padding:7px 8px;border-radius:9px;border:1px solid ${u.rol ? "var(--BD)" : "var(--DM)"};background:var(--WH);color:${u.rol ? "var(--TX)" : "var(--DM)"};font-size:13px;font-weight:700">${u.rol ? "" : '<option value="">Sin permisos</option>'}${optRol(u.rol)}</select>`;
      return `<div style="border:1px solid var(--BD);border-radius:12px;padding:12px 14px;margin-bottom:10px;opacity:${u.desactivada ? ".65" : "1"}">
        <div style="display:flex;justify-content:space-between;align-items:center;gap:10px;flex-wrap:wrap">
          <div style="display:flex;align-items:center;gap:8px;min-width:0">
            <span title="${esc(e.t)}" style="width:9px;height:9px;border-radius:50%;background:${e.c};flex-shrink:0"></span>
            <span style="font-size:14px;font-weight:700;word-break:break-all">${esc(u.email)}</span>
            ${esYo ? '<span style="font-size:10.5px;font-weight:700;color:var(--P);border:1px solid var(--BD);border-radius:999px;padding:1px 7px">tú</span>' : ""}
          </div>
          <div style="display:flex;gap:6px;flex-wrap:wrap;align-items:center">
            ${rolCtrl}
            <button data-ucpw="${esc(u.email)}" data-ucid="${u.id}" style="padding:7px 10px;border-radius:9px;border:1px solid var(--BD);background:var(--WH);color:var(--TX);font-size:12.5px;font-weight:700">Contraseña</button>
            ${esYo ? "" : `<button data-ucban="${u.id}" data-ucbanv="${u.desactivada ? "reactivar" : "desactivar"}" data-ucmail="${esc(u.email)}" style="padding:7px 10px;border-radius:9px;border:1px solid ${u.desactivada ? "var(--BD)" : "var(--DM)"};background:var(--WH);color:${u.desactivada ? "var(--TX)" : "var(--DM)"};font-size:12.5px;font-weight:700">${u.desactivada ? "Reactivar" : "Desactivar"}</button>`}
          </div>
        </div>
        <div style="font-size:12px;color:var(--GR);margin-top:6px;line-height:1.6">
          <span style="color:${e.c};font-weight:700">${esc(e.t)}</span>${u.visto ? ` · visto ${hace(u.visto)} en ${appNom(u.app)}` : ""}<br>
          Último acceso: ${fecha(u.ultimo_login)} · Creada: ${fecha(u.creada)}
        </div>
      </div>`;
    }).join("");
    const nHab = (lista || []).filter((u) => !u.desactivada).length;
    box.innerHTML = `
      <div style="font-size:12.5px;color:var(--GR);margin-bottom:10px">${nHab} cuenta${nHab === 1 ? "" : "s"} activa${nHab === 1 ? "" : "s"} · cockpit y app de revisiones</div>
      <div id="uc-msg"></div>
      ${filas}
      <div style="border-top:1px solid var(--BD);margin-top:14px;padding-top:14px">
        <div style="font-size:14px;font-weight:700;margin-bottom:8px">Crear usuario</div>
        <input id="uc-email" type="email" placeholder="email@ac-llar.com" autocomplete="off" style="width:100%;padding:10px;border:1px solid var(--BD);border-radius:10px;font-size:14px;margin-bottom:8px">
        <input id="uc-pass" type="text" placeholder="Contraseña inicial (mín. 8)" autocomplete="new-password" style="width:100%;padding:10px;border:1px solid var(--BD);border-radius:10px;font-size:14px;margin-bottom:8px">
        <select id="uc-rol" style="width:100%;padding:10px;border:1px solid var(--BD);border-radius:10px;font-size:14px;font-weight:700;margin-bottom:8px">${optRol("alquiler")}</select>
        <button class="settings-btn primary" id="uc-crear" style="margin:0">Crear usuario</button>
        <div class="settings-desc" style="margin:8px 0 0">Administrador/Taller y Alquiler: pueden revisar vehículos. Comercial: sin acceso a revisiones. Las contraseñas no se guardan: si alguien la olvida, pon una nueva aquí.</div>
      </div>`;
    const msg = (t, ok) => { const m = document.getElementById("uc-msg"); if (m) m.innerHTML = `<div style="background:var(--WH);border:1px solid ${ok ? "var(--OK)" : "var(--DM)"};color:${ok ? "var(--OK)" : "var(--DM)"};border-radius:10px;padding:8px 12px;font-size:13px;font-weight:600;margin-bottom:12px">${esc(t)}</div>`; };
    // cambiar rol
    box.querySelectorAll("[data-ucrol]").forEach((s) => s.addEventListener("change", async (ev) => {
      const email = s.getAttribute("data-ucrol"); const rol = ev.target.value; if (!rol) return;
      try { await Nube.cuentas.setRol(email, rol); msg(`${email} ahora es ${ROLES_CUENTA.find((x) => x.id === rol).label}. Si tiene la app abierta, que recargue.`, true); await renderUsuarios(); }
      catch (e) { msg(e.message || String(e), false); }
    }));
    // cambiar contraseña
    box.querySelectorAll("[data-ucpw]").forEach((b) => b.addEventListener("click", async () => {
      const email = b.getAttribute("data-ucpw"); const id = b.getAttribute("data-ucid");
      const pw = await uiPrompt(`Nueva contraseña para ${email} (mínimo 8 caracteres):`, "");
      if (pw === null) return;
      if (String(pw).length < 8) { msg("La contraseña debe tener al menos 8 caracteres.", false); return; }
      try { await Nube.cuentas.accion({ accion: "password", id, password: pw }); msg(`Contraseña de ${email} cambiada. Pásasela a esa persona.`, true); }
      catch (e) { msg(e.message || String(e), false); }
    }));
    // desactivar / reactivar
    box.querySelectorAll("[data-ucban]").forEach((b) => b.addEventListener("click", async () => {
      const id = b.getAttribute("data-ucban"); const accion = b.getAttribute("data-ucbanv"); const email = b.getAttribute("data-ucmail");
      if (accion === "desactivar" && !(await uiConfirm(`¿Desactivar ${email}? No podrá entrar a la app. Lo que hizo se conserva.`, { ok: "Desactivar", danger: true }))) return;
      try { await Nube.cuentas.accion({ accion, id }); msg(accion === "desactivar" ? `${email} desactivada. Se cerrará su sesión en menos de 1 hora.` : `${email} reactivada.`, true); await renderUsuarios(); }
      catch (e) { msg(e.message || String(e), false); }
    }));
    // crear
    const btnCrear = document.getElementById("uc-crear");
    if (btnCrear) btnCrear.addEventListener("click", async () => {
      const email = (document.getElementById("uc-email").value || "").trim().toLowerCase();
      const pass = document.getElementById("uc-pass").value || "";
      const rol = document.getElementById("uc-rol").value || "alquiler";
      if (!/^[^@\s]+@[^@\s]+\.[^@\s]+$/.test(email)) { msg("Email no válido.", false); return; }
      if (pass.length < 8) { msg("La contraseña debe tener al menos 8 caracteres.", false); return; }
      btnCrear.disabled = true;
      try {
        await Nube.cuentas.setRol(email, rol); // rol primero: sin rol no entra a nada (seguro por defecto)
        await Nube.cuentas.accion({ accion: "crear", email, password: pass });
        msg(rol === "comercial" ? `Cuenta ${email} creada como Comercial (sin acceso a revisiones).` : `Cuenta ${email} creada como ${ROLES_CUENTA.find((x) => x.id === rol).label}. Ya puede entrar a revisar vehículos.`, true);
        await renderUsuarios();
      } catch (e) { msg(e.message || String(e), false); btnCrear.disabled = false; }
    });
  };

  window.rescueAll = async function () {
    if (!esAdmin()) return;
    const ts = new Date().toISOString().slice(0, 16).replace(/[T:]/g, "-");
    downloadText(JSON.stringify(state.records.map(stripLocal), null, 2), `HISTORIAL_${ts}.json`, "application/json");
    toast("Historial descargado (sin fotos; las fotos están en la nube)", "ok");
  };

  window.editSingleOffset = async function () {
    const raw = (await uiPrompt("¿Qué vehículo? (ej: AC-271)"));
    if (!raw) return;
    const vehId = raw.trim().toUpperCase();
    const current = state.revOffsets[vehId] || 0;
    const nuevo = (await uiPrompt(`Número inicial de ${vehId}: ${current}\n\n¿Nuevo valor? (el número (N) más alto que existe en OneDrive)`, current));
    if (nuevo === null) return;
    const n = parseInt(nuevo, 10);
    if (isNaN(n) || n < 0) { toast("Debe ser un número >= 0", "err"); return; }
    const { error } = await sb.from("rev_offsets").upsert({ veh_id: vehId, offset: n });
    if (error) { toast("Error: " + error.message, "err"); return; }
    state.revOffsets[vehId] = n; await metaSet("revOffsets", state.revOffsets);
    toast(`${vehId} → ${n}`, "ok"); render();
  };

  // Migración: importar el historial de la app antigua (JSON de "Rescate").
  // El archivo puede pesar cientos de MB: se lee por trozos y se procesa UNA
  // revisión cada vez (fotos reducidas → nube), sin cargarlo entero en memoria.
  // Si se corta, se puede volver a lanzar: salta las que ya están en la nube.
  async function* streamJsonArray(file) {
    const CH = 4 * 1024 * 1024;
    const dec = new TextDecoder();
    let buf = "", depth = 0, inStr = false, esc = false, start = -1, scanned = 0;
    for (let off = 0; off < file.size; off += CH) {
      buf += dec.decode(await file.slice(off, off + CH).arrayBuffer(), { stream: off + CH < file.size });
      for (let i = scanned; i < buf.length; i++) {
        const ch = buf[i];
        if (inStr) { if (esc) esc = false; else if (ch === "\\") esc = true; else if (ch === '"') inStr = false; continue; }
        if (ch === '"') { inStr = true; continue; }
        if (ch === "{") { if (depth === 1 && start < 0) start = i; depth++; }
        else if (ch === "}") { depth--; if (depth === 1 && start >= 0) { yield JSON.parse(buf.slice(start, i + 1)); buf = buf.slice(i + 1); i = -1; start = -1; } }
        else if (ch === "[") depth++;
        else if (ch === "]") depth--;
      }
      scanned = buf.length;
      if (start >= 0) scanned = buf.length; // objeto a medias: seguir leyendo
    }
  }
  window.importInspections = async function (file) {
    if (!esAdmin()) return;
    if (!online()) { toast("Necesitas conexión para traer el historial", "err"); return; }
    if (Nube.importing) return;
    Nube.importing = { done: 0, skip: 0, err: 0, total: 0 };
    const prog = () => { const el = document.getElementById("import-progress"); const p = Nube.importing; if (el && p) el.textContent = `Procesadas ${p.done + p.skip + p.err} · subidas ${p.done} · ya estaban ${p.skip}${p.err ? " · con error " + p.err : ""}`; };
    try {
      const { data: ex } = await sb.from("revisiones").select("id");
      const yaEnNube = new Set((ex || []).map((r) => Number(r.id)));
      for await (const r of streamJsonArray(file)) {
        if (!r || !r.id || !r.veh || !r.veh.id) continue;
        if (yaEnNube.has(r.id)) { Nube.importing.skip++; prog(); continue; }
        try {
          const small = await mapPhotos(r, (p) => recompress(p, 1600, 0.75));
          const withRefs = await mapPhotos(small, (p) => uploadPhoto(r.id, p, false));
          const payload = stripLocal(withRefs); delete payload.revNum;
          const { data, error } = await sb.rpc("guardar_revision", {
            p_id: r.id, p_veh: r.veh.id, p_fecha: r.date, p_data: payload, p_historica: true,
            p_revnum: typeof r.revNum === "number" ? r.revNum : null,
          });
          if (error) throw error;
          const rec = { ...withRefs, revNum: data.revnum, _estado: data.estado, _sync: "ok" };
          await dbPut("inspections", rec); setLocal(rec);
          Nube.importing.done++;
        } catch (e) { Nube.importing.err++; console.warn("[importar]", r.id, e); }
        prog();
      }
      const p = Nube.importing;
      sortRecords(); recomputeCache(); render();
      toast(`Historial: ${p.done} subidas, ${p.skip} ya estaban${p.err ? ", " + p.err + " con error (vuelve a importar el mismo archivo para reintentarlas)" : ""}`, p.err ? "err" : "ok");
    } catch (e) { toast("Error: " + (e.message || e), "err"); }
    finally { Nube.importing = null; }
  };

  window.renderSettings = function () {
    const n = pendingCount();
    const offs = Object.keys(state.revOffsets || {}).length;
    const last = Nube.lastSync ? Nube.lastSync.toLocaleTimeString("es-ES", { hour: "2-digit", minute: "2-digit" }) : "—";
    const row = (k, v) => `<div class="set-row"><span>${k}</span><b>${v}</b></div>`;
    if (esAdmin()) setTimeout(() => { try { renderUsuarios(); } catch (e) {} }, 0);
    return `
    <div class="hdr"><div class="hdr-top">
      <button style="background:none;color:var(--INK);font-size:24px;padding:0;border:none" aria-label="Volver" data-action="back-home">‹</button>
      <div><h1 style="font-size:17px">Ajustes</h1></div><div style="width:24px"></div>
    </div></div>
    <div class="container">
      <div class="set-group">Sincronización</div>
      <div class="settings-section">
        ${row("Conexión", online() ? "Conectado" : "Sin conexión")}
        ${row("Pendientes de subir", n)}
        ${row("Última sincronización", last)}
        ${Nube.error ? `<div class="set-err">Último error: ${esc(Nube.error)}</div>` : ""}
        ${online() ? "" : `<div class="settings-desc" style="margin:8px 0 0">Las revisiones se guardan en el móvil y se suben al recuperar la conexión.</div>`}
        <button class="settings-btn primary" style="margin:14px 0 0" data-action="sync-now">Sincronizar ahora</button>
      </div>

      <div class="set-group">Revisiones</div>
      <div class="settings-section">
        <div class="settings-title">Numeración de OT</div>
        <div class="settings-desc">La nube asigna el número (N) de cada OT, sin repetir aunque revisen varias personas. Vehículos con número inicial de OneDrive: <b>${offs}</b>.</div>
        <button class="settings-btn" style="margin:0" data-action="edit-single-offset">Ajustar número inicial de un vehículo</button>
      </div>
      <div class="settings-section">
        <div class="settings-title">Flota</div>
        <div class="settings-desc" style="margin:0">${state.fleet.length} vehículos, sincronizados desde el cockpit. Las altas, bajas y cambios se hacen allí.</div>
      </div>
      ${esAdmin() ? `
      <div class="set-group">Administración</div>
      <div class="settings-section">
        <div class="settings-title">Usuarios</div>
        <div class="settings-desc" style="margin-bottom:10px">Crea cuentas para que otras personas revisen vehículos, cambia contraseñas o roles. Solo tú (administrador) ves esto.</div>
        <div id="usuarios-box"><div class="settings-desc" style="margin:0">Cargando usuarios…</div></div>
      </div>
      <div class="settings-section">
        <div class="settings-title">Descargar historial</div>
        <div class="settings-desc">Descarga los datos de todas las revisiones, sin fotos.</div>
        <button class="settings-btn" style="margin:0" data-action="rescue">Descargar historial</button>
      </div>
      <div class="settings-section">
        <div class="settings-title">Traer historial de la app antigua</div>
        <div class="settings-desc">Carga el JSON de "Rescate" de la app anterior. Se sube como historial (no va al cockpit como pendiente). Hazlo desde el PC con wifi y no cierres la página hasta que termine. Si se corta, vuelve a cargar el mismo archivo: salta las que ya subió.</div>
        <label class="settings-btn" style="display:block;text-align:center;margin:0">Importar historial JSON
          <input type="file" accept=".json" style="display:none" id="import-insp-file"></label>
        <div id="import-progress" style="font-size:13px;font-weight:600;color:var(--INK);margin-top:8px">${Nube.importing ? "Importando…" : ""}</div>
      </div>` : ""}

      <div class="set-group">Cuenta</div>
      <div class="settings-section">
        ${row("Sesión iniciada como", esc(Nube.user))}
        <button class="settings-btn set-logout" style="margin:14px 0 0" data-action="logout">Cerrar sesión</button>
      </div>
    </div>`;
  };

  // ================= acciones extra (delegación) =================
  document.addEventListener("click", async (e) => {
    const el = e.target.closest && e.target.closest("[data-action]");
    if (!el) return;
    const a = el.dataset.action;
    if (a === "sync-now") { e.stopPropagation(); toast(!online() ? "Sin conexión" : Nube.error ? "Último error: " + Nube.error + " · reintentando…" : "Sincronizando…"); syncAll(); }
    if (a === "logout") {
      if (pendingCount() && !(await uiConfirm("Hay revisiones sin subir. Si cierras sesión se subirán cuando vuelvas a entrar. ¿Cerrar sesión?", {ok:'Cerrar sesión'}))) return;
      await sb.auth.signOut(); location.reload();
    }
  }, true);

  // ================= login =================
  function storedEmail() {
    try { const s = JSON.parse(localStorage.getItem(AUTH_KEY) || "null"); return s && s.user && s.user.email || ""; } catch { return ""; }
  }
  function showLogin(msg) {
    return new Promise((resolve) => {
      document.getElementById("app").innerHTML = `
        <div class="hdr"><div class="hdr-top"><div><h1>AC·LLAR</h1><div class="sub">Revisión de flota</div></div></div></div>
        <div class="container"><div class="settings-section">
          <div class="settings-title">Iniciar sesión</div>
          <div class="settings-desc">Usa el mismo usuario que el cockpit.</div>
          <form id="login-form">
            <input class="search-input" type="email" name="email" placeholder="Email" autocomplete="username" required>
            <input class="search-input" type="password" name="password" placeholder="Contraseña" autocomplete="current-password" required>
            <div id="login-err" style="color:#B91C1C;font-size:13px;min-height:18px;margin-bottom:8px">${esc(msg || "")}</div>
            <button class="settings-btn primary" style="width:100%" type="submit">Entrar</button>
          </form>
        </div></div>`;
      const f = document.getElementById("login-form");
      f.onsubmit = async (ev) => {
        ev.preventDefault();
        if (!online()) { document.getElementById("login-err").textContent = "Necesitas conexión para entrar la primera vez."; return; }
        const { data, error } = await sb.auth.signInWithPassword({ email: f.email.value.trim(), password: f.password.value });
        if (error) { document.getElementById("login-err").textContent = "Email o contraseña incorrectos."; return; }
        resolve(data.session.user.email);
      };
    });
  }

  // ================= arranque =================
  window.init = async function () {
    document.getElementById("app").innerHTML = '<div class="empty" style="padding-top:60px"><div class="spinner"></div><div class="empty-title" style="margin-top:14px">Cargando...</div></div>';
    try {
      await openDB();
      // 1) Sesión: sin conexión vale la sesión guardada en el móvil.
      let email = storedEmail();
      if (online()) {
        try { const { data } = await sb.auth.getSession(); email = (data.session && data.session.user.email) || ""; } catch {}
      }
      if (!email) email = await showLogin();
      Nube.user = email;
      // Usan esta app: admin, taller (Administrador/Taller) y alquiler. Los comerciales no.
      if (online()) {
        try {
          const { data: rol, error: rolErr } = await sb.rpc("mi_rol");
          if (!rolErr && rol !== "admin" && rol !== "taller" && rol !== "alquiler") {
            document.getElementById("app").innerHTML = `
              <div class="hdr"><div class="hdr-top"><div><h1>AC·LLAR</h1><div class="sub">Revisión de flota</div></div></div></div>
              <div class="container"><div class="settings-section">
                <div class="settings-title">Sin acceso</div>
                <div class="settings-desc">${rol === "comercial" ? "Tu cuenta es de comercial: no tiene acceso a la app de revisiones." : "Tu cuenta todavía no tiene permisos asignados. Pídeselos al administrador."}<br>${esc(email)}</div>
                <button class="settings-btn primary" style="width:100%" id="sin-acceso-salir">Cerrar sesión</button>
              </div></div>`;
            document.getElementById("sin-acceso-salir").onclick = async () => { try { await sb.auth.signOut(); } catch {} location.reload(); };
            return;
          }
        } catch {}
      }
      // 2) Lo que ya hay en el móvil (funciona sin conexión).
      const f = await metaGet("fleet"); if (Array.isArray(f) && f.length) state.fleet = f;
      const b = await metaGet("bajas"); if (b && typeof b === "object") state.bajas = b;
      const o = await metaGet("revOffsets"); if (o && typeof o === "object") state.revOffsets = o;
      state.records = await dbGetAll("inspections");
      sortRecords(); recomputeCache();
      Nube.ready = true;
      render();
      if (window.Borrador) Borrador.ofrecer(); // revisión sin terminar en este móvil
      // 3) Nube: subir lo pendiente y traer lo nuevo.
      syncAll();
      cleanupLocalPhotos();
      window.addEventListener("online", () => { refreshPill(); syncAll(); });
      window.addEventListener("offline", refreshPill);
      document.addEventListener("visibilitychange", () => { if (!document.hidden) syncAll(); });
      setInterval(syncAll, 60000);
      const ping = () => { if (document.hidden || !online() || !Nube.user) return; Promise.resolve(sb.rpc("presencia_ping", { p_device: EQUIPO, p_app: "revisiones" })).catch(() => {}); };
      ping(); setInterval(ping, 120000);
      document.addEventListener("visibilitychange", ping);
    } catch (e) {
      document.getElementById("app").innerHTML = `<div style="padding:20px;color:#DC2626">Error inicial: ${esc(e.message || e)}</div>`;
    }
  };

  // App instalable y usable sin cobertura
  if ("serviceWorker" in navigator) navigator.serviceWorker.register("./sw.js").catch(() => {});

  window.init();
})();
