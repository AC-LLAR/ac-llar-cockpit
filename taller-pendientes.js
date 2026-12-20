// taller-pendientes.js  ---  TALLER → CASOS → solapa «Se fueron con pendientes»
// Vehículos que ya atendimos y se fueron con algo por hacer: tendrán que volver (o recibir una pieza) más adelante.
// Ejemplos: pieza pedida que llega en unas semanas, esperando respuesta de la marca, la pieza que llegó era incorrecta.
// Un pendiente solo se apunta cuando el vehículo YA pasó por el taller; lo que espera su primera cita sigue en Casos.
// El cobro se muestra aparte (sale del caso y de Business Central): «cobrado» y «pendiente de hacer» pueden convivir.
// Tabla: taller_pendientes (historial en crm_eventos con pendiente_id; el trigger pendientes_traza lo apunta también en la
// bitácora del caso o de la garantía). Nada se borra: «Resuelto» o «Anular».
// Se carga después de taller-crm.js y usa sus piezas (window.AcllarCRM._ui).
(function () {
  if (!window.React || !window.AcllarCRM || !window.AcllarCRM._ui) return;
  const U = window.AcllarCRM._ui;
  const { h, CH, Chip, btn, inp, Lbl, Box, Field, Seg, Drawer, sb, quien, fFechaHora, nombreCli, normMat, asVeh, vehTxt, vehDeBC,
    buscarClientes, ResultadoCliente, qSafe, NombreLink, ChipNueva, esNueva, irA, darCitaCal } = U;
  const { useState, useEffect, useRef } = React;

  const MOTIVOS = [["pieza_pedida", "Pieza pedida", "azul"], ["respuesta_marca", "Respuesta de la marca", "violeta"], ["pieza_incorrecta", "Pieza incorrecta", "ambar"], ["otra_cita", "Hace falta otra cita", "gris"], ["otro", "Otro motivo", "gris"]];
  const mot = (k) => MOTIVOS.find((m) => m[0] === k) || MOTIVOS[4];
  const COMO = [["cita", "Se le da cita"], ["recoge", "Viene a recogerlo"], ["enviado", "Se le envía"], ["ya_no", "Ya no hace falta"], ["otro", "Otro"]];
  const comoLbl = (k) => (COMO.find((c) => c[0] === k) || [k, "Resuelto"])[1];
  const CAMPOS = { que: "Qué queda por hacer", motivo: "Esperando", se_fue: "Se fue", previsto: "Previsto", nota: "Nota", caso_id: "Caso", garantia_id: "Garantía", vehiculo: "Vehículo", cliente_id: "Cliente", resuelto_at: "Resuelto", resuelto_como: "Cómo", nota_cierre: "Nota de cierre", estado: "Estado" };
  const SEL = "*, cliente:crm_clientes(id,nombre,apellidos,telefono,movil,bc_no), caso:crm_casos(id,tipo,consulta,estado,created_at,pagado_at,factura_bc,pedido_bc,oferta_bc,sin_bc,garantia_100), garantia:garantias(id,numero,estado)";

  const pad = (n) => String(n).padStart(2, "0");
  const hoyISO = () => { const d = new Date(); return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}`; };
  const fDia = (x) => { if (!x) return "—"; const d = new Date(String(x).length <= 10 ? x + "T12:00:00" : x); return isNaN(d) ? "—" : `${pad(d.getDate())}/${pad(d.getMonth() + 1)}/${String(d.getFullYear()).slice(2)}`; };
  const dias = (x) => { if (!x) return null; const d = new Date(String(x).length <= 10 ? x + "T00:00:00" : x); const a = new Date(); a.setHours(0, 0, 0, 0); d.setHours(0, 0, 0, 0); return Math.round((a - d) / 864e5); };
  const nDias = (n) => (n == null ? "" : n <= 0 ? "hoy" : n === 1 ? "hace 1 día" : `hace ${n} días`);
  const vencido = (p) => p.estado === "pendiente" && p.previsto && dias(p.previsto) > 0;
  const vehDe = (p) => vehTxt(p.vehiculo) || "Vehículo";
  // Cobro: lo dice el caso (pagado_at lo pone Business Central al aparecer la factura cobrada). Las garantías no se cobran.
  const cobroDe = (p) => {
    const k = p.caso;
    if (k && k.pagado_at) return ["verde", "✓ Cobrado"];
    if (k && (k.garantia_100)) return ["violeta", "Garantía"];
    if (!k && p.garantia) return ["violeta", "Garantía"];
    if (k && (k.factura_bc || k.pedido_bc || k.oferta_bc)) return ["ambar", "Pendiente de cobro"];
    if (k && k.sin_bc) return ["gris", "Sin factura en BC"];
    return ["gris", "—"];
  };
  const casoTxt = (c) => `Caso del ${fDia(c.created_at)} · ${String(c.consulta || c.tipo || "").split("\n")[0].slice(0, 60)}`;

  // ---------- casos y garantías del cliente (también los concluidos: el vehículo ya vino) ----------
  function useDelCliente(clienteId) {
    const [x, setX] = useState({ casos: [], gars: [] });
    useEffect(() => { let vivo = true; if (!clienteId) { setX({ casos: [], gars: [] }); return; }
      Promise.all([sb().from("crm_casos").select("id,tipo,consulta,estado,created_at,vehiculo").eq("cliente_id", clienteId).order("created_at", { ascending: false }).limit(20),
        sb().from("garantias").select("id,numero,estado,descripcion,vehiculo,created_at").eq("cliente_id", clienteId).order("created_at", { ascending: false }).limit(20)])
        .then(([a, b]) => { if (vivo) setX({ casos: a.data || [], gars: b.data || [] }); });
      return () => { vivo = false; }; }, [clienteId]);
    return x;
  }
  function ElegirEnlace({ T, dc, casoId, garId, onChange }) {
    if (!dc.casos.length && !dc.gars.length) return null;
    const val = garId ? "g:" + garId : casoId ? "c:" + casoId : "";
    return h(Field, { T, label: "De qué caso o garantía viene (su bitácora lo recogerá)" },
      h("select", { "data-pend-enlace": "1", value: val, onChange: (e) => { const v = e.target.value; onChange(v.startsWith("c:") ? v.slice(2) : null, v.startsWith("g:") ? v.slice(2) : null); }, style: inp(T) },
        h("option", { value: "" }, "— Sin enlazar —"),
        dc.casos.map((c) => h("option", { key: c.id, value: "c:" + c.id }, casoTxt(c))),
        dc.gars.map((g) => h("option", { key: g.id, value: "g:" + g.id }, `Garantía ${g.numero}${g.descripcion ? " · " + String(g.descripcion).split("\n")[0].slice(0, 50) : ""}`))));
  }
  const ElegirMotivo = ({ T, value, onChange }) => h("div", { "data-pend-motivos": "1", style: { display: "flex", flexWrap: "wrap", gap: "6px" } },
    MOTIVOS.map(([k, l]) => h("button", { key: k, type: "button", "data-pend-motivo": k, "aria-pressed": value === k, onClick: () => onChange(k), style: value === k ? btn(T, "p") : btn(T, "s") }, l)));

  // =====================================================================
  function PendientesView({ T, F, embebido, onCambio }) {
    const [lista, setLista] = useState([]); const [cargando, setCargando] = useState(true); const [error, setError] = useState("");
    const [vista, setVista] = useState("pendiente"); const [motivo, setMotivo] = useState(""); const [txt, setTxt] = useState("");
    const [abierto, setAbierto] = useState(() => { try { const x = localStorage.getItem("acllar_pendiente_abrir"); if (x) localStorage.removeItem("acllar_pendiente_abrir"); return x || null; } catch (e) { return null; } });
    const [nuevo, setNuevo] = useState(false); const [fichaId, setFichaId] = useState(null);
    const rol = window.acllarCloud && window.acllarCloud.rol ? window.acllarCloud.rol() : null;
    const sinAcceso = rol && !["admin", "taller"].includes(rol);
    const cargar = async () => {
      if (!sb() || sinAcceso) { setCargando(false); return; }
      const { data, error } = await sb().from("taller_pendientes").select(SEL).order("se_fue", { ascending: true }).limit(2000);
      if (error) setError("No se pudo cargar la lista: " + error.message); else { setLista(data || []); setError(""); }
      setCargando(false);
    };
    useEffect(() => { cargar(); const t = setInterval(cargar, 60000); return () => clearInterval(t); }, []);
    useEffect(() => { onCambio && onCambio(); }, [lista]);
    // Si se pide abrir un pendiente estando ya en esta solapa (desde la ficha de un caso o de una garantía)
    useEffect(() => { const f = () => { try { const x = localStorage.getItem("acllar_pendiente_abrir"); if (x) { localStorage.removeItem("acllar_pendiente_abrir"); setAbierto(x); } } catch (e) {} };
      window.addEventListener("acllar-taller-tab", f); return () => window.removeEventListener("acllar-taller-tab", f); }, []);
    if (sinAcceso) return h("div", { style: { background: T.surface, border: `1px dashed ${T.border}`, borderRadius: "14px", padding: "36px", textAlign: "center", color: T.inkSoft } }, "Tu cuenta no tiene acceso a esta solapa.");
    const q = txt.trim().toLowerCase();
    const base = lista.filter((p) => p.estado === vista && (!q || [vehDe(p), p.vehiculo && p.vehiculo.bastidor, p.cliente ? nombreCli(p.cliente) : "", p.que, p.nota, p.garantia ? p.garantia.numero : ""].join(" ").toLowerCase().includes(q)));
    const filas = base.filter((p) => !motivo || p.motivo === motivo)
      .sort((a, b) => vista === "pendiente" ? (vencido(b) - vencido(a)) || String(a.previsto || "9999").localeCompare(String(b.previsto || "9999")) || String(a.se_fue).localeCompare(String(b.se_fue))
        : String(b.resuelto_at || b.updated_at).localeCompare(String(a.resuelto_at || a.updated_at)));
    const abiertos = lista.filter((p) => p.estado === "pendiente");
    const nVencidos = abiertos.filter(vencido).length;
    const th = { fontSize: "11px", letterSpacing: ".08em", textTransform: "uppercase", color: T.inkSoft, fontWeight: 700, padding: "10px 12px", textAlign: "left", borderBottom: `1.5px solid ${T.border}` };
    const td = { padding: "10px 12px", borderBottom: `1px solid ${T.border}`, fontSize: "13.5px", verticalAlign: "top" };
    return h("div", { "data-pendientes": "1", style: { fontFamily: F.body, color: T.ink, display: "flex", flexDirection: "column", gap: "16px" } },
      h("div", { style: { fontSize: "13.5px", color: T.inkSoft } }, `Vehículos que ya atendimos y se fueron con algo por hacer: tendrán que volver o recibir una pieza. Lo que aún espera su primera cita sigue ${embebido ? "en las otras solapas" : "en Casos"}.`),
      h("div", { style: { display: "flex", flexWrap: "wrap", gap: "12px", alignItems: "center" } },
        h("input", { type: "search", value: txt, onChange: (e) => setTxt(e.target.value), "aria-label": "Buscar pendiente", placeholder: "Buscar por cliente, matrícula, modelo, garantía o qué queda por hacer", style: { ...inp(T), flex: "1 1 420px", ...(embebido ? {} : { height: "46px", borderRadius: "12px" }) } }),
        h("button", { "data-pend-nuevo": "1", onClick: () => setNuevo(true), style: embebido ? btn(T, "p") : { ...btn(T, "p"), height: "46px", padding: "0 20px", fontSize: "15px" } }, "+ Se fue con pendientes")),
      h("div", { style: { display: "flex", flexWrap: "wrap", gap: "10px", alignItems: "center", justifyContent: "space-between" } },
        h(Seg, { T, opts: [["pendiente", `Pendientes (${abiertos.length})`], ["resuelto", "Resueltos"], ["anulado", "Anulados"]], value: vista, onChange: (v) => { setVista(v); setMotivo(""); } }),
        vista === "pendiente" && nVencidos ? h(Chip, { c: "ambar" }, `${nVencidos} con la fecha prevista ya pasada`) : null),
      vista === "pendiente" && abiertos.length ? h("div", { "data-pend-filtro": "1", style: { display: "flex", flexWrap: "wrap", gap: "6px" } },
        h("button", { onClick: () => setMotivo(""), style: !motivo ? btn(T, "p") : btn(T, "s") }, `Todos (${base.length})`),
        MOTIVOS.filter(([k]) => base.some((p) => p.motivo === k)).map(([k, l]) => h("button", { key: k, "data-pend-filtro-motivo": k, onClick: () => setMotivo(k), style: motivo === k ? btn(T, "p") : btn(T, "s") }, `${l} (${base.filter((p) => p.motivo === k).length})`))) : null,
      error ? h("div", { style: { color: T.danger, fontSize: "13px" } }, error) : null,
      cargando ? h("div", { style: { color: T.inkFaint, fontSize: "13px" } }, "Cargando…")
        : !filas.length ? h("div", { style: { background: T.surface, border: `1px solid ${T.border}`, borderRadius: "14px", padding: "28px", textAlign: "center", color: T.inkSoft } },
            vista === "pendiente" ? "No hay ningún vehículo con cosas pendientes. Cuando uno se vaya sin terminar, pulsa «+ Se fue con pendientes» (o hazlo desde su caso o garantía)." : vista === "resuelto" ? "Todavía no se ha resuelto ninguno." : "No hay pendientes anulados.")
        : h("div", { style: { background: T.surface, border: `1px solid ${T.border}`, borderRadius: "14px", overflowX: "auto" } }, h("table", { style: { width: "100%", borderCollapse: "collapse", minWidth: "980px" } },
          h("thead", null, h("tr", null, ["Cliente · vehículo", "Qué queda por hacer", "Esperando", "Cobro", vista === "pendiente" ? "" : "Resuelto"].map((x, i) => h("th", { key: i, style: th }, x)))),
          h("tbody", null, filas.map((p) => { const m = mot(p.motivo), vc = vencido(p), cb = cobroDe(p);
            return h("tr", { key: p.id, "data-pend-fila": vehDe(p), className: "acl-fila" + (esNueva(p) ? " acl-es-nueva" : ""), onClick: () => setAbierto(p.id), style: { cursor: "pointer", background: vc ? CH.ambar.bg : undefined } },
              h("td", { style: { ...td, position: "relative" } }, esNueva(p) ? h(ChipNueva, { x: p }) : null,
                h("div", { style: { fontWeight: 800 } }, p.cliente ? h(NombreLink, { c: p.cliente, onCliente: setFichaId }) : "Sin cliente"),
                h("div", { style: { fontSize: "12.5px", color: T.inkSoft } }, vehDe(p), p.garantia ? ` · Garantía ${p.garantia.numero}` : p.caso ? " · con caso" : ""),
                h("div", { style: { fontSize: "12px", color: T.inkSoft } }, `Se fue el ${fDia(p.se_fue)} (${nDias(dias(p.se_fue))})`)),
              h("td", { style: { ...td, maxWidth: "300px", whiteSpace: "pre-wrap" } }, p.que),
              h("td", { style: td }, h(Chip, { c: m[2] }, m[1]),
                p.previsto ? h("div", { style: { fontSize: "12px", marginTop: "4px", color: vc ? CH.ambar.fg : T.inkSoft, fontWeight: vc ? 700 : 400 } }, vc ? `Previsto el ${fDia(p.previsto)}: ya pasó` : `Previsto el ${fDia(p.previsto)}`) : null),
              h("td", { style: td }, h(Chip, { c: cb[0] }, cb[1])),
              vista === "pendiente" ? h("td", { style: { ...td, verticalAlign: "middle", whiteSpace: "nowrap" } },
                h("button", { "data-pend-resolver-fila": vehDe(p), onClick: (e) => { e.stopPropagation(); setAbierto(p.id); }, style: { ...btn(T, "p"), fontSize: "12.5px" } }, "Resolver…"))
                : h("td", { style: td }, p.estado === "resuelto" ? `${fDia(p.resuelto_at)} · ${comoLbl(p.resuelto_como)}` : "Anulado", p.nota_cierre ? h("div", { style: { fontSize: "12px", color: T.inkSoft } }, p.nota_cierre) : null)); })))),
      nuevo ? h(NuevoPendiente, { T, F, onClose: () => setNuevo(false), onCreated: (p) => { setNuevo(false); cargar(); setAbierto(p.id); } }) : null,
      abierto ? h(FichaPendiente, { T, F, id: abierto, onClose: () => { setAbierto(null); cargar(); }, onChanged: cargar, onCliente: setFichaId }) : null,
      fichaId && window.AcllarGarantias && window.AcllarGarantias.FichaCliente ? h(window.AcllarGarantias.FichaCliente, { T, F, id: fichaId, onClose: () => setFichaId(null), onChanged: cargar }) : null);
  }

  // ---------- alta (desde la pestaña, o desde un caso o una garantía con «inicial») ----------
  function NuevoPendiente({ T, F, inicial, onClose, onCreated }) {
    const ini = inicial || {};
    const [q, setQ] = useState(""); const [res, setRes] = useState([]);
    const [sel, setSel] = useState(ini.cliente ? { tipo: "crm", c: ini.cliente } : null);
    const [enl, setEnl] = useState({ caso_id: ini.caso_id || null, garantia_id: ini.garantia_id || null });
    const [vi, setVi] = useState(-1);
    const [v, setV] = useState({ modelo: "", matricula: "", bastidor: "" });
    const [d, setD] = useState({ que: "", motivo: "pieza_pedida", se_fue: hoyISO(), previsto: "", nota: "" });
    const [err, setErr] = useState(""); const [guardando, setGuardando] = useState(false);
    const t = useRef(null); const I = inp(T);
    useEffect(() => { clearTimeout(t.current); if (sel || qSafe(q).length < 2) { setRes([]); return; } t.current = setTimeout(async () => { try { setRes(await buscarClientes(q)); } catch (e) {} }, 300); }, [q, sel]);
    const cliCRM = sel && sel.tipo === "crm" ? sel.c : null;
    const dc = useDelCliente(cliCRM && cliCRM.id);
    // Vehículos: el del caso o la garantía enlazados, los de la ficha del cliente y los de BC (productos de servicio)
    const noBC = sel ? (sel.tipo === "crm" ? sel.c.bc_no : sel.bc.no) : null;
    const [vehBC, setVehBC] = useState([]);
    useEffect(() => { let vivo = true; setVehBC([]); if (!noBC) return;
      sb().from("bc_productos_servicio").select("*").eq("cliente_no", noBC).eq("activo", true).then(({ data }) => { if (vivo) setVehBC(data || []); }); return () => { vivo = false; }; }, [noBC]);
    const enlazado = enl.garantia_id ? (dc.gars.find((g) => g.id === enl.garantia_id) || {}).vehiculo : enl.caso_id ? (dc.casos.find((c) => c.id === enl.caso_id) || {}).vehiculo : null;
    const own = cliCRM ? (cliCRM.vehiculos || []).map(asVeh).filter((x) => x.modelo || x.matricula) : [];
    const vsCli0 = [...(ini.vehiculo ? [asVeh(ini.vehiculo)] : []), ...(enlazado ? [asVeh(enlazado)] : []), ...own,
      ...vehBC.filter((p) => !own.some((x) => x.bc_ps === p.no || (normMat(x.matricula) && normMat(x.matricula) === normMat(p.serie)))).map(vehDeBC)];
    const vsCli = vsCli0.filter((x, i) => (x.modelo || x.matricula) && vsCli0.findIndex((y) => vehTxt(y) === vehTxt(x)) === i);
    useEffect(() => { setVi(vsCli.length ? 0 : -1); }, [sel, enl.caso_id, enl.garantia_id, vsCli.length]);
    const setDd = (k) => (e) => setD((x) => ({ ...x, [k]: e.target.value }));
    const setVv = (k) => (e) => setV((x) => ({ ...x, [k]: e.target.value }));
    const guardar = async () => {
      setErr("");
      if (!d.que.trim()) { setErr("Escribe qué queda por hacer."); return; }
      if (!sel) { setErr("Elige el cliente."); return; }
      setGuardando(true);
      try {
        let clienteId;
        if (sel.tipo === "crm") clienteId = sel.c.id;
        else { const ex = await sb().from("crm_clientes").select("id").eq("bc_no", sel.bc.no).maybeSingle();
          if (ex.data) clienteId = ex.data.id;
          else { const b = sel.bc; const ins = await sb().from("crm_clientes").insert({ bc_no: b.no, nombre: b.nombre || "(sin nombre)", telefono: b.telefono, movil: b.movil || null, email: b.email, direccion: b.direccion, cp: b.cp, ciudad: b.ciudad, provincia: b.provincia, nif: b.nif }).select("id").single(); if (ins.error) throw ins.error; clienteId = ins.data.id; } }
        const veh = vi >= 0 && vsCli[vi] ? vsCli[vi] : v;
        const row = { cliente_id: clienteId, caso_id: enl.caso_id, garantia_id: enl.garantia_id, que: d.que.trim(), motivo: d.motivo, se_fue: d.se_fue || hoyISO(), previsto: d.previsto || null, nota: d.nota.trim() || null,
          vehiculo: { modelo: String(veh.modelo || "").trim(), matricula: normMat(veh.matricula), bastidor: normMat(veh.bastidor), ...(veh.bc_ps ? { bc_ps: veh.bc_ps } : {}) } };
        const r = await sb().from("taller_pendientes").insert(row).select("*").single();
        if (r.error) throw r.error;
        onCreated(r.data);
      } catch (e) { setErr("No se pudo guardar: " + (e.message || e)); setGuardando(false); }
    };
    return h("div", { role: "dialog", "aria-label": "Se fue con pendientes", style: { position: "fixed", inset: 0, zIndex: 1250, display: "flex", alignItems: "flex-start", justifyContent: "center", overflowY: "auto", padding: "30px 12px" } },
      h("div", { onClick: onClose, style: { position: "fixed", inset: 0, background: "rgba(15,27,46,.35)" } }),
      h("div", { style: { position: "relative", width: "min(760px, 100%)", background: T.surface, borderRadius: "16px", border: `1px solid ${T.border}`, padding: "22px", display: "flex", flexDirection: "column", gap: "14px", fontFamily: F.body, color: T.ink } },
        h("div", { style: { display: "flex", justifyContent: "space-between", alignItems: "center" } }, h("div", { style: { fontFamily: F.display, fontSize: "22px", fontWeight: 800 } }, "Se fue con pendientes"), h("button", { onClick: onClose, "aria-label": "Cerrar", style: { border: "none", background: "transparent", cursor: "pointer", fontSize: "22px", color: T.inkSoft } }, "×")),
        h("div", { style: { fontSize: "13px", color: T.inkSoft } }, "Para un vehículo que ya atendimos y se va con algo por hacer. Si todavía no ha venido nunca, déjalo en su caso."),
        h(Lbl, { T }, "Cliente"),
        sel ? h("div", { style: { display: "flex", justifyContent: "space-between", alignItems: "center", background: T.bg, borderRadius: "10px", padding: "10px 12px" } }, h("b", null, sel.tipo === "crm" ? nombreCli(sel.c) : sel.bc.nombre),
            inicial && inicial.cliente ? null : h("button", { onClick: () => { setSel(null); setEnl({ caso_id: null, garantia_id: null }); }, style: btn(T, "s") }, "Cambiar"))
          : h(React.Fragment, null, h("input", { type: "search", value: q, onChange: (e) => setQ(e.target.value), "aria-label": "Buscar cliente", placeholder: "Nombre, teléfono, email, NIF o matrícula (busca en el CRM y en BC)", style: I }),
            res.length ? h("div", { style: { border: `1px solid ${T.border}`, borderRadius: "10px", overflow: "hidden" } }, res.map((r) => h(ResultadoCliente, { key: r.k, T, r, cta: "Usar", onPick: setSel }))) : null),
        sel && !(inicial && (inicial.caso_id || inicial.garantia_id)) ? h(ElegirEnlace, { T, dc, casoId: enl.caso_id, garId: enl.garantia_id, onChange: (c, g) => setEnl({ caso_id: c, garantia_id: g }) }) : null,
        sel && vsCli.length ? h("div", { style: { fontSize: "12px", fontWeight: 800, color: T.inkSoft } }, "Vehículo") : null,
        sel && vsCli.length ? h("div", { style: { display: "flex", flexWrap: "wrap", gap: "6px" } }, vsCli.map((x, i) => h("button", { key: i, "data-pend-veh": i, onClick: () => setVi(i), style: vi === i ? btn(T, "p") : btn(T, "s") }, vehTxt(x))),
          h("button", { onClick: () => setVi(-1), style: vi === -1 ? btn(T, "p") : btn(T, "s") }, "Otro vehículo")) : null,
        sel && (vi === -1 || !vsCli.length) ? h("div", { style: { display: "grid", gridTemplateColumns: "1.4fr 1fr 1.4fr", gap: "8px" } },
          h(Field, { T, label: "Modelo" }, h("input", { "aria-label": "Modelo", value: v.modelo, onChange: setVv("modelo"), style: I })),
          h(Field, { T, label: "Matrícula" }, h("input", { "aria-label": "Matrícula", value: v.matricula, onChange: setVv("matricula"), style: I })),
          h(Field, { T, label: "Bastidor" }, h("input", { "aria-label": "Bastidor", value: v.bastidor, onChange: setVv("bastidor"), style: { ...I, fontFamily: "'JetBrains Mono', monospace" } }))) : null,
        h(Field, { T, label: "Qué queda por hacer" }, h("textarea", { "aria-label": "Qué queda por hacer", "data-pend-que": "1", rows: 3, value: d.que, onChange: setDd("que"), placeholder: "p. ej. Montar el brazo portabici · Cambiar la maneta (la pieza que llegó no era la correcta)", style: { ...I, resize: "vertical" } })),
        h(Lbl, { T }, "A qué esperamos"),
        h(ElegirMotivo, { T, value: d.motivo, onChange: (m) => setD((x) => ({ ...x, motivo: m })) }),
        h("div", { style: { display: "grid", gridTemplateColumns: "1fr 1fr", gap: "8px" } },
          h(Field, { T, label: "Fecha en que se fue" }, h("input", { type: "date", "aria-label": "Fecha en que se fue", value: d.se_fue, onChange: setDd("se_fue"), style: I })),
          h(Field, { T, label: "Fecha prevista (llegada de la pieza, respuesta…) — opcional" }, h("input", { type: "date", "aria-label": "Fecha prevista", value: d.previsto, onChange: setDd("previsto"), style: I }))),
        h(Field, { T, label: "Nota (opcional)" }, h("input", { "aria-label": "Nota", value: d.nota, onChange: setDd("nota"), placeholder: "p. ej. Pedido a Benimar el 18/12; el cliente prefiere que se lo enviemos", style: I })),
        err ? h("div", { style: { color: T.danger, fontSize: "13px" } }, err) : null,
        h("div", { style: { display: "flex", justifyContent: "flex-end", gap: "10px" } }, h("button", { onClick: onClose, style: btn(T) }, "Cancelar"), h("button", { "data-pend-crear": "1", onClick: guardar, disabled: guardando, style: btn(T, "p") }, guardando ? "Guardando…" : "Guardar pendiente"))));
  }

  // ---------- ficha ----------
  function textoEv(ev) {
    const d = ev.detalle || {};
    if (ev.tipo === "p_cambio") return Object.keys(d).map((k) => { const x = d[k] || {}; const f = (y) => (y == null || y === "" ? "—" : k === "vehiculo" ? vehTxt(y) : k === "motivo" ? mot(y)[1] : k === "resuelto_como" ? comoLbl(y) : /se_fue|previsto|resuelto_at/.test(k) ? fDia(y) : /_id$/.test(k) ? (y ? "enlazado" : "—") : String(y));
      return `${CAMPOS[k] || k}: ${f(x.de)} → ${f(x.a)}`; }).join(" · ");
    return ev.texto || ev.tipo;
  }
  function FichaPendiente({ T, F, id, onClose, onChanged, onCliente }) {
    const [p, setP] = useState(null); const [ev, setEv] = useState([]); const [msg, setMsg] = useState(""); const [trab, setTrab] = useState(false);
    const [d, setD] = useState({}); const [panel, setPanel] = useState(null); const [cierre, setCierre] = useState({ como: "cita", fecha: hoyISO(), nota: "" });
    const I = inp(T);
    const cargar = async () => {
      const [a, b] = await Promise.all([sb().from("taller_pendientes").select(SEL).eq("id", id).maybeSingle(), sb().from("crm_eventos").select("*").eq("pendiente_id", id).order("at", { ascending: false }).limit(300)]);
      setP(a.data); setEv(b.data || []);
      if (a.data) setD({ que: a.data.que || "", motivo: a.data.motivo, se_fue: a.data.se_fue || "", previsto: a.data.previsto || "", nota: a.data.nota || "" });
    };
    useEffect(() => { cargar(); }, [id]);
    if (!p) return h(Drawer, { T, onClose, width: 860, label: "Pendiente" }, h("div", { style: { padding: "24px", color: T.inkSoft } }, "Cargando…"));
    const upd = async (patch, texto) => {
      setTrab(true); setMsg("");
      const { error } = await sb().from("taller_pendientes").update(patch).eq("id", p.id); setTrab(false);
      if (error) { setMsg("No se pudo guardar: " + error.message); return false; }
      setMsg(texto || "Guardado."); setPanel(null); await cargar(); onChanged && onChanged(); try { window.dispatchEvent(new Event("acllar-pendientes-cambio")); } catch (e) {} return true;
    };
    const guardarDatos = () => {
      const pt = {};
      if (!d.que.trim()) { setMsg("«Qué queda por hacer» no puede quedar vacío."); return; }
      if (d.que.trim() !== p.que) pt.que = d.que.trim();
      if (d.motivo !== p.motivo) pt.motivo = d.motivo;
      ["se_fue", "previsto"].forEach((k) => { const v = d[k] || null; if (v !== (p[k] || null)) pt[k] = v; });
      if ((d.nota.trim() || null) !== (p.nota || null)) pt.nota = d.nota.trim() || null;
      if (!pt.se_fue && d.se_fue === "") { setMsg("La fecha en que se fue no puede quedar vacía."); return; }
      if (!Object.keys(pt).length) { setMsg("No hay cambios."); return; }
      upd(pt, "Datos guardados.");
    };
    const resolver = async () => {
      const ok = await upd({ estado: "resuelto", resuelto_at: cierre.fecha || hoyISO(), resuelto_como: cierre.como, nota_cierre: cierre.nota.trim() || null }, "Pendiente resuelto. Pasa a «Resueltos».");
      if (ok && cierre.como === "cita") { if (p.garantia_id) darCitaCal({ garantia_id: p.garantia_id }); else if (p.caso_id) darCitaCal({ caso_id: p.caso_id }); else irA("calendario", {}); }
    };
    const set = (k) => (e) => setD((x) => ({ ...x, [k]: e.target.value }));
    const m = mot(p.motivo), vc = vencido(p), cb = cobroDe(p), pend = p.estado === "pendiente";
    return h(Drawer, { T, onClose, width: 860, label: "Pendiente" },
      h("div", { style: { background: T.surface, padding: "18px 22px", borderBottom: `1px solid ${T.border}`, display: "flex", flexDirection: "column", gap: "6px" } },
        h("div", { style: { display: "flex", justifyContent: "space-between", alignItems: "center", gap: "10px" } },
          h("span", { style: { fontSize: "12px", color: T.inkSoft, fontWeight: 700, textTransform: "uppercase", letterSpacing: ".06em" } }, "Se fue con pendientes"),
          h("button", { onClick: onClose, "aria-label": "Cerrar", style: { border: "none", background: "transparent", cursor: "pointer", fontSize: "22px", color: T.inkSoft } }, "×")),
        h("div", { style: { fontFamily: F.display, fontSize: "24px", fontWeight: 800 } }, p.cliente ? nombreCli(p.cliente) : vehDe(p)),
        h("div", { style: { fontSize: "13.5px", color: T.inkSoft, display: "flex", gap: "8px", flexWrap: "wrap", alignItems: "center" } },
          h("span", null, vehDe(p)),
          h(Chip, { c: m[2] }, m[1]),
          pend ? h(Chip, { c: vc ? "ambar" : "gris" }, `Se fue el ${fDia(p.se_fue)}${p.previsto ? ` · previsto ${fDia(p.previsto)}` : ""}`) : p.estado === "resuelto" ? h(Chip, { c: "verde" }, `Resuelto el ${fDia(p.resuelto_at)} · ${comoLbl(p.resuelto_como)}`) : h(Chip, { c: "gris" }, "Anulado"),
          h(Chip, { c: cb[0] }, cb[1]),
          p.cliente ? h("span", null, "Ficha: ", h(NombreLink, { c: p.cliente, onCliente })) : null,
          p.garantia ? h("button", { onClick: () => irA("garantias", { acllar_garantia_abrir: p.garantia.id }), style: btn(T, "s") }, `Garantía ${p.garantia.numero} →`) : null,
          p.caso ? h("button", { onClick: () => irA("clientes", { acllar_crm_abrir_caso: p.caso.id }), style: btn(T, "s") }, "Caso →") : null)),
      h("div", { style: { padding: "18px 22px", display: "flex", flexDirection: "column", gap: "14px" } },
        msg ? h("div", { "data-pend-msg": "1", style: { fontSize: "13px", color: /No se pudo|no puede/.test(msg) ? T.danger : T.ok } }, msg) : null,
        h(Box, { T, tone: vc ? "ambar" : null }, h(Lbl, { T }, "Qué queda por hacer"), h("div", { "data-pend-que-ver": "1", style: { fontSize: "15px", whiteSpace: "pre-wrap" } }, p.que),
          p.nota ? h("div", { style: { fontSize: "13px", color: T.inkSoft, marginTop: "6px" } }, p.nota) : null,
          vc ? h("div", { style: { fontSize: "12.5px", color: CH.ambar.fg, fontWeight: 700, marginTop: "6px" } }, `La fecha prevista (${fDia(p.previsto)}) ya pasó: conviene preguntar.`) : null),
        h(Box, { T }, h(Lbl, { T }, pend ? "Resolver" : "Cierre"),
          pend ? (panel === "resolver" ? h("div", { style: { display: "flex", flexDirection: "column", gap: "10px" } },
                h(Seg, { T, opts: COMO, value: cierre.como, onChange: (c) => setCierre((x) => ({ ...x, como: c })) }),
                h("div", { style: { display: "grid", gridTemplateColumns: "200px 1fr", gap: "8px" } },
                  h(Field, { T, label: "Fecha" }, h("input", { type: "date", "aria-label": "Fecha de la resolución", value: cierre.fecha, onChange: (e) => setCierre((x) => ({ ...x, fecha: e.target.value })), style: I })),
                  h(Field, { T, label: "Nota (opcional)" }, h("input", { "aria-label": "Nota de la resolución", value: cierre.nota, onChange: (e) => setCierre((x) => ({ ...x, nota: e.target.value })), placeholder: "p. ej. Llegó el brazo; cita el martes", style: I }))),
                cierre.como === "cita" ? h("div", { style: { fontSize: "12.5px", color: T.inkSoft } }, p.caso_id || p.garantia_id ? "Al confirmar se abre el calendario para colocar la cita de este " + (p.garantia_id ? "expediente de garantía." : "caso.") : "Al confirmar se abre el calendario.") : null,
                h("div", { style: { display: "flex", gap: "8px" } }, h("button", { "data-pend-resolver-ok": "1", disabled: trab, onClick: resolver, style: btn(T, "p") }, cierre.como === "cita" ? "Resolver y dar cita" : "Marcar como resuelto"), h("button", { onClick: () => setPanel(null), style: btn(T) }, "Cancelar")))
              : panel === "anular" ? h("div", { style: { display: "flex", flexDirection: "column", gap: "8px" } },
                h(Field, { T, label: "Por qué se anula (obligatorio)" }, h("input", { "aria-label": "Motivo de anular", value: cierre.nota, onChange: (e) => setCierre((x) => ({ ...x, nota: e.target.value })), placeholder: "p. ej. Apuntado por error; repetido", style: I })),
                h("div", { style: { display: "flex", gap: "8px" } }, h("button", { "data-pend-anular-ok": "1", disabled: trab || !cierre.nota.trim(), onClick: () => upd({ estado: "anulado", nota_cierre: cierre.nota.trim() }, "Pendiente anulado."), style: { ...btn(T), color: T.danger } }, "Anular"), h("button", { onClick: () => setPanel(null), style: btn(T) }, "Cancelar")))
              : h("div", { style: { display: "flex", gap: "8px", flexWrap: "wrap" } },
                  h("button", { "data-pend-resolver": "1", onClick: () => { setCierre({ como: "cita", fecha: hoyISO(), nota: "" }); setPanel("resolver"); }, style: btn(T, "p") }, p.motivo === "respuesta_marca" ? "Contestó la marca: resolver…" : "Llegó la pieza / resolver…"),
                  h("button", { "data-pend-anular": "1", onClick: () => { setCierre({ como: "cita", fecha: hoyISO(), nota: "" }); setPanel("anular"); }, style: btn(T) }, "Anular (apuntado por error)…")))
            : h("div", { style: { display: "flex", gap: "10px", alignItems: "center", flexWrap: "wrap" } },
                h("span", { style: { fontSize: "13.5px" } }, p.estado === "resuelto" ? `Resuelto el ${fDia(p.resuelto_at)} · ${comoLbl(p.resuelto_como)}` : "Anulado", p.nota_cierre ? ` · ${p.nota_cierre}` : ""),
                h("button", { "data-pend-reabrir": "1", disabled: trab, onClick: () => upd({ estado: "pendiente", resuelto_at: null, resuelto_como: null }, "Reabierto: vuelve a estar pendiente."), style: btn(T, "s") }, "Reabrir (sigue pendiente)"))),
        h(Box, { T }, h(Lbl, { T }, "Datos"),
          h("div", { style: { display: "flex", flexDirection: "column", gap: "10px" } },
            h(Field, { T, label: "Qué queda por hacer" }, h("textarea", { "aria-label": "Editar qué queda por hacer", rows: 3, value: d.que, onChange: set("que"), style: { ...I, resize: "vertical" } })),
            h(ElegirMotivo, { T, value: d.motivo, onChange: (x) => setD((y) => ({ ...y, motivo: x })) }),
            h("div", { style: { display: "grid", gridTemplateColumns: "1fr 1fr", gap: "8px" } },
              h(Field, { T, label: "Fecha en que se fue" }, h("input", { type: "date", value: d.se_fue || "", onChange: set("se_fue"), style: I })),
              h(Field, { T, label: "Fecha prevista" }, h("input", { type: "date", value: d.previsto || "", onChange: set("previsto"), style: I }))),
            h(Field, { T, label: "Nota" }, h("input", { "aria-label": "Editar nota", value: d.nota, onChange: set("nota"), style: I })),
            h("div", { style: { display: "flex", justifyContent: "flex-end" } }, h("button", { "data-pend-guardar": "1", onClick: guardarDatos, disabled: trab, style: btn(T, "p") }, "Guardar datos")))),
        h(Box, { T }, h(Lbl, { T }, "Historial"),
          !ev.length ? h("div", { style: { color: T.inkFaint, fontSize: "13px" } }, "Sin movimientos.")
            : h("div", { "data-pend-hist": "1", style: { display: "flex", flexDirection: "column", gap: "8px" } }, ev.map((e) => h("div", { key: e.id, style: { display: "grid", gridTemplateColumns: "120px 1fr", gap: "10px", fontSize: "13px", borderTop: `1px solid ${T.border}`, paddingTop: "6px" } },
                h("div", { style: { color: T.inkSoft } }, fFechaHora(e.at)),
                h("div", null, h("b", null, quien(e.autor)), " · ", textoEv(e))))))));
  }

  // ---------- recuadro para la ficha de un caso o de una garantía ----------
  // Muestra lo que quedó pendiente de esa visita y el botón «Se va con cosas pendientes…».
  function EnFicha({ T, F, caso_id, garantia_id, cliente, vehiculo }) {
    const [lista, setLista] = useState(null); const [nuevo, setNuevo] = useState(false); const [msg, setMsg] = useState("");
    const rol = window.acllarCloud && window.acllarCloud.rol ? window.acllarCloud.rol() : null;
    const puede = !rol || ["admin", "taller"].includes(rol);
    const cargar = async () => { if (!puede) return; const col = garantia_id ? "garantia_id" : "caso_id", idv = garantia_id || caso_id; if (!idv) return;
      const { data } = await sb().from("taller_pendientes").select("id,que,motivo,previsto,se_fue,estado").eq(col, idv).eq("estado", "pendiente").order("se_fue"); setLista(data || []); };
    useEffect(() => { cargar(); }, [caso_id, garantia_id]);
    if (!puede || !lista) return null;
    const abrir = (id) => { irA("clientes", { acllar_crm_vista_ir: "pendientes", acllar_pendiente_abrir: id }); };
    return h(Box, { T, tone: lista.length ? "violeta" : null },
      h("div", { "data-pend-en-ficha": String(lista.length), style: { display: "flex", justifyContent: "space-between", alignItems: "center", gap: "8px", flexWrap: "wrap" } },
        h(Lbl, { T }, lista.length ? `Se fue con ${lista.length === 1 ? "1 cosa pendiente" : lista.length + " cosas pendientes"}` : "¿Se va con algo sin terminar?"),
        h("button", { "data-pend-desde-ficha": "1", onClick: () => setNuevo(true), style: { ...btn(T, "s"), marginBottom: "8px" } }, "↩ Se va con cosas pendientes…")),
      lista.length ? h("div", { style: { display: "flex", flexDirection: "column", gap: "6px" } }, lista.map((p) => { const m = mot(p.motivo);
          return h("button", { key: p.id, onClick: () => abrir(p.id), style: { textAlign: "left", cursor: "pointer", border: `1px solid ${T.border}`, background: T.bg, borderRadius: "10px", padding: "8px 10px", display: "flex", gap: "8px", alignItems: "center", flexWrap: "wrap", color: T.ink, fontFamily: F.body } },
            h("span", { style: { flex: "1 1 220px", fontSize: "13.5px", fontWeight: 700, whiteSpace: "pre-wrap" } }, p.que), h(Chip, { c: m[2] }, m[1]),
            p.previsto ? h("span", { style: { fontSize: "12px", color: vencido(p) ? CH.ambar.fg : T.inkSoft } }, `previsto ${fDia(p.previsto)}`) : null,
            h("span", { style: { fontSize: "12px", color: T.inkSoft } }, "Ver en Pendientes →")); }))
        : h("div", { style: { fontSize: "12.5px", color: T.inkSoft } }, "Si el vehículo se va y queda algo por hacer (pieza pedida, respuesta de la marca, pieza incorrecta…), apúntalo aquí y aparecerá en CASOS → «Se fueron con pendientes»."),
      msg ? h("div", { style: { fontSize: "12.5px", color: T.ok, marginTop: "6px" } }, msg) : null,
      nuevo ? h(NuevoPendiente, { T, F, inicial: { cliente, caso_id: garantia_id ? null : caso_id, garantia_id: garantia_id || null, vehiculo }, onClose: () => setNuevo(false),
        onCreated: () => { setNuevo(false); setMsg("Apuntado. Está en CASOS → Se fueron con pendientes (y sale de «Mis tareas»)."); cargar(); try { window.dispatchEvent(new Event("acllar-pendientes-cambio")); } catch (e) {} } }) : null);
  }

  window.AcllarPendientes = PendientesView;
  window.AcllarPendientes.EnFicha = EnFicha;
  window.AcllarPendientes.Nuevo = NuevoPendiente;
  window.AcllarPendientes._test = { vencido, dias, cobroDe, MOTIVOS };
})();
