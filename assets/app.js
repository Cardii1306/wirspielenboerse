(() => {
"use strict";
const CFG = window.SPIEL || {};
const $ = s => document.querySelector(s);
const app = $("#app"), dlg = $("#dlg");
const CATS = { aktie: "Aktien", index: "Indizes", anleihe: "Staatsanleihen", rohstoff: "Rohstoffe", krypto: "Krypto", waehrung: "Währungen", option: "Optionsscheine" };
const LEVS = [1, 2, 3, 5, 10, 15, 20, 30];

/* ---------- Kleine Helfer ---------- */
// Baut DOM-Elemente. Texte landen immer als Textknoten, nie als HTML.
function h(tag, props, ...kids) {
  const e = document.createElement(tag);
  for (const [k, v] of Object.entries(props || {})) {
    if (v == null || v === false) continue;
    if (k.startsWith("on")) e.addEventListener(k.slice(2), v);
    else if (k === "class") e.className = v;
    else if (k in e && k !== "list" && k !== "style") e[k] = v;
    else e.setAttribute(k, v === true ? "" : v);
  }
  e.append(...kids.flat(9).filter(x => x != null && x !== false));
  return e;
}
const svg = (tag, props, ...kids) => {
  const e = document.createElementNS("http://www.w3.org/2000/svg", tag);
  for (const [k, v] of Object.entries(props || {})) if (v != null) e.setAttribute(k, v);
  e.append(...kids.filter(x => x != null)); return e;
};
const store = {
  get token() { try { return localStorage.getItem("bs_token"); } catch { return this._t; } },
  set token(v) { this._t = v; try { v ? localStorage.setItem("bs_token", v) : localStorage.removeItem("bs_token"); } catch {} }
};
const nf = (d, x = {}) => new Intl.NumberFormat("de-DE", { minimumFractionDigits: d, maximumFractionDigits: d, ...x });
const F0 = nf(0), F2 = nf(2);
const minus = s => s.replace("-", "−");
const eur = (v, d = 2) => minus((d ? F2 : F0).format(Math.abs(v) < .005 ? 0 : v)) + " €";
const sEur = v => (v > .005 ? "+" : "") + eur(v);
const pct = (v, d = 2) => { v = Number.isFinite(v) ? v : 0; const r = +(v * 100).toFixed(d); return (r > 0 ? "+" : "") + minus(nf(d).format(r || 0)) + " %"; };
const plainPct = v => minus(nf(0, { maximumFractionDigits: 2 }).format(v * 100)) + " %";
const tone = v => v > .00005 ? "up" : v < -.00005 ? "down" : "mute";
const SYM = { EUR: "€", USD: "$", GBP: "£" };
function money(v, cur) {
  if (cur === "GBp" || cur === "GBX") { v /= 100; cur = "GBP"; }
  const a = Math.abs(v); if (a > 0 && a < .001) return minus(new Intl.NumberFormat("de-DE", { maximumSignificantDigits: 4 }).format(v)) + " " + (SYM[cur] || cur);
  const d = a >= 10 ? 2 : a >= 1 ? 3 : a >= .1 ? 4 : 5;
  return minus(nf(d).format(v)) + " " + (SYM[cur] || cur);
}
const num = s => { s = String(s).trim().replace(/[\s€%]/g, ""); if (s.includes(",")) s = s.replace(/\./g, "").replace(",", "."); else if (/^\d{1,3}(\.\d{3})+$/.test(s)) s = s.replace(/\./g, ""); return s === "" ? NaN : Number(s); };
const TZ = "Europe/Berlin";
const df = o => new Intl.DateTimeFormat("de-DE", { timeZone: TZ, ...o });
const D = { day: df({ day: "numeric", month: "long", year: "numeric" }), dt: df({ day: "numeric", month: "short", hour: "2-digit", minute: "2-digit" }), time: df({ hour: "2-digit", minute: "2-digit" }), d: df({ day: "numeric", month: "short" }), dy: df({ day: "numeric", month: "short", year: "numeric" }), my: df({ month: "short", year: "numeric" }) };
const date = (t, f = "day") => D[f].format(t * 1000);
let toastT;
function toast(m) { const t = $("#toast"); t.textContent = m; t.classList.add("on"); clearTimeout(toastT); toastT = setTimeout(() => t.classList.remove("on"), 4200); }

/* ---------- Daten ---------- */
let S = null, M = [], I = {}, curves = {}, curvesAt = 0, marketAt = 0, skew = 0;
async function rpc(fn, args = {}) {
  const key = CFG.supabaseKey, H = { "Content-Type": "application/json", apikey: key };
  if (key.startsWith("eyJ")) H.Authorization = "Bearer " + key;
  const r = await fetch(CFG.supabaseUrl.replace(/\/+$/, "") + "/rest/v1/rpc/" + fn, { method: "POST", headers: H, body: JSON.stringify(args) });
  if (!r.ok) throw new Error("HTTP " + r.status);
  return r.json();
}
async function act(fn, args, btn) {
  if (btn) btn.disabled = true;
  try { const r = await rpc(fn, args); if (r && r.error) return r; await load(); if (view && me() && !fn.startsWith("bs_admin")) view.update(); return r; }
  catch { return { error: "Keine Verbindung zum Server. Bitte versuche es noch einmal." }; }
  finally { if (btn) btn.disabled = false; }
}
async function load() {
  const fresh = Date.now() - marketAt > 55e3;   // Kurse ändern sich höchstens einmal pro Minute
  const [s, m] = await Promise.all([rpc("bs_state", { p_token: store.token || null }), fresh ? rpc("bs_market") : M]);
  S = s; if (fresh) { M = m; marketAt = Date.now(); I = Object.fromEntries(m.map(x => [x.id, x])); } skew = s.now - Date.now() / 1000;
  if (store.token && !s.me) store.token = null;
  if (s.phase !== "aufbau" && Date.now() - curvesAt > 3e5) { curves = await rpc("bs_curves"); curvesAt = Date.now(); }
}
const now = () => Date.now() / 1000 + skew;
const me = () => S && S.me;
// Verlauf plus aktueller Stand als letzter Punkt
function curve(id, total, days) {
  let p = (curves[id] || []).slice();
  if (S.phase === "spiel") p.push([now(), total]);
  if (days) { const a = now() - days * 86400; p = p.filter((x, i) => x[0] >= a || (p[i + 1] && p[i + 1][0] >= a)); }
  return p;
}

/* ---------- Diagramm ---------- */
// series: [{pts:[[t,v]], color, w, dash, label, name}], ref: [{v,label,color}]
function chart(o) {
  const box = h("div", { class: "chart" }), H = o.height || 280; let hot = null;
  box.style.minHeight = H + "px";
  function draw() {
    const W = box.clientWidth; if (!W) return;
    const all = o.series.filter(s => s.pts.length); box.replaceChildren(); if (!all.length) return;
    const R = o.labels ? Math.min(130, W * .28) : 0, T = 14, B = 24, iw = W - R - 4, ih = H - T - B;
    // Bei Kursen zählt die Reihenfolge (keine Lücken über Nacht), bei Verläufen die echte Zeit
    const idx = o.byIndex, base = all[0].pts;
    let x0 = Infinity, x1 = -Infinity, lo = Infinity, hi = -Infinity;
    for (const s of all) for (const [t, v] of s.pts) { x0 = Math.min(x0, t); x1 = Math.max(x1, t); lo = Math.min(lo, v); hi = Math.max(hi, v); }
    for (const r of o.ref || []) { lo = Math.min(lo, r.v); hi = Math.max(hi, r.v); }
    if (hi - lo < hi * .004) { const m = (hi + lo) / 2; lo = m * .997; hi = m * 1.003; }
    const pad = (hi - lo) * .06; lo -= pad; hi += pad;
    const X = (t, i) => idx ? iw * i / Math.max(1, base.length - 1) : iw * (t - x0) / Math.max(1, x1 - x0);
    const Y = v => T + ih * (1 - (v - lo) / (hi - lo));
    const g = svg("svg", { viewBox: `0 0 ${W} ${H}`, height: H, role: "img", "aria-label": o.title });
    for (const r of o.ref || []) {
      const y = Y(r.v);
      g.append(svg("line", { x1: 0, x2: iw, y1: y, y2: y, stroke: r.color || "var(--other)", "stroke-width": 1.5, "stroke-dasharray": "2 5", "stroke-linecap": "round" }));
      if (r.label) { const t = svg("text", { x: 0, y: y > H - B - 20 ? y - 7 : y + 17, style: `fill:${r.color || "var(--mute)"}` }); t.textContent = r.label; g.append(t); }
    }
    const order = [...all].sort((a, b) => (a.z || 0) - (b.z || 0));
    for (const s of order) {
      const d = s.pts.map((p, i) => (i ? "L" : "M") + X(p[0], i).toFixed(1) + " " + Y(p[1]).toFixed(1)).join("");
      const lit = hot === s.id && s.id != null;
      g.append(svg("path", { d, fill: "none", stroke: lit ? "var(--focus)" : s.color, "stroke-width": lit ? 3 : s.w || 2, "stroke-dasharray": s.dash, "stroke-linejoin": "round", "stroke-linecap": "round" }));
      if (s.end !== false) { const p = s.pts[s.pts.length - 1]; g.append(svg("circle", { cx: X(p[0], s.pts.length - 1), cy: Y(p[1]), r: (s.w || 2) + 1.5, fill: lit ? "var(--focus)" : s.color })); }
    }
    if (o.labels) { // Namen am Linienende, wichtige zuerst, ohne Überlappung
      const used = [];
      for (const s of [...order].reverse().sort((a, b) => (b.id === hot) - (a.id === hot))) {
        const y = Y(s.pts[s.pts.length - 1][1]); if (used.some(u => Math.abs(u - y) < 16)) continue; used.push(y);
        const t = svg("text", { x: iw + 12, y: y + 4, style: `fill:${s.id === hot ? "var(--focus)" : s.z ? "var(--ink)" : "var(--mute)"};font-weight:${s.z ? 700 : 550}` });
        t.textContent = s.name.length > 15 ? s.name.slice(0, 14) + "…" : s.name; g.append(t);
      }
    }
    const fmt = t => date(t, o.fmt || (x1 - x0 < 2 * 86400 ? "time" : x1 - x0 < 300 * 86400 ? "d" : "my"));
    const n = W < 480 ? 3 : 4, ticks = x1 > x0 ? n : 1;
    for (let k = 0; k < ticks; k++) {
      const f = ticks > 1 ? k / (ticks - 1) : 0, i = Math.round(f * (base.length - 1)), t = idx ? base[i][0] : x0 + f * (x1 - x0);
      const e = svg("text", { x: iw * f, y: H - 4, "text-anchor": k === 0 ? "start" : k === ticks - 1 ? "end" : "middle" }); e.textContent = fmt(t); g.append(e);
    }
    const cross = svg("line", { y1: T, y2: H - B, stroke: "var(--mute)", "stroke-width": 1, visibility: "hidden" }), dots = svg("g", {}); g.append(cross, dots);
    const tip = h("div", { class: "tip", hidden: true }); box.append(g, tip);
    const off = () => { tip.hidden = true; cross.setAttribute("visibility", "hidden"); dots.replaceChildren(); };
    const move = ev => {
      const px = Math.max(0, Math.min(iw, ev.clientX - box.getBoundingClientRect().left)); let t;
      if (idx) t = base[Math.round(px / iw * (base.length - 1))][0];
      else { const want = x0 + px / iw * (x1 - x0); let best = Infinity; for (const s of all) for (const p of s.pts) { const q = Math.abs(p[0] - want); if (q < best) { best = q; t = p[0]; } } }
      const rows = []; dots.replaceChildren(); let cx = 0;
      for (const s of all) {
        let k = -1; for (let i = 0; i < s.pts.length && s.pts[i][0] <= t + 1; i++) k = i; if (k < 0) continue;
        const v = s.pts[k][1]; cx = idx ? X(t, k) : X(t);
        rows.push([v, s]); dots.append(svg("circle", { cx, cy: Y(v), r: 4, fill: s.id === hot && hot != null ? "var(--focus)" : s.color, stroke: "var(--bg)", "stroke-width": 2 }));
      }
      cross.setAttribute("x1", cx); cross.setAttribute("x2", cx); cross.setAttribute("visibility", "visible");
      rows.sort((a, b) => b[0] - a[0]);
      tip.replaceChildren(h("div", { class: "mute" }, date(t, o.tipFmt || "dt")), ...rows.map(([v, s]) => h("div", { class: "k" }, h("b", {}, o.value(v)), all.length > 1 && h("span", { class: s.z ? "" : "mute" }, s.name))));
      tip.hidden = false; const w = tip.offsetWidth; tip.style.left = Math.max(0, Math.min(W - w, cx + (cx + w + 14 > W ? -w - 14 : 14))) + "px";
    };
    g.addEventListener("pointermove", move); g.addEventListener("pointerdown", move); g.addEventListener("pointerleave", off);
  }
  const ro = new ResizeObserver(draw); ro.observe(box);
  return { el: box, set(n) { Object.assign(o, n); draw(); }, heat(id) { if (hot !== id) { hot = id; draw(); } } };
}

/* ---------- Bausteine ---------- */
const badge = i => h("div", { class: "badge", "aria-hidden": "true" }, i.opt ? (i.opt.cp > 0 ? "Call" : "Put") : i.cat === "waehrung" ? ({ USD: "$", GBP: "£", CHF: "CHF", JPY: "¥" }[i.id] || i.id) : i.id.slice(0, 5));
const sideText = (side, lev, i) => i && i.opt ? i.sub : (side > 0 ? "Long" : "Short") + (lev > 1 ? ", Hebel " + lev : "");
const chips = (opts, val, on, cls = "") => {
  const el = h("div", { class: "chips " + cls }); const set = v => { for (const b of el.children) b.setAttribute("aria-pressed", b.dataset.v === String(v)); };
  for (const [v, l] of opts) { const b = h("button", { type: "button", onclick: () => { set(v); on(v); } }, l); b.dataset.v = v; el.append(b); }
  set(val); el.set = set; return el;
};
function marketRow(i) {
  const ch = i.p / i.v - 1;
  return h("li", {}, h("a", { class: "row", href: "#/w/" + i.id }, badge(i),
    h("div", {}, h("div", { class: "t" }, i.name), h("div", { class: "s" }, i.sub)),
    h("div", { class: "r" }, h("div", { class: "t" }, money(i.p, i.c)), h("div", { class: "small " + tone(ch) }, pct(ch)))));
}
const quote = (n, pre) => h("p", { class: "quote" }, pre && h("span", { class: "mute" }, pre + " "), `„${n}“`);
const noteInput = (v, on) => { const c = h("span", { class: "num", style: "font-size:14px" }), i = h("input", { value: v || "", maxLength: 140, autocomplete: "off", placeholder: "Warum? Ein Satz reicht", "aria-label": "Begründung", oninput: e => { on(e.target.value); c.textContent = e.target.value.length > 100 ? 140 - e.target.value.length : ""; } }); const el = h("div", { class: "inp" }, i, c); el.input = i; return el; };
function noteDialog(o, i) {
  let v = o.note || ""; const err = h("p", { class: "errline", role: "alert" }), b = h("button", { class: "btn" }, "Speichern");
  const box = noteInput(v, x => { v = x; });
  openDialog("Begründung", h("form", { class: "form", onsubmit: async e => { e.preventDefault(); const r = await act("bs_note", { p_token: store.token, p_order: o.id, p_note: v }, b); if (r.error) { err.textContent = r.error; return; } dlg.close(); toast(v.trim() ? "Begründung gespeichert" : "Begründung entfernt"); } },
    h("p", { class: "mute" }, `Dein Satz zu ${i.name}. Alle sehen ihn, sobald die Order ausgeführt ist. Danach lässt er sich nicht mehr ändern.`), box, err, b)); box.input.focus();
}
/* Aktivität: Käufe ohne Begründung, die ein Spieler fast gleichzeitig macht, werden zusammengefasst */
const feedName = x => (I[x.i] || {}).name || x.n || x.i;
function feedGroups(L) {
  const out = [], G = new Map();
  for (const x of L) { const k = x.kind === "eroeffnet" && !x.note && `${x.pid}:${Math.floor(x.t / 600)}`; if (k && G.has(k)) { G.get(k).push(x); continue; } const g = [x]; if (k) G.set(k, g); out.push(g); }
  return out;
}
function feedRow(g, solo) {
  const x = g[0], i = I[x.i], self = me() && me().id === x.pid, buy = x.kind === "eroeffnet", many = g.length > 1, r = x.pnl != null && x.amount - x.pnl > 0 ? x.pnl / (x.amount - x.pnl) : null;
  const W = y => { const n = feedName(y); return I[y.i] ? h("a", { href: "#/w/" + y.i }, n) : n; }, who = solo ? null : h("a", { href: self ? "#/" : "#/spieler/" + x.pid }, x.who);
  const sub = !who, txt = { eroeffnet: [" hat ", W(x), x.side < 0 ? " geshortet" : " gekauft"], geschlossen: x.side < 0 ? [" hat den Short auf ", W(x), " geschlossen"] : [" hat ", W(x), " verkauft"], "stop-loss": [": Verlustgrenze bei ", W(x), " erreicht"], "take-profit": [": Gewinnziel bei ", W(x), " erreicht"], totalverlust: [": Totalverlust mit ", W(x)], verfall: [": ", W(x), " ist ausgelaufen"] }[x.kind];
  const soloTxt = { eroeffnet: [W(x), x.side < 0 ? " geshortet" : " gekauft"], geschlossen: [x.side < 0 ? "Short auf " : "", W(x), x.side < 0 ? " geschlossen" : " verkauft"], "stop-loss": ["Verlustgrenze bei ", W(x), " erreicht"], "take-profit": ["Gewinnziel bei ", W(x), " erreicht"], totalverlust: ["Totalverlust mit ", W(x)], verfall: [W(x), " ist ausgelaufen"] }[x.kind];
  const max = g.length > 7 ? 6 : 7, names = g.slice(0, max).flatMap((y, n) => [n ? ", " : "", W(y), y.side < 0 ? " (short)" : ""]);
  return h("li", { class: "feed" }, h("div", {}, h("p", {}, many ? [who, sub ? `${g.length} Käufe: ` : ` hat ${g.length} Werte gekauft: `, ...names, g.length > max ? ` und ${g.length - max} weitere` : ""] : sub ? soloTxt : [who, ...txt]),
    x.note && quote(x.note, buy ? "" : "Beim Kauf:"), h("p", { class: "s" }, [date(x.t, "dt"), !many && buy && eur(x.amount, 0), !many && x.lev > 1 && "Hebel " + x.lev].filter(Boolean).join(", "))),
    r != null && h("div", { class: "r " + tone(r) }, pct(r, 1)));
}
function feedBlock(pid, more) {
  let L = [], end = false, busy = false; const ul = h("ul", { class: "list" }), btn = h("button", { class: "btn soft inline", style: "margin-top:20px", hidden: true, onclick: () => get(L[L.length - 1].id) }, "Ältere zeigen");
  const draw = () => { ul.replaceChildren(...(L.length ? (more ? feedGroups(L) : feedGroups(L).slice(0, 8)).map(g => feedRow(g, !!pid)) : [h("li", { class: "mute", style: "padding:13px 0" }, S.phase === "aufbau" ? "Hier steht ab dem Spielstart, wer was kauft und verkauft." : "Noch keine Käufe oder Verkäufe.")])); btn.hidden = !more || end || !L.length; };
  const get = async before => {
    if (busy) return; busy = true;
    try { const a = await rpc("bs_feed", { p_before: before || null, p_player: pid || null }); if (before || L.length === 0) end = a.length < 60; const seen = new Set(a.map(x => x.id)); L = [...a, ...L.filter(x => !seen.has(x.id))].sort((x, y) => y.id - x.id); draw(); }
    catch { if (!L.length) ul.replaceChildren(h("li", { class: "mute", style: "padding:13px 0" }, "Die Aktivität ist gerade nicht abrufbar.")); } busy = false;
  };
  get(); return { el: h("div", {}, ul, btn), update: () => get() };
}
function vFeed() {
  const f = feedBlock(null, true);
  return { el: h("div", { style: "max-width:720px" }, h("div", { class: "head", style: "margin-bottom:14px" }, h("h1", {}, "Aktivität"), S.phase === "spiel" && h("span", { class: "live on small mute" }, "Live")), f.el), update: f.update };
}
function posRow(p, mine) {
  const i = I[p.i] || { id: p.i, name: p.i }, r = p.value / p.stake - 1;
  const kids = [badge(i), h("div", {}, h("div", { class: "t" }, i.name), h("div", { class: "s" }, (p.plan ? "Sparplan" : sideText(p.side, p.lev, i)) + (p.closing ? ", Verkauf wartet auf Kurs" : "")), p.note && quote(p.note)),
    h("div", { class: "r" }, h("div", { class: "t" }, eur(p.value)), h("div", { class: "small " + tone(r) }, pct(r)))];
  return h("li", {}, mine ? h("button", { class: "row", onclick: () => positionDialog(p.id) }, kids) : h("a", { class: "row", href: "#/w/" + p.i }, kids));
}
function orderRow(o) {
  const i = I[o.i] || { id: o.i, name: o.i }, open = o.kind === "open";
  return h("li", {}, h("div", { class: "row" }, badge(i),
    h("div", {}, h("a", { class: "t", href: "#/w/" + o.i, style: "text-decoration:none;display:block" }, i.name), h("div", { class: "s" }, o.plan ? "Sparplan" : open ? sideText(o.side, o.lev, i) : "Verkauf " + plainPct(o.fraction)),
      o.note && quote(o.note), open && !o.plan && S.phase !== "ende" && h("button", { class: "x", style: "padding:4px 0 0", onclick: () => noteDialog(o, i) }, o.note ? "Begründung ändern" : "Begründen")),
    h("div", { class: "r" }, open && h("div", { class: "t" }, eur(o.stake)),
      h("button", { class: "x", onclick: async e => { const r = await act("bs_cancel", { p_token: store.token, p_order: o.id }, e.target); toast(r.error || (S.phase === "aufbau" ? i.name + " entfernt" : "Order gelöscht")); render(); } }, S.phase === "aufbau" ? "Entfernen" : "Order löschen"))));
}
function planRow(x, mine = true) {
  const i = I[x.i] || { id: x.i, name: x.i }, kids = [badge(i), h("div", {}, h("div", { class: "t" }, i.name), h("div", { class: "s" }, `${EVERY[x.every]}, nächster Kauf ${date(x.next, "d")}`)), h("div", { class: "r" }, h("div", { class: "t" }, eur(x.amount)))];
  return h("li", {}, mine ? h("button", { class: "row", onclick: () => planDialog(x.id) }, kids) : h("div", { class: "row" }, kids));
}
// Eingaben für einen Sparplan, genutzt beim Anlegen und Ändern
function planForm(instrument, plan, done) {
  let every = plan ? plan.every : "monat"; const err = h("p", { class: "errline", role: "alert" }), info = h("dl", { class: "kv" }), go = h("button", { class: "btn" });
  const amt = h("input", { id: "pamt", inputMode: "decimal", placeholder: "0", autocomplete: "off", value: plan ? nf(0, { maximumFractionDigits: 2 }).format(plan.amount) : "", oninput: () => calc() });
  const calc = () => {
    const v = num(amt.value) || 0, per = { woche: 52, zweimal: 24, monat: 12 }[every], n = v > 0 && me() ? Math.floor(me().cash / v) : 0;
    const next = plan && plan.every === every ? plan.next : S.runs[every];
    info.replaceChildren(...[["Nächster Kauf", date(next)], v > 0 && ["Im Jahr etwa", eur(v * per, 0)], v > 0 && me() && ["Freies Guthaben reicht für", n + (n === 1 ? " Kauf" : " Käufe")], ["Ordergebühr", "keine"]].filter(Boolean).map(([a, b]) => h("div", {}, h("dt", {}, a), h("dd", {}, b))));
    go.textContent = !me() ? "Erst Namen eintragen" : plan ? "Änderung speichern" : "Sparplan anlegen"; go.disabled = !!me() && !(v > 0);
  };
  const el = h("form", { class: "form", onsubmit: async e => { e.preventDefault(); err.textContent = ""; if (!me()) { location.hash = "#/"; return; }
    const x = await act("bs_plan_save", { p_token: store.token, p_instrument: instrument, p_amount: num(amt.value), p_every: every, p_id: plan ? plan.id : null }, go);
    if (x.error) { err.textContent = x.error; return; } toast(plan ? "Sparplan geändert" : "Sparplan angelegt"); if (!plan) { amt.value = ""; calc(); } done && done(); } },
    h("div", {}, h("label", { class: "small mute", htmlFor: "pamt", style: "font-weight:550" }, "Betrag pro Kauf"), h("div", { class: "inp xl" }, amt, h("span", {}, "€"))),
    h("div", { class: "form" }, chips(Object.entries({ woche: "Wöchentlich", zweimal: "2× im Monat", monat: "Monatlich" }), every, v => { every = v; calc(); }, "fill")), info,
    h("p", { class: "mute small" }, "Gekauft wird aus deinem freien Guthaben, ohne Hebel. Reicht es nicht, fällt der Kauf aus."), err, go);
  calc(); return { el, calc };
}
function planDialog(id) {
  const x = me().plans.find(p => p.id === id); if (!x) return; const i = I[x.i] || { name: x.i }, er = h("p", { class: "errline", role: "alert" });
  openDialog("Sparplan " + i.name, planForm(x.i, x, () => { dlg.close(); render(); }).el, h("button", { type: "button", class: "btn soft", style: "margin-top:12px", onclick: async e => { const y = await act("bs_plan_delete", { p_token: store.token, p_id: id }, e.target); if (y.error) { er.textContent = y.error; return; } dlg.close(); toast("Sparplan gelöscht"); render(); } }, "Sparplan löschen"),
    h("p", { class: "mute small", style: "margin-top:12px" }, "Was du schon gekauft hast, bleibt in deinem Portfolio."), er);
}
const plansBlock = m => m.plans.length > 0 && h("div", {}, h("div", { class: "head" }, h("h2", {}, "Sparpläne")), h("ul", { class: "list" }, m.plans.map(x => planRow(x))));
const cashRow = m => h("li", {}, h("div", { class: "row" }, h("div", { class: "badge cash", "aria-hidden": "true" }, "€"),
  h("div", {}, h("div", { class: "t" }, "Guthaben"), h("div", { class: "s" }, S.phase === "aufbau" ? "Bringt ab Spielstart " + plainPct(S.cfg.cashRate) + " Zinsen im Jahr" : plainPct(S.cfg.cashRate) + " im Jahr, bisher " + eur(m.interest))),
  h("div", { class: "r" }, h("div", { class: "t" }, eur(m.cash)))));
function allocation(parts, cash) {
  const sum = {}; for (const [i, v] of parts) { const c = (I[i] || {}).cat; sum[c] = (sum[c] || 0) + v; }
  const L = [...Object.keys(CATS).filter(c => sum[c] > 0).map(c => [c, CATS[c], sum[c]]), ["cash", "Guthaben", cash]].filter(x => x[2] > .5), T = L.reduce((a, x) => a + x[2], 0);
  return h("div", {}, h("div", { class: "alloc", "aria-hidden": "true" }, L.map(([c, , v]) => h("i", { class: "c-" + c, style: `flex:${v / T}` }))),
    h("div", { class: "legend" }, L.map(([c, l, v]) => h("span", {}, h("i", { class: "c-" + c }), l + " " + (v / T < .005 ? "unter 1" : nf(0).format(v / T * 100)) + " %"))));
}
function countdown() {
  const el = h("div", { class: "count" });
  const up = () => { let s = Math.max(0, S.start - now()); el.replaceChildren(...[["Tage", 86400], ["Stunden", 3600], ["Minuten", 60]].map(([l, d]) => { const n = Math.floor(s / d); s -= n * d; return h("div", {}, h("b", {}, n), n === 1 ? l.replace(/e$|n$/, "") : l); })); };
  up(); return { el, update: up };
}

/* ---------- Ansichten: jede liefert {el, update} ---------- */
function vWelcome() {
  const build = S.phase === "aufbau", err = h("p", { class: "errline", role: "alert" });
  const name = h("input", { id: "n", maxLength: 24, required: true, autocomplete: "nickname", placeholder: "Dein Name" });
  const pin = h("input", { id: "p", inputMode: "numeric", maxLength: 8, autocomplete: "off", type: "password", placeholder: "4 bis 8 Ziffern" });
  const code = h("input", { id: "c", autocomplete: "off", placeholder: "Vom Spielleiter" });
  const go = h("button", { class: "btn" }, "Mitmachen");
  const enter = r => { if (r.error) { err.textContent = r.error; return; } store.token = r.token; load().then(() => { location.hash = "#/"; render(); }); };
  const form = h("form", { class: "form", onsubmit: async e => { e.preventDefault(); err.textContent = ""; go.disabled = true; try { enter(await rpc("bs_join", { p_name: name.value, p_pin: pin.value, p_code: code.value })); } catch { err.textContent = "Keine Verbindung zum Server. Bitte versuche es noch einmal."; } go.disabled = false; } },
    h("label", { class: "f", htmlFor: "n" }, "Name", h("div", { class: "inp" }, name)),
    h("label", { class: "f", htmlFor: "p" }, "PIN, wenn niemand sonst in dein Depot soll (freiwillig)", h("div", { class: "inp" }, pin)),
    S.code && h("label", { class: "f", htmlFor: "c" }, "Einladungscode", h("div", { class: "inp" }, code)), err, go);
  const login = p => {
    if (!p.pin) { act("bs_login", { p_player: p.id }).then(enter); return; }
    const i = h("input", { inputMode: "numeric", type: "password", maxLength: 8, autocomplete: "off", "aria-label": "PIN" }), er = h("p", { class: "errline", role: "alert" });
    openDialog("Hallo " + p.name, h("form", { class: "form", onsubmit: async e => { e.preventDefault(); const r = await act("bs_login", { p_player: p.id, p_pin: i.value }); if (r.error) { er.textContent = r.error; i.select(); } else { dlg.close(); enter(r); } } },
      h("label", { class: "f" }, "Deine PIN", h("div", { class: "inp xl" }, i)), er, h("button", { class: "btn" }, "Weiter")));
    i.focus();
  };
  const cd = build ? countdown() : null, race = raceBlock(false);
  const el = h("div", { class: "cols" }, h("div", { class: "stack" },
    h("div", {}, h("h1", {}, `${F0.format(S.cfg.cash)} € Spielgeld, ein Jahr Zeit. Viel Spaß!`),
      h("p", { class: "mute", style: "margin-top:16px;max-width:52ch;font-size:18px" }, build ? "Stell bis zum Spielstart dein Portfolio zusammen: Aktien, Staatsanleihen, Rohstoffe, Krypto. Long oder short, auf Wunsch mit Hebel." : S.phase === "spiel" ? `Das Spiel läuft bis ${date(S.end - 1)}. Einsteigen geht noch.` : "Das Spiel ist beendet. So ist es ausgegangen."), cd && cd.el), race.el),
    h("div", { class: "side stack" }, S.phase !== "ende" && form,
      S.players.length > 0 && h("div", {}, h("h2", {}, "Schon dabei?"), h("p", { class: "mute" }, "Tippe auf deinen Namen."), h("div", { class: "people" }, [...S.players].sort((a, b) => a.name.localeCompare(b.name, "de")).map(p => h("button", { type: "button", onclick: () => login(p) }, p.name))))));
  return { el, update() { cd && cd.update(); race.update(); } };
}

/* Auszeichnungen */
const AWARDS = {
  diamond: ["💎", "Diamond Hands", "Drei Monate nichts verkauft", x => "seit " + date(x.t, "d")],
  kracht: ["💥", "Es kracht", "Größter Gewinn mit einem einzigen Verkauf", x => `${sEur(x.v)} mit ${x.n}`],
  risk: ["🎢", "No Risk no Fun", "Höchster laufender Hebel ab 1.000 € Einsatz", x => `Hebel ${x.lev} auf ${x.n}, ${eur(x.v, 0)}`],
  letzter: ["🐌", "Die Letzten werden die Ersten sein", "Gerade auf dem letzten Platz", () => ""],
  tried: ["🪦", "At least I tried", "Totalverlust erlitten", x => (x.c > 1 ? x.c + "-mal, zuletzt " : "") + x.n],
  rookie: ["🐣", "Rookie", "Zuletzt dazugekommen", x => "am " + date(x.t, "d")] };
let B = [], badgesAt = 0, badgesJob = null;
const loadBadges = async cb => {
  if (S.phase === "aufbau") return;
  if (!badgesJob && Date.now() - badgesAt > 55e3) badgesJob = rpc("bs_badges").then(x => { B = x; badgesAt = Date.now(); }).catch(() => {}).finally(() => { badgesJob = null; });
  await badgesJob; cb();
};
const badgeIcons = id => { const X = B.filter(x => x.pid === id); return X.length ? h("span", { class: "icons" }, X.map(x => h("span", { role: "img", title: AWARDS[x.b][1], "aria-label": AWARDS[x.b][1] }, AWARDS[x.b][0]))) : null; };
const badgeList = id => B.filter(x => x.pid === id).map(x => { const [e, t, d, f] = AWARDS[x.b], z = f(x); return h("li", { class: "award" }, h("span", { class: "em", "aria-hidden": "true" }, e), h("div", {}, h("p", { class: "t" }, t), h("p", { class: "s" }, z ? `${d}: ${z}` : d))); });
function awardBoard() {
  return h("ul", { class: "list" }, Object.entries(AWARDS).map(([k, [e, t, d, f]]) => { const X = B.filter(x => x.b === k);
    return h("li", { class: "award" }, h("span", { class: "em", "aria-hidden": "true" }, e), h("div", {}, h("p", { class: "t" }, t), h("p", { class: "s" }, d),
      X.length ? X.map(x => { const z = f(x), self = me() && me().id === x.pid; return h("p", { class: "who" }, h("a", { href: self ? "#/" : "#/spieler/" + x.pid }, x.who), z && h("span", { class: "mute" }, " " + z)); }) : h("p", { class: "who mute" }, k === "diamond" && S.now < S.start + 90 * 86400 ? "Noch niemand, frühestens Anfang April" : "Noch niemand"))); }));
}
function raceBlock(full) {
  const el = h("div"); let days = 0, c = null;
  const series = () => {
    const mine = me() && me().id, lead = S.players[0] && S.players[0].id, star = mine || lead;
    return [{ id: 0, name: S.bench.name, pts: curve(0, S.bench.total, days), color: "var(--mute)", dash: "1 5", w: 2, z: 1 },
      ...S.players.map(p => ({ id: p.id, name: p.name, pts: curve(p.id, p.total, days), color: p.id === star ? "var(--ink)" : "var(--other)", w: p.id === star ? 3 : 1.75, z: p.id === star ? 2 : 0 }))];
  };
  const body = h("div");
  const update = () => {
    if (S.phase === "aufbau") {
      body.replaceChildren(S.players.length ? h("table", { class: "plan" }, h("thead", {}, h("tr", {}, h("th", {}, "Name"), h("th", {}, "Schon verplant"))),
        h("tbody", {}, [...S.players].sort((a, b) => b.planned - a.planned).map(p => h("tr", { class: me() && me().id === p.id ? "self pick" : "" }, h("td", {}, me() && me().id === p.id ? h("a", { href: "#/" }, p.name) : h("b", { style: "font-weight:600" }, p.name)), h("td", {}, nf(0).format(p.planned / S.cfg.cash * 100) + " %")))))
        : h("div", { class: "void", style: "min-height:140px" }, "Noch ist niemand dabei. Mach den Anfang."));
      return;
    }
    const rows = [...S.players.map(p => ({ ...p })), { id: 0, name: S.bench.name + " (Vergleich)", total: S.bench.total, bench: true }].sort((a, b) => b.total - a.total);
    let n = 0;
    body.replaceChildren(h("table", {}, h("thead", {}, h("tr", {}, h("th", {}, h("span", { hidden: true }, "Platz")), h("th", {}, "Name"), h("th", { class: "hide-s" }, "Heute"), h("th", {}, "Rendite"), h("th", {}, "Gesamt"))),
      h("tbody", {}, rows.map(p => {
        const r = p.total / S.cfg.cash - 1, self = me() && me().id === p.id;
        return h("tr", { class: p.bench ? "bench" : "pick" + (self ? " self" : ""), onmouseenter: () => c && c.heat(p.id), onmouseleave: () => c && c.heat(null), onclick: () => { if (!p.bench) location.hash = self ? "#/" : "#/spieler/" + p.id; } },
          h("td", {}, p.bench ? "" : ++n), h("td", {}, p.bench ? p.name : [h("a", { href: self ? "#/" : "#/spieler/" + p.id }, p.name), full && badgeIcons(p.id)]),
          h("td", { class: "hide-s " + (p.bench ? "" : tone(p.day || 0)) }, p.bench ? "" : pct(p.day || 0)), h("td", { class: p.bench ? "" : tone(r) }, pct(r)), h("td", {}, eur(p.total, 0)));
      }))));
    if (c) c.set({ series: series() });
  };
  if (!full || S.phase === "aufbau") el.append(h("div", { class: "head" }, h("h2", {}, S.phase === "aufbau" ? "Wer ist dabei" : S.phase === "ende" ? "Endstand" : "Bestenliste"), S.phase === "spiel" && h("span", { class: "live on small mute" }, "Live")));
  if (S.phase !== "aufbau" && S.players.length) {
    c = chart({ title: "Verlauf aller Portfolios", height: full ? 360 : 260, series: series(), labels: true, value: v => eur(v, 0), ref: [{ v: S.cfg.cash }] });
    el.append(c.el, h("div", { style: "margin:12px 0 18px -14px" }, chips([[7, "1 Woche"], [30, "1 Monat"], [0, "Gesamt"]], 0, v => { days = v; c.set({ series: series() }); })));
  }
  el.append(body); update(); return { el, update };
}

function vPortfolio() {
  if (!me()) return vWelcome();
  const top = h("div"), body = h("div", { class: "stack" }), side = h("div", { class: "side stack" }); const aw_ = h("div", { hidden: true }); let days = 0, c = null, act_ = null;
  const cd = S.phase === "aufbau" ? countdown() : null;
  const pts = () => curve(me().id, me().total, days);
  if (S.phase !== "aufbau") c = chart({ title: "Verlauf deines Portfolios", height: 280, value: v => eur(v), ref: [{ v: S.cfg.cash }], series: [] });
  const activity = h("ul", { class: "list" });
  const update = () => {
    const m = me(); if (!m) return render();
    const r = m.total / S.cfg.cash - 1, rank = S.players.findIndex(p => p.id === m.id) + 1, mine = S.players[rank - 1] || {};
    if (cd) {
      cd.update();
      top.replaceChildren(h("h1", {}, m.orders.length ? "Dein Portfolio zum Start" : "Stell dein Portfolio zusammen"),
        h("p", { class: "mute", style: "margin-top:12px;max-width:56ch" }, "Bis zum Start kannst du alles umbauen, ohne Gebühren. Gekauft wird zum ersten Börsenkurs ab dem " + date(S.start) + "."), cd.el);
      body.replaceChildren(h("div", {}, h("div", { class: "head" }, h("h2", {}, "Aufteilung"), h("a", { class: "link", href: "#/markt" }, "Werte hinzufügen")),
        allocation(m.orders.map(o => [o.i, o.stake]), m.cash), h("ul", { class: "list", style: "margin-top:18px" }, m.orders.map(orderRow), cashRow(m))), plansBlock(m) || "");
    } else {
      top.replaceChildren(h("div", { class: "big" }, eur(m.total)), h("p", { class: "sub" }, h("span", { class: tone(r) }, `${sEur(m.total - S.cfg.cash)} (${pct(r)})`), h("span", { class: "mute" }, S.phase === "ende" ? "  Endstand" : `  seit Spielstart, heute ${pct(mine.day || 0)}`)));
      c.set({ series: [{ id: 1, name: m.name, pts: pts(), color: r >= 0 ? "var(--up)" : "var(--down)", w: 2.5 }] });
      const open = m.orders.filter(o => o.kind === "open");
      body.replaceChildren(
        open.length > 0 && h("div", {}, h("div", { class: "head" }, h("h2", {}, "Wartet auf Börsenkurs"), h("span", { class: "mute small num" }, eur(m.reserved, 0))), h("ul", { class: "list" }, open.map(orderRow))) || "",
        h("div", {}, h("div", { class: "head" }, h("h2", {}, "Positionen"), S.phase === "spiel" && h("a", { class: "link", href: "#/markt" }, "Werte hinzufügen")),
          h("ul", { class: "list" }, m.positions.map(p => posRow(p, true)), m.orders.filter(o => o.kind === "close").map(orderRow), cashRow(m)),
          m.positions.length > 0 && allocation(m.positions.map(p => [p.i, p.value]), m.cash + m.reserved)), S.phase === "spiel" && plansBlock(m) || "");
    }
    const near = S.players.map((p, i) => ({ ...p, n: i + 1 })).filter(p => p.n <= 3 || Math.abs(p.n - rank) <= 1);
    side.replaceChildren(S.phase === "aufbau" ? raceBlock(false).el : h("div", {}, h("div", { class: "head" }, h("h2", {}, `Platz ${rank} von ${S.players.length}`), h("a", { class: "link", href: "#/rangliste" }, "Ganze Liste")),
      h("table", {}, h("tbody", {}, near.map(p => h("tr", { class: "pick" + (p.id === m.id ? " self" : ""), onclick: () => { if (p.id !== m.id) location.hash = "#/spieler/" + p.id; } }, h("td", {}, p.n), h("td", {}, h("a", { href: p.id === m.id ? "#/" : "#/spieler/" + p.id }, p.name)), h("td", { class: tone(p.total / S.cfg.cash - 1) }, pct(p.total / S.cfg.cash - 1))))))),
      aw_, act_ || ""); if (S.phase !== "aufbau") loadBadges(() => { const L = badgeList(m.id); aw_.hidden = !L.length; aw_.replaceChildren(h("div", { class: "head" }, h("h2", {}, "Deine Auszeichnungen")), h("ul", { class: "list" }, L)); });
    if (S.phase !== "aufbau") rpc("bs_activity", { p_token: store.token }).then(a => {
      act_ = h("div", {}, h("div", { class: "head" }, h("h2", {}, "Letzte Vorgänge"), a.length > 6 && h("button", { class: "link", onclick: () => openDialog("Alle Vorgänge", h("ul", { class: "list" }, a.map(tradeRow))) }, "Alle")), activity);
      activity.replaceChildren(...(a.length ? a.slice(0, 6).map(tradeRow) : [h("li", { class: "mute" }, "Noch keine Käufe oder Verkäufe.")])); if (!act_.isConnected) side.append(act_);
    }).catch(() => {});
  };
  const el = h("div", { class: "cols" }, h("div", { class: "stack" }, h("div", {}, top, c && h("div", { style: "margin-top:24px" }, c.el, h("div", { style: "margin:10px 0 0 -14px" }, chips([[7, "1 Woche"], [30, "1 Monat"], [0, "Gesamt"]], 0, v => { days = v; update(); })))), body), side);
  update(); return { el, update };
}
const KIND = { eroeffnet: "Eröffnet", geschlossen: "Verkauft", "stop-loss": "Verlustgrenze erreicht", "take-profit": "Gewinnziel erreicht", totalverlust: "Totalverlust", verfall: "Optionsschein ausgelaufen", spielende: "Spielende", dividende: "Dividende", zins: "Zinszahlung", split: "Aktiensplit", korrektur: "Korrektur durch Spielleiter", sparplan: "Sparplan", sparplan_aus: "Sparplan ausgelassen, zu wenig Guthaben" };
const EVERY = { woche: "Jeden Montag", zweimal: "Am 1. und 15.", monat: "Am 1. des Monats" };
function tradeRow(t) {
  const i = I[t.i] || { name: t.i || "Guthaben" };
  return h("li", {}, h("div", { class: "row", style: "grid-template-columns:minmax(0,1fr) auto" }, h("div", {}, h("div", { class: "t" }, (t.who ? t.who + ": " : "") + i.name), h("div", { class: "s" }, `${t.kind === "geschlossen" && t.side < 0 ? "Short geschlossen" : KIND[t.kind] || t.kind}, ${date(t.t, "dt")}`)),
    h("div", { class: "r" }, h("div", { class: "t" }, t.kind === "split" ? "× " + nf(0, { maximumFractionDigits: 3 }).format(t.amount) : t.kind === "dividende" || t.kind === "zins" || t.kind === "korrektur" ? sEur(t.amount) : eur(t.amount)), t.pnl != null && h("div", { class: "small " + tone(t.pnl) }, sEur(t.pnl)), t.kind === "eroeffnet" && h("div", { class: "s" }, sideText(t.side, t.lev, i)))));
}

// Optionsscheine: für die Übersicht je Basiswert einer, abwechselnd Call und Put
const optPick = X => [...new Set(X.map(i => i.opt.u))].slice(0, 8).map((u, n) => X.find(i => i.opt.u === u && i.opt.cp === (n % 2 ? -1 : 1)) || X.find(i => i.opt.u === u));
const ncdf = x => { const k = 1 / (1 + .2316419 * Math.abs(x)), w = Math.exp(-x * x / 2) / Math.sqrt(2 * Math.PI) * k * (.31938153 + k * (-.356563782 + k * (1.781477937 + k * (-1.821255978 + k * 1.330274429)))); return x >= 0 ? 1 - w : w; };
function optInfo(i) {
  const o = i.opt, b = I[o.u]; if (!b) return null;
  const y = (o.x - i.t) / 31536000, d1 = y > 0 ? (Math.log(b.e / o.k) + (S.cfg.cashRate - b.y + o.vol * o.vol / 2) * y) / (o.vol * Math.sqrt(y)) : 0;
  const delta = y > 0 ? Math.exp(-b.y * y) * ncdf(o.cp * d1) : 0, up = o.cp > 0;
  return h("div", { style: "margin-top:26px" }, h("dl", { class: "kv" }, [["Basiswert", h("a", { href: "#/w/" + o.u }, `${b.name}, ${money(b.e, "EUR")}`)], ["Basispreis", money(o.k, "EUR")], ["Läuft aus am", date(o.x)],
    ["Gewinnschwelle am Laufzeitende", money(o.k + o.cp * i.e, "EUR")], ["Hebel derzeit etwa", nf(1).format(delta * b.e / i.e) + "-fach"], ["Angenommene Schwankung", nf(0).format(o.vol * 100) + " % im Jahr"]].map(([a, v]) => h("div", {}, h("dt", {}, a), h("dd", {}, v)))),
    h("p", { class: "mute small", style: "margin-top:12px;max-width:60ch" }, `Am Ende bekommst du, was ${b.name} ${up ? "über" : "unter"} ${money(o.k, "EUR")} liegt. Liegt der Kurs ${up ? "darunter" : "darüber"}, verfällt der Schein wertlos.`));
}
let mk = { q: "", cat: "alle", sort: "std", land: "" };
function vMarket() {
  const out = h("div"), n = {}; for (const i of M) if (i.a && i.cat === "aktie") n[i.sub] = (n[i.sub] || 0) + 1;
  const lands = h("div", { class: "lands" }, chips([["", "Alle Länder"], ...Object.keys(n).sort((a, b) => n[b] - n[a]).map(l => [l, `${l} ${n[l]}`])], mk.land, v => { mk.land = v; list(); }));
  const list = () => {
    const q = mk.q.trim().toLowerCase(); lands.hidden = mk.cat !== "aktie"; let L = M.filter(i => i.a && (mk.cat === "alle" || i.cat === mk.cat) && (mk.cat !== "aktie" || !mk.land || i.sub === mk.land) && (!q || (i.name + " " + i.id + " " + i.sub + " " + CATS[i.cat]).toLowerCase().includes(q)));
    const ch = i => i.p / i.v - 1; if (mk.cat === "alle" && (mk.sort === "up" || mk.sort === "down")) L = L.filter(i => !i.opt);
    if (mk.sort === "up") L.sort((a, b) => ch(b) - ch(a)); if (mk.sort === "down") L.sort((a, b) => ch(a) - ch(b)); if (mk.sort === "az") L.sort((a, b) => a.name.localeCompare(b.name, "de"));
    if (!L.length) { out.replaceChildren(h("div", { class: "void", style: "min-height:180px;margin-top:28px" }, M.length ? `Nichts gefunden zu „${mk.q}“. Such nach Name, Kürzel oder Land.` : "Die ersten Kurse werden gerade geladen.")); return; }
    if (mk.sort === "std" && mk.cat === "alle" && !q) out.replaceChildren(...Object.entries(CATS).map(([c, l]) => { const X = L.filter(i => i.cat === c); return X.length ? h("section", { class: "group" }, h("div", { class: "head" }, h("h2", {}, l), X.length > 8 && h("button", { class: "link", onclick: () => { mk.cat = c; cc.set(c); list(); scrollTo(0, 0); } }, `Alle ${X.length}`)), h("ul", { class: "list market" }, (c === "option" ? optPick(X) : X.slice(0, 8)).map(marketRow))) : ""; }));
    else if (mk.sort === "std" && mk.cat === "option") out.replaceChildren(...[...new Set(L.map(i => i.opt.u))].map(u => h("section", { class: "group" }, h("div", { class: "head" }, h("h2", {}, (I[u] || { name: u }).name), I[u] && h("a", { class: "link", href: "#/w/" + u }, "Kurs " + money(I[u].p, I[u].c))), h("ul", { class: "list market" }, L.filter(i => i.opt.u === u).map(marketRow)))));
    else out.replaceChildren(h("ul", { class: "list market", style: "margin-top:20px" }, L.map(marketRow)));
  };
  const s = h("input", { type: "search", value: mk.q, placeholder: "Name, Kürzel oder Land", "aria-label": "Werte suchen", oninput: e => { mk.q = e.target.value; list(); } });
  const cc = chips([["alle", "Alle"], ...Object.entries(CATS)], mk.cat, v => { mk.cat = v; list(); });
  const so = h("select", { "aria-label": "Sortierung", onchange: e => { mk.sort = e.target.value; list(); } }, [["std", "Nach Bedeutung"], ["up", "Gewinner heute"], ["down", "Verlierer heute"], ["az", "Von A bis Z"]].map(([v, l]) => h("option", { value: v, selected: v === mk.sort }, l)));
  list(); return { el: h("div", {}, h("h1", {}, "Märkte"), h("div", { class: "inp", style: "margin-top:20px;max-width:520px" }, s), h("div", { class: "tools" }, h("div", { style: "flex:1;min-width:0;margin-left:-14px" }, cc), so), lands, out), update: list };
}

const SECTORS = { "Information Technology": "Informationstechnik", "Technology": "Informationstechnik", "Communication Services": "Kommunikation", "Consumer Discretionary": "Konsumgüter und Handel", "Consumer Cyclical": "Konsumgüter und Handel", "Consumer Staples": "Basiskonsum", "Consumer Defensive": "Basiskonsum", "Health Care": "Gesundheit", "Healthcare": "Gesundheit", "Financials": "Finanzen", "Financial Services": "Finanzen", "Industrials": "Industrie", "Materials": "Grundstoffe", "Basic Materials": "Grundstoffe", "Energy": "Energie", "Utilities": "Versorger", "Real Estate": "Immobilien" };
const big = (mio, c = "EUR") => { const a = Math.abs(mio), [d, u] = a >= 999950 ? [1e6, "Bio."] : a >= 999.5 ? [1e3, "Mrd."] : [1, "Mio."], x = a / d; return minus(nf(0, { maximumFractionDigits: x < 99.95 && d > 1 ? 1 : 0 }).format(mio / d)) + ` ${u} ${SYM[c] || c}`; };
const RANGES = [["1d", "1 Tag"], ["5d", "1 Woche"], ["1mo", "1 Monat"], ["1y", "1 Jahr"]];
function vInstrument(id) {
  if (!I[id]) return { el: h("div", { class: "void", style: "min-height:240px" }, "Für diesen Wert gibt es gerade keinen Kurs."), update() { if (I[id]) render(); } };
  const f = { side: 1, lev: 1, stake: "", sl: "", tp: "", note: "" }; let range = "1y", pts = [], seq = 0;
  const top = h("div"), mine = h("div"), info = h("div"), O_ = I[id].opt, empty = h("div", { class: "void", style: "min-height:300px" }, "Lade Kursverlauf");
  const c = chart({ title: "Kursverlauf", height: 320, series: [], byIndex: true, value: v => money(v, I[id].c) }); const cbox = h("div", {}, empty);
  const facts = h("div", { class: "facts", hidden: true }); let F = null;
  const drawFacts = () => {
    if (!F) return; const i = I[id], mc = F.k && F.k * i.e, kgv = F.pe && mc && F.ni ? mc / F.ni : 0, per = F.period && (F.period.slice(5, 7) === "12" ? F.period.slice(0, 4) : "bis " + date(Date.parse(F.period) / 1000, "my"));
    const R = [mc && ["Börsenwert", big(mc)], kgv && ["KGV", kgv < 0 ? "keins, Verlust" : kgv > 1000 ? "über 1.000" : nf(1).format(kgv)], F.rev && [`Umsatz ${per}`, big(F.rev, F.cur)], F.ni && [`${F.ni < 0 ? "Verlust" : "Gewinn"} ${per}`, big(Math.abs(F.ni), F.cur)], F.sector && ["Branche", SECTORS[F.sector] || F.sector]].filter(Boolean);
    facts.hidden = !R.length; if (R.length) facts.replaceChildren(h("div", { class: "head" }, h("h2", {}, "Kennzahlen")), h("dl", { class: "kv" }, R.map(([k, v]) => h("div", {}, h("dt", {}, k), h("dd", { class: "num" }, v)))), h("p", { class: "mute small", style: "margin-top:10px" }, h("a", { href: "https://eulerpool.com", target: "_blank", rel: "noopener", class: "mute" }, "Data by Eulerpool")));
  };
  if (I[id].cat === "aktie") rpc("bs_info", { p_id: id }).then(x => { F = x; drawFacts(); }).catch(() => {});
  const drawChart = () => {
    const i = I[id]; if (pts.length < 2) return;
    const P = [...pts]; if (i.t > P[P.length - 1][0]) P.push([i.t, i.p]); const up = i.p >= (range === "1d" ? i.v : P[0][1]);
    const liq = i.p * (1 - f.side / f.lev);
    c.set({ series: [{ id: 1, name: i.name, pts: P, color: up ? "var(--up)" : "var(--down)", w: 2.25 }], tipFmt: range === "1d" || range === "5d" ? "dt" : "dy", fmt: range === "1d" ? "time" : range === "1y" ? "my" : "d",
      ref: f.lev >= 2 && S.phase !== "ende" ? [{ v: liq, color: "var(--down)", label: `Totalverlust bei ${money(liq, i.c)}` }] : [] });
  };
  const loadChart = async () => { const n = ++seq; let d = []; try { d = await rpc("bs_chart", { p_instrument: id, p_range: range }); } catch {} if (n !== seq) return; pts = d;
    if (d.length < 2) { empty.textContent = "Der Kursverlauf ist gerade nicht abrufbar. Handeln kannst du trotzdem."; cbox.replaceChildren(empty); } else { if (!c.el.isConnected) cbox.replaceChildren(c.el); drawChart(); } };

  /* Orderformular */
  const err = h("p", { class: "errline", role: "alert" }), sum = h("dl", { class: "kv" }), go = h("button", { class: "btn" }), wait = h("p", { class: "mute small" });
  const seg = h("div", { class: "seg", role: "group", "aria-label": "Richtung" }, [[1, "Long"], [-1, "Short"]].map(([v, l]) => { const b = h("button", { type: "button", onclick: () => { f.side = v; calc(); } }, l); b.v = v; return b; }));
  const hint = h("p", { class: "mute small", style: "margin-top:8px" });
  const stake = h("input", { inputMode: "decimal", placeholder: "0", autocomplete: "off", oninput: e => { f.stake = e.target.value; calc(); }, onblur: e => { const n = num(e.target.value); if (n > 0) e.target.value = f.stake = nf(0, { maximumFractionDigits: 2 }).format(n); } });
  const levs = LEVS.filter(l => l <= I[id].lev), levOut = h("b", { style: "color:var(--ink);font-size:17px" });
  const slider = h("input", { type: "range", min: 0, max: levs.length - 1, step: 1, value: 0, "aria-label": "Hebel", oninput: e => { f.lev = levs[e.target.value]; calc(); } });
  const free = () => me() ? Math.max(0, me().cash - (S.phase === "aufbau" ? 0 : S.cfg.fee)) : S.cfg.cash;
  const setPart = p => { const v = Math.floor(Math.min(free(), S.cfg.cash * p) * 100 + 1e-6) / 100; stake.value = f.stake = nf(0, { maximumFractionDigits: 2 }).format(v); calc(); };
  const parts = h("div", { class: "chips fill", style: "margin-top:10px" }, [[.05, "5 %"], [.1, "10 %"], [.25, "25 %"], [9, "Alles"]].map(([p, l]) => h("button", { type: "button", onclick: () => setPart(p) }, l)));
  const lim = (k, l) => h("label", { class: "f" }, l, h("div", { class: "inp" }, h("input", { inputMode: "decimal", autocomplete: "off", placeholder: "keine", oninput: e => { f[k] = e.target.value; } }), h("span", {}, "%")));
  const cashLine = h("span", { class: "num" });
  const calc = () => {
    const i = I[id], s = num(f.stake) || 0, vol = s * f.lev, build = S.phase === "aufbau";
    for (const b of seg.children) b.setAttribute("aria-pressed", b.v === f.side);
    hint.textContent = f.side > 0 ? "Du gewinnst, wenn der Kurs steigt." : "Du gewinnst, wenn der Kurs fällt.";
    levOut.textContent = f.lev === 1 ? "ohne" : f.lev + "-fach"; slider.style.setProperty("--p", (levs.length > 1 ? slider.value / (levs.length - 1) * 100 : 0) + "%"); slider.setAttribute("aria-valuetext", levOut.textContent);
    cashLine.textContent = me() ? eur(me().cash) + " frei" : "";
    const cost = f.side > 0 ? vol * (f.lev - 1) / f.lev * S.cfg.finRate : vol * S.cfg.shortFee, liq = i.p * (1 - f.side / f.lev);
    sum.replaceChildren(...[!O_ && ["Bewegtes Volumen", eur(vol)], ["Entspricht", nf(0, { maximumFractionDigits: 4 }).format(vol / i.e) + (i.cat === "waehrung" ? " " + i.id : " Stück")],
      (f.lev > 1 || f.side < 0) && ["Totalverlust bei", `${money(liq, i.c)} (${pct(liq / i.p - 1, 1)})`], cost > 0 && [f.side > 0 ? "Zins für Geliehenes" : "Leihgebühr", eur(cost / 365) + " am Tag"], i.y > 0 && [f.side > 0 ? "Ausschüttung an dich" : "Ausschüttung zahlst du", eur(vol * i.y / 12 * i.m) + (i.m === 1 ? " im Monat" : " im Quartal")], ["Ordergebühr", build ? "keine" : eur(S.cfg.fee)]].filter(Boolean).map(([a, b]) => h("div", {}, h("dt", {}, a), h("dd", {}, b))));
    go.textContent = !me() ? "Erst Namen eintragen" : build ? `Für ${eur(s, s % 1 ? 2 : 0)} einplanen` : `Für ${eur(s, s % 1 ? 2 : 0)} ${f.side > 0 ? "kaufen" : "shorten"}`;
    go.disabled = me() && !(s > 0) || S.phase === "ende";
    wait.textContent = build || i.o || S.phase === "ende" ? "" : i.d ? "Dein Preis ist der erste Börsenkurs ab jetzt. Weil Kurse hier 15 Minuten verspätet ankommen, siehst du ihn erst dann." : "Die Börse ist gerade geschlossen. Deine Order wird zum ersten Kurs nach der Öffnung ausgeführt."; wait.hidden = !wait.textContent;
    drawChart();
  };
  const lims = { sl: lim("sl", "Verkaufen bei Verlust von"), tp: lim("tp", "Verkaufen bei Gewinn von") };
  const more = h("details", { class: "more" }, h("summary", {}, "Verlust und Gewinn begrenzen"), h("div", { class: "two" }, lims.sl, lims.tp), h("p", { class: "mute small", style: "margin-top:8px" }, "Gerechnet auf deinen Einsatz, geprüft jede Minute."));
  const why = noteInput("", v => { f.note = v; });
  const form = h("form", { class: "form", onsubmit: async e => {
    e.preventDefault(); err.textContent = ""; if (!me()) { location.hash = "#/"; return; }
    const g = k => f[k].trim() === "" ? null : num(f[k]) / 100, sl = g("sl"), tp = g("tp"); if (Number.isNaN(sl) || Number.isNaN(tp)) { err.textContent = "Grenzen bitte als Zahl eingeben, zum Beispiel 25."; return; }
    const s = num(f.stake), r = await act("bs_open", { p_token: store.token, p_instrument: id, p_side: f.side, p_leverage: f.lev, p_stake: s, p_sl: sl, p_tp: tp, ...(f.note.trim() && { p_note: f.note }) }, go);
    if (r.error) { err.textContent = r.error; return; }
    toast({ planned: `${I[id].name} ist eingeplant`, waiting: I[id].d ? "Order angenommen, Ausführung in rund 15 Minuten" : "Order wartet auf die Börsenöffnung", done: `${I[id].name} für ${eur(s)} ${f.side > 0 ? "gekauft" : "geshortet"}` }[r.status]);
    stake.value = f.stake = why.input.value = f.note = ""; update(); } },
    !O_ && h("div", {}, seg, hint), h("div", {}, h("div", { class: "between small mute", style: "font-weight:550" }, h("label", { htmlFor: "stake" }, "Einsatz"), cashLine), h("div", { class: "inp xl" }, stake, h("span", {}, "€")), parts),
    !O_ && h("div", {}, h("div", { class: "between small mute", style: "font-weight:550" }, h("span", {}, "Hebel"), levOut), slider), more, h("div", {}, h("span", { class: "small mute", style: "font-weight:550" }, "Begründung, für alle sichtbar"), why), sum, wait, err, go);
  stake.id = "stake"; const pf = planForm(id, null, () => update()); pf.el.hidden = true;
  const update = () => {
    drawFacts(); const i = I[id], ch = i.p / i.v - 1, W = M.filter(x => x.a && x.opt && x.opt.u === id);
    info.replaceChildren(...(O_ ? [optInfo(i) || ""] : W.length ? [h("div", { class: "head" }, h("h2", {}, "Optionsscheine")), h("ul", { class: "list market" }, W.map(marketRow))] : [])); info.hidden = !O_ && !W.length;
    top.replaceChildren(...[h("a", { class: "link", href: "#/markt" }, "Zurück zu den Märkten"), h("h1", { style: "margin-top:14px" }, i.name), h("p", { class: "mute", style: "margin-top:4px" }, O_ ? "Optionsschein, " + i.sub : `${i.sub}, ${i.id}`),
      h("p", { class: "big", style: "margin-top:20px" }, money(i.p, i.c)), h("p", { class: "sub" }, h("span", { class: tone(ch) }, pct(ch) + " heute"), i.c !== "EUR" && h("span", { class: "mute" }, "  " + money(i.e, "EUR"))),
      i.y > 0 && h("p", { class: "small", style: "margin-top:10px;font-weight:550" }, `Schüttet ${plainPct(i.y)} im Jahr aus, ${i.m === 1 ? "monatlich" : "vierteljährlich"}`),
      h("p", { class: "small mute", style: "margin-top:6px" }, h("span", { class: "live" + (i.d && !i.h ? " on" : "") }, `${i.h ? "Kurs angehalten, vermutlich Aktiensplit" : i.o ? "Echtzeitkurs" : i.d ? "15 Minuten verzögert" : "Börse geschlossen"}, Stand ${date(i.t, now() - i.t > 72000 ? "dt" : "time")}`))].filter(Boolean));
    const m = me(), P = m ? m.positions.filter(p => p.i === id) : [], O = m ? m.orders.filter(o => o.i === id) : [], L = m && S.phase !== "ende" ? m.plans.filter(x => x.i === id) : [];
    mine.replaceChildren(...(P.length + O.length ? [h("div", { class: "head" }, h("h2", {}, S.phase === "aufbau" ? "Von dir eingeplant" : "Deine Positionen")), h("ul", { class: "list" }, P.map(p => posRow(p, true)), O.map(orderRow))] : []), ...(L.length ? [h("h2", { style: `margin:${P.length + O.length ? 36 : 0}px 0 10px` }, "Deine Sparpläne"), h("ul", { class: "list" }, L.map(x => planRow(x)))] : [])); mine.hidden = !(P.length + O.length + L.length); calc(); pf.calc();
  };
  const el = h("div", {}, h("div", { class: "cols" }, h("div", { class: "stack" }, h("div", {}, top, h("div", { style: "margin-top:22px" }, cbox), h("div", { style: "margin:10px 0 0 -14px" }, chips(RANGES, range, v => { range = v; loadChart(); })), O_ && h("p", { class: "mute small", style: "margin-top:10px" }, "Berechneter Verlauf mit der heutigen Schwankung."), O_ && info), mine), h("div", { class: "side" }, S.phase !== "ende" && h("div", {}, !O_ && h("div", { style: "margin:0 0 18px -14px" }, chips([["order", "Einzelkauf"], ["plan", "Sparplan"]], "order", v => { form.hidden = v !== "order"; pf.el.hidden = v !== "plan"; })), form, pf.el)), facts), !O_ && h("div", { style: "margin-top:48px" }, info));
  update(); loadChart(); return { el, update };
}

function vPlayer(id) {
  const box = h("div", { class: "stack" }), head = h("div"); let c = null;
  const p0 = S.players.find(p => p.id === id); if (!p0) return { el: h("div", { class: "void", style: "min-height:240px" }, "Diesen Spieler gibt es nicht."), update() {} };
  if (S.phase !== "aufbau") c = chart({ title: "Verlauf von " + p0.name, height: 260, value: v => eur(v), ref: [{ v: S.cfg.cash }], series: [] });
  const update = async () => {
    let d; try { d = await rpc("bs_player", { p_player: id }); } catch { return; }
    if (d.error) { box.replaceChildren(h("div", { class: "void", style: "min-height:200px" }, d.error)); return; }
    const r = d.total / S.cfg.cash - 1;
    head.replaceChildren(h("a", { class: "link", href: "#/rangliste" }, "Zurück zur Rangliste"), h("h1", { style: "margin-top:14px" }, d.name), h("p", { class: "big", style: "margin-top:16px" }, eur(d.total)), h("p", { class: "sub " + tone(r) }, `${sEur(d.total - S.cfg.cash)} (${pct(r)})`));
    c.set({ series: [{ id: 1, name: d.name, pts: curve(id, d.total, 0), color: r >= 0 ? "var(--up)" : "var(--down)", w: 2.5 }] });
    box.replaceChildren(h("div", {}, h("div", { class: "head" }, h("h2", {}, "Positionen")), h("ul", { class: "list" }, d.positions.map(p => posRow(p, false)), cashRow(d)), allocation(d.positions.map(p => [p.i, p.value]), d.cash + d.reserved),
      d.reserved > .5 && h("p", { class: "mute small", style: "margin-top:12px" }, eur(d.reserved) + " stecken in Orders, die noch auf einen Kurs warten.")));
  };
  const fb = S.phase !== "aufbau" && feedBlock(id, false), aw = h("div", { hidden: true }), drawAw = () => { const L = badgeList(id); aw.hidden = !L.length; aw.replaceChildren(h("div", { class: "head" }, h("h2", {}, "Auszeichnungen")), h("ul", { class: "list" }, L)); }; update(); loadBadges(drawAw);
  return { el: h("div", { class: "stack", style: "max-width:720px" }, head, c && c.el, aw, box, fb && h("div", {}, h("div", { class: "head" }, h("h2", {}, "Letzte Käufe und Verkäufe")), fb.el)), update() { update(); loadBadges(drawAw); if (fb) fb.update(); } };
}
function vRace() { const r = raceBlock(true), aw = h("div", { hidden: true }); const upd = () => { r.update(); loadBadges(() => { if (!B.length) return; r.update(); aw.hidden = false; aw.replaceChildren(h("div", { class: "head" }, h("h2", {}, "Auszeichnungen")), awardBoard()); }); }; upd(); return { el: h("div", {}, h("div", { class: "head", style: "margin-bottom:26px" }, h("h1", {}, S.phase === "ende" ? "Endstand" : "Rangliste"), S.phase === "spiel" && h("span", { class: "live on small mute" }, "Live")), r.el, S.phase !== "aufbau" && h("p", { class: "mute small", style: "margin-top:18px;max-width:70ch" }, `Die gepunktete Linie zeigt, was aus ${F0.format(S.cfg.cash)} € geworden wäre, wenn man sie zum Start in den ${S.bench.name} gesteckt und nichts mehr angefasst hätte.`), S.phase !== "aufbau" && h("div", { style: "margin-top:48px;max-width:720px" }, aw)), update: upd }; }
function vRules() {
  const c = S.cfg, P = (...x) => h("p", {}, ...x), H2 = t => h("h2", {}, t), L = (...x) => h("ul", {}, x.map(t => h("li", {}, t)));
  return { update() {}, el: h("div", { class: "rules" }, h("h1", {}, "Regeln"),
    H2("Ablauf"), P(`Alle starten mit ${F0.format(c.cash)} € Spielgeld. Das Spiel läuft vom ${date(S.start)} bis zum ${date(S.end - 1)}. Bis zum Start stellst du dein Portfolio zusammen, ab dann kannst du jederzeit handeln. Am Ende gewinnt das höchste Gesamtvermögen.`),
      P("Die geplanten Käufe werden zum ersten Börsenkurs nach Spielstart ausgeführt: Krypto direkt an Neujahr, Aktien und Fonds am ersten Handelstag. Dafür fällt keine Gebühr an. Fremde Portfolios sind erst ab dem Start sichtbar."),
    H2("Aktivität und Begründungen"), P("Jeder ausgeführte Kauf und Verkauf erscheint für alle unter „Aktivität“. Wartende Orders bleiben bis zur Ausführung geheim, Sparpläne tauchen nicht auf."),
      P("Beim Kaufen kannst du einen Satz dazuschreiben, warum du es tust. Solange die Order wartet, lässt er sich ändern. Danach steht er fest und taucht beim Verkauf wieder auf."),
    H2("Auszeichnungen"), P("Unter der Rangliste siehst du, wer gerade welche Auszeichnung hat. Sie werden laufend neu vergeben und ändern nichts an der Wertung."),
    H2("Claude spielt mit"), P("Unter den Spielern ist auch eine KI: Claude von Anthropic. Sie startet mit demselben Geld, zahlt dieselben Gebühren und sieht nur, was alle sehen. An Börsentagen schaut sie einmal am Nachmittag auf Nachrichten und Kurse und entscheidet selbst, ob sie handelt."),
    H2("Long, short und Hebel"), P("Long gewinnt bei steigenden, short bei fallenden Kursen. Ein Hebel vervielfacht die Bewegung: Mit Hebel 5 werden aus 2 % Kursgewinn 10 % auf deinen Einsatz, umgekehrt genauso."),
      P("Jede Position haftet nur mit ihrem eigenen Einsatz. Ist er aufgebraucht, wird sie geschlossen und das Geld ist weg. Bei Hebel 5 passiert das nach etwa 20 % Kursbewegung gegen dich. Mehr als den Einsatz verlierst du nie."),
    H2("Optionsscheine"), P("Ein Call gewinnt, wenn der Basiswert steigt, ein Put, wenn er fällt. Beide laufen an einem festen Tag aus. Dann zählt nur noch, wie weit der Kurs über (Call) oder unter (Put) dem Basispreis liegt. Den Rest verlierst du, im schlimmsten Fall den ganzen Einsatz."),
      P("Die Scheine gibt es nur in diesem Spiel. Ihr Preis wird jede Minute nach Black-Scholes aus dem Kurs des Basiswerts berechnet. Die angenommene Schwankung passt sich täglich an. Beim Kaufen und beim Verkaufen geht jeweils 1 % ab. In den letzten 14 Tagen kannst du nur noch verkaufen."),
    H2("Sparpläne"), P("Mit einem Sparplan kaufst du automatisch für einen festen Betrag: jeden Montag, am 1. und 15. oder am 1. des Monats, jeweils ab 10 Uhr zum nächsten Kurs. Das Geld kommt aus deinem freien Guthaben, Gebühr und Handelsspanne entfallen. Reicht das Guthaben nicht, fällt dieser Kauf aus und der Plan läuft weiter."),
    H2("Kosten und Zinsen"), L(`Jede Order kostet ${eur(c.fee)}. Dazu kommt eine Handelsspanne von ${plainPct(c.spread)} beim Kaufen und beim Verkaufen, bei Optionsscheinen 1 %.`, `Freies Guthaben bringt ${plainPct(c.cashRate)} Zinsen im Jahr.`, `Bei Long mit Hebel zahlst du ${plainPct(c.finRate)} im Jahr auf das geliehene Geld, also auf alles über deinem Einsatz.`, `Bei Short zahlst du ${plainPct(c.shortFee)} Leihgebühr im Jahr auf das ganze Volumen.`),
    H2("Kurse"), P("Krypto und Währungen kommen in Echtzeit, Orders werden sofort ausgeführt. Alle anderen Kurse sind Handelskurse deutscher Börsen in Euro und treffen mit 15 Minuten Verzögerung ein."),
      P("Damit niemand mit Wissen aus den letzten 15 Minuten handelt, gilt für jede Order der erste Börsenkurs nach dem Moment, in dem du sie abschickst. Du erfährst ihn etwa 15 Minuten später. Nachts und am Wochenende wartet die Order auf die nächste Öffnung."),
      P("US-Aktien werden zu ihrem Euro-Kurs gehandelt. Du trägst also auch das Wechselkursrisiko."),
    H2("Dividenden, Staatsanleihen und Rohstoffe"), P("Staatsanleihen schütten monatlich Zinsen aus, viele Aktien vierteljährlich eine Dividende. Wie viel, steht beim jeweiligen Wert. Die Sätze sind für das Spiel festgelegt und entsprechen nicht genau den echten Zahlungen."),
      P("Der Ertrag läuft täglich auf und wird zum Ersten des Monats oder Quartals deinem Guthaben gutgeschrieben. Verkaufst du vorher, bekommst du den Anteil bis dahin. Mit Hebel gilt er für das ganze Volumen, bei Short zahlst du ihn."),
      P("Inflationsanleihen, Index-Fonds und einige Anleihefonds schütten nicht aus, weil sie Erträge wieder anlegen. Das steckt schon im Kurs. Aktiensplits werden verrechnet, Steuern gibt es nicht."),
      P("Staatsanleihen, Indizes und Rohstoffe handelst du über börsengehandelte Fonds. Fonds auf Öl, Gas und Agrarrohstoffe halten Terminkontrakte, die laufend erneuert werden. Ihr Kurs kann deshalb spürbar vom Rohstoffpreis abweichen."),
    P(h("span", { class: "mute" }, "Kursdaten ohne Gewähr.")),
    h("p", { style: "margin-top:38px;font-weight:550" }, "Ganz liebe Grüße, frohe Weihnachten und viel Spaß!", h("br"), "Dennis")) };
}

/* ---------- Verwaltung ---------- */
const adm = {
  get token() { try { return sessionStorage.getItem("bs_admin"); } catch { return this._t; } },
  set token(v) { this._t = v; try { v ? sessionStorage.setItem("bs_admin", v) : sessionStorage.removeItem("bs_admin"); } catch {} }
};
function vAdmin() {
  const err = h("p", { class: "errline", role: "alert" });
  if (!adm.token) {
    const pw = h("input", { type: "password", autocomplete: "current-password", id: "apw" }), go = h("button", { class: "btn" }, "Anmelden");
    return { update() {}, el: h("div", { style: "max-width:380px" }, h("h1", { style: "margin-bottom:26px" }, "Verwaltung"), h("form", { class: "form", onsubmit: async e => {
      e.preventDefault(); go.disabled = true; err.textContent = "";
      try { const x = await rpc("bs_admin_login", { p_password: pw.value }); if (x.error) err.textContent = x.error; else { adm.token = x.token; render(); } } catch { err.textContent = "Keine Verbindung zum Server, oder setup.sql ist noch nicht auf dem neuesten Stand."; }
      go.disabled = false; } }, h("label", { class: "f", htmlFor: "apw" }, "Admin-Passwort", h("div", { class: "inp" }, pw)), err, go)) };
  }
  let A = null, tab = "spieler", q = "";
  const status = h("div"), body = h("div", { style: "margin-top:26px" });
  const send = async (action, p, btn) => { const x = await act("bs_admin_action", { p_token: adm.token, p_action: action, p }, btn); if (x.error) return x.error; toast(x.msg); if (action === "password") { adm.token = null; render(); return null; } await get(true); return null; };
  const field = (l, v, unit, o = {}) => { const i = h("input", { value: v, autocomplete: "off", inputMode: unit ? "decimal" : "text", ...o }); return { i, el: h("label", { class: "f" }, l, h("div", { class: "inp" }, i, unit && h("span", {}, unit))) }; };
  const nv = v => nf(0, { maximumFractionDigits: 4 }).format(v);

  function playerDialog(id) {
    const p = A.players.find(x => x.id === id); if (!p) return; const er = h("p", { class: "errline", role: "alert" });
    const done = x => { if (x) er.textContent = x; else { dlg.close(); } };
    const nm = field("Name", p.name), am = field("Guthaben ändern, minus zum Abziehen", "", "€", { placeholder: "0" }), del = field(`Zum Löschen den Namen „${p.name}“ eintippen`, "");
    openDialog(p.name, h("p", { class: "mute", style: "margin-top:-14px" }, `Dabei seit ${date(p.created)}, ${p.pin ? "mit PIN" : "ohne PIN"}${p.locked ? ", gerade gesperrt" : ""}, ${p.logins} ${p.logins === 1 ? "Anmeldung" : "Anmeldungen"}`),
      h("p", { class: "big", style: "font-size:38px;margin:14px 0 18px" }, eur(p.total)),
      h("ul", { class: "list" }, p.positions.map(x => posRow(x, false)), p.orders.map(o => { const i = I[o.i] || { id: o.i, name: o.i }; return h("li", {}, h("div", { class: "row" }, badge(i), h("div", {}, h("div", { class: "t" }, i.name), h("div", { class: "s" }, (o.kind === "open" ? sideText(o.side, o.lev, i) : "Verkauf " + plainPct(o.fraction)) + (S.phase === "aufbau" ? ", geplant" : ", wartet"))), h("div", { class: "r" }, h("div", { class: "t" }, o.kind === "open" ? eur(o.stake) : "")))); }), p.plans.map(x => planRow(x, false)), cashRow(p)),
      h("div", { class: "form", style: "margin-top:24px" },
        h("form", { onsubmit: async e => { e.preventDefault(); done(await send("player_rename", { id, name: nm.i.value }, e.submitter)); } }, nm.el, h("button", { class: "btn soft", style: "margin-top:8px" }, "Umbenennen")),
        h("form", { onsubmit: async e => { e.preventDefault(); const v = num(am.i.value); done(Number.isFinite(v) ? await send("player_cash", { id, amount: v }, e.submitter) : "Gib einen Betrag ein."); } }, am.el, h("button", { class: "btn soft", style: "margin-top:8px" }, "Guthaben ändern")),
        p.pin && h("button", { type: "button", class: "btn soft", onclick: async e => done(await send("player_pin", { id }, e.target)) }, "PIN löschen"),
        h("form", { onsubmit: async e => { e.preventDefault(); done(del.i.value.trim() === p.name ? await send("player_delete", { id }, e.submitter) : "Der Name stimmt nicht überein, nichts gelöscht."); } }, del.el, h("button", { class: "btn soft down", style: "margin-top:8px" }, "Spieler endgültig löschen")), er));
  }
  function instrumentDialog(id) {
    const i = A.instruments.find(x => x.id === id), er = h("p", { class: "errline", role: "alert" }), done = x => { if (x) er.textContent = x; else dlg.close(); };
    const y = field("Ausschüttung im Jahr", nv(i.yield * 100), "%"), l = field("Höchster Hebel", i.lev, "", { inputMode: "numeric" }), on = h("input", { type: "checkbox", checked: i.active }), sp = field("Aktiensplit: neue Stück je altem", "", "", { placeholder: "2", inputMode: "decimal" }), dv = field("Echter Dividendentag: Shorts der letzten 14 Tage belasten", "", "€ je Stück", { placeholder: "0" });
    openDialog(i.name, h("p", { class: "mute", style: "margin-top:-14px" }, `${i.id}, ${i.feed}`), i.hold && h("p", { style: "margin-top:12px" }, "Der Kurs hat sich schlagartig stark verändert und ist angehalten. War es ein Aktiensplit, trag ihn unten ein. War die Bewegung echt, bestätige den Kurs."),
      h("div", { class: "form", style: "margin-top:18px" }, i.hold && h("button", { type: "button", class: "btn soft", onclick: async e => done(await send("instrument_ok", { id }, e.target)) }, "Kurs als echt bestätigen"),
        h("form", { onsubmit: async e => { e.preventDefault(); const a = num(y.i.value) / 100, b = num(l.i.value); done(Number.isFinite(a) && Number.isInteger(b) ? await send("instrument_save", { id, yield: a, lev: b, active: on.checked }, e.submitter) : "Bitte Zahlen eingeben."); } }, h("div", { class: "two", style: "margin-top:0" }, y.el, l.el), h("label", { style: "display:flex;gap:10px;align-items:center;margin:14px 0" }, on, "Kann gekauft werden"), h("button", { class: "btn" }, "Speichern")),
        h("form", { onsubmit: async e => { e.preventDefault(); const v = num(sp.i.value); done(v > 0 ? await send("instrument_split", { id, factor: v }, e.submitter) : "Gib zum Beispiel 2 ein."); } }, sp.el, h("button", { class: "btn soft", style: "margin-top:8px" }, "Split eintragen")),
        h("form", { onsubmit: async e => { e.preventDefault(); const v = num(dv.i.value); done(v > 0 ? await send("instrument_dividende", { id, amount: v }, e.submitter) : "Gib einen Betrag ein."); } }, dv.el, h("button", { class: "btn soft", style: "margin-top:8px" }, "Shorts belasten")), er));
  }
  function settingsForm() {
    const s = A.settings, er = h("p", { class: "errline", role: "alert" }), P = { cash_rate: "Zins aufs Guthaben", fin_rate: "Zins für Geliehenes", short_fee: "Leihgebühr bei Short", spread: "Handelsspanne" };
    const F = { invite_code: field("Einladungscode, leer = jeder darf mitmachen", s.invite_code), max_players: field("Höchstzahl Spieler", s.max_players), order_fee: field("Gebühr pro Order", nv(s.order_fee), "€"), min_stake: field("Mindesteinsatz", nv(s.min_stake), "€") };
    for (const k in P) F[k] = field(P[k], nv(s[k] * 100), "%");
    const pw = field("Neues Admin-Passwort, mindestens 10 Zeichen", "", "", { type: "password", autocomplete: "new-password" }), pe = h("p", { class: "errline", role: "alert" });
    return h("div", { style: "max-width:560px" }, h("form", { class: "form", onsubmit: async e => { e.preventDefault(); er.textContent = ""; const o = { invite_code: F.invite_code.i.value }; for (const k in F) if (k !== "invite_code") { const v = num(F[k].i.value); if (!Number.isFinite(v)) { er.textContent = "Bitte überall Zahlen eingeben."; return; } o[k] = k in P ? v / 100 : v; } er.textContent = await send("settings", o, e.submitter) || ""; } },
      F.invite_code.el, h("div", { class: "two" }, Object.keys(F).filter(k => k !== "invite_code").map(k => F[k].el)), h("p", { class: "mute small" }, "Ein neuer Guthabenzins gilt ab jetzt. Zins für Geliehenes und Leihgebühr wirken bei offenen Positionen rückwirkend ab Kauf."), er, h("button", { class: "btn" }, "Einstellungen speichern")),
      h("form", { class: "form", style: "margin-top:44px", onsubmit: async e => { e.preventDefault(); pe.textContent = await send("password", { new: pw.i.value }, e.submitter) || ""; } }, pw.el, pe, h("button", { class: "btn soft" }, "Passwort ändern")));
  }
  function draw() {
    const held = A.instruments.filter(i => i.hold), old = S.now - A.tick > 420;
    status.replaceChildren(...[h("p", { class: "small", style: "margin-top:10px" }, h("span", { class: "live" + (old ? "" : " on") }, `${A.quotes} Kurse, letzter Abruf ${A.tick ? date(A.tick, "dt") : "noch nie"}`)),
      !A.key && h("p", { class: "errline" }, "Es fehlt der Sparcero-Schlüssel."), A.missing.length > 0 && h("p", { class: "small mute" }, "Noch ohne Kurs: " + A.missing.join(", ")),
      held.length > 0 && h("p", { class: "errline", style: "margin-top:8px" }, "Kurs angehalten: ", held.map(i => h("button", { style: "text-decoration:underline;margin-right:8px", onclick: () => instrumentDialog(i.id) }, i.name)))].filter(Boolean));
    if (tab === "spieler") body.replaceChildren(A.players.length ? h("table", {}, h("thead", {}, h("tr", {}, h("th", {}), h("th", {}, "Name"), h("th", { class: "hide-s" }, "Positionen"), h("th", { class: "hide-s" }, "Guthaben"), h("th", {}, "Rendite"), h("th", {}, "Gesamt"))), h("tbody", {}, A.players.map((p, k) => h("tr", { class: "pick", onclick: () => playerDialog(p.id) }, h("td", {}, k + 1), h("td", {}, h("button", { style: "font-weight:600" }, p.name), h("span", { class: "mute small" }, p.pin ? "" : " ohne PIN")), h("td", { class: "hide-s" }, p.positions.length + p.orders.length), h("td", { class: "hide-s" }, eur(p.cash, 0)), h("td", { class: tone(p.total / S.cfg.cash - 1) }, pct(p.total / S.cfg.cash - 1)), h("td", {}, eur(p.total, 0)))))) : h("div", { class: "void", style: "min-height:140px" }, "Noch ist niemand dabei."));
    if (tab === "werte") {
      const out = h("ul", { class: "list market", style: "margin-top:16px" }), fill = () => out.replaceChildren(...A.instruments.filter(i => (i.name + " " + i.id + " " + i.feed).toLowerCase().includes(q.toLowerCase())).map(i => h("li", {}, h("button", { class: "row", onclick: () => instrumentDialog(i.id) }, badge(i), h("div", {}, h("div", { class: "t" }, i.name), h("div", { class: "s" }, `${i.active ? "Hebel bis " + i.lev : "abgeschaltet"}${i.yield ? ", " + plainPct(i.yield) + " Ausschüttung" : ""}`)), h("div", { class: "r" }, h("div", { class: "t" }, i.eur ? money(i.eur, "EUR") : "kein Kurs"), h("div", { class: "s" }, i.hold ? "angehalten" : i.t ? date(i.t, "dt") : ""))))));
      body.replaceChildren(h("div", { class: "inp", style: "max-width:520px" }, h("input", { type: "search", value: q, placeholder: "Name, Kürzel oder ISIN", "aria-label": "Werte suchen", oninput: e => { q = e.target.value; fill(); } })), out); fill();
    }
    if (tab === "vorgaenge") body.replaceChildren(h("ul", { class: "list", style: "max-width:720px" }, A.trades.length ? A.trades.map(t => { const li = tradeRow(t); if (t.note) li.append(h("div", { class: "between", style: "padding-bottom:12px;gap:14px" }, quote(t.note), h("button", { class: "x", style: "white-space:nowrap", onclick: async e => { const x = await send("note_delete", { id: t.id }, e.target); if (x) toast(x); } }, "Begründung löschen"))); return li; }) : h("li", { class: "mute" }, "Noch keine Käufe oder Verkäufe.")));
    if (tab === "protokoll") body.replaceChildren(h("ul", { class: "list", style: "max-width:820px" }, A.log.length ? A.log.map(l => h("li", { style: "padding:10px 0;overflow-wrap:anywhere" }, h("span", { class: "mute small" }, date(l.t, "dt") + "  "), l.msg)) : h("li", { class: "mute" }, "Keine Einträge.")));
    if (tab === "einstellungen") body.replaceChildren(settingsForm());
  }
  async function get(force) {
    let x; try { x = await rpc("bs_admin_state", { p_token: adm.token }); } catch { return; }
    if (x.error) { adm.token = null; render(); return; }
    const first = !A; A = x; const busy = body.contains(document.activeElement) && /INPUT/.test(document.activeElement.tagName);
    if (first || force || (tab !== "einstellungen" && !busy)) draw();
  }
  get();
  return { update: () => get(false), el: h("div", {}, h("div", { class: "head" }, h("h1", {}, "Verwaltung"), h("button", { class: "link", onclick: async () => { const t = adm.token; adm.token = null; try { await rpc("bs_admin_logout", { p_token: t }); } catch {} render(); } }, "Abmelden")), status,
    h("div", { style: "margin:24px 0 0 -14px" }, chips([["spieler", "Spieler"], ["werte", "Werte"], ["vorgaenge", "Vorgänge"], ["einstellungen", "Einstellungen"], ["protokoll", "Protokoll"]], tab, v => { tab = v; if (A) draw(); })), body) };
}

/* ---------- Dialoge ---------- */
function openDialog(title, ...body) {
  dlg.replaceChildren(h("div", { class: "between", style: "align-items:flex-start;margin-bottom:18px" }, h("h2", {}, title), h("button", { class: "close", "aria-label": "Schließen", onclick: () => dlg.close() }, "×")), ...body.filter(Boolean));
  if (!dlg.open) dlg.showModal();
}
dlg.addEventListener("click", e => { if (e.target === dlg) dlg.close(); });
function positionDialog(pid) {
  const p = me().positions.find(x => x.id === pid); if (!p) return; const i = I[p.i], r = p.value - p.stake; let part = 1;
  const liqE = p.entry - p.side * (p.stake + p.income - p.fin) / p.qty, liq = liqE * i.p / i.e;
  const err = h("p", { class: "errline", role: "alert" }), btn = h("button", { class: "btn" });
  const lbl = () => { btn.textContent = `${part === 1 ? "Alles" : plainPct(part)} ${p.side > 0 ? "verkaufen" : "schließen"}, etwa ${eur(p.value * part, 0)}`; }; lbl();
  btn.onclick = async () => { const x = await act("bs_close", { p_token: store.token, p_position: pid, p_fraction: part }, btn); if (x.error) { err.textContent = x.error; return; } dlg.close(); toast(x.status === "done" ? `${eur(x.value)} gutgeschrieben` : i.d ? "Verkauf angenommen, Ausführung in rund 15 Minuten" : "Verkauf wartet auf die Börsenöffnung"); render(); };
  const val = v => v == null ? "" : nf(0, { maximumFractionDigits: 2 }).format(v * 100), sl = h("input", { inputMode: "decimal", placeholder: "keine", value: val(p.sl) }), tp = h("input", { inputMode: "decimal", placeholder: "keine", value: val(p.tp) });
  const save = h("button", { type: "button", class: "btn soft", style: "margin-top:12px", onclick: async () => { const g = e => e.value.trim() === "" ? null : num(e.value) / 100, a = g(sl), b = g(tp); if (Number.isNaN(a) || Number.isNaN(b)) { err.textContent = "Grenzen bitte als Zahl eingeben, zum Beispiel 25."; return; } const x = await act("bs_protect", { p_token: store.token, p_position: pid, p_sl: a, p_tp: b }, save); if (x.error) err.textContent = x.error; else { err.textContent = ""; toast("Grenzen gespeichert"); } } }, "Grenzen speichern");
  const kv = [["Einsatz", eur(p.stake)], ["Volumen beim Kauf", eur(p.stake * p.lev)], [i.cat === "waehrung" ? "Betrag" : "Stück", nf(0, { maximumFractionDigits: 4 }).format(p.qty)], ["Einstiegskurs", money(p.entry, "EUR")], ["Aktueller Kurs", money(p.eur, "EUR")],
    (p.lev > 1 || p.side < 0) && ["Totalverlust bei etwa", money(liq, i.c)], Math.abs(p.acc) > .005 && ["Aufgelaufene Ausschüttung", sEur(p.acc)], Math.abs(p.paid) > .005 && [p.side > 0 ? "Schon ausgezahlt" : "Schon gezahlt", sEur(p.paid)], p.fin > .005 && ["Finanzierung bisher", eur(-p.fin)], ["Eröffnet", date(p.at, "dt")]].filter(Boolean);
  openDialog(i.name, h("p", { class: "mute", style: "margin-top:-14px" }, sideText(p.side, p.lev, i)), h("p", { class: "big", style: "font-size:38px;margin-top:14px" }, eur(p.value)), h("p", { class: "sub " + tone(r) }, `${sEur(r)} (${pct(r / p.stake)})`),
    p.note && h("div", { style: "margin-top:12px" }, quote(p.note)), h("dl", { class: "kv", style: "margin:16px 0" }, kv.map(([a, b]) => h("div", {}, h("dt", {}, a), h("dd", {}, b)))),
    S.phase === "spiel" && h("div", { class: "form" }, h("details", { class: "more", open: p.sl != null || p.tp != null }, h("summary", {}, "Verlust und Gewinn begrenzen"), h("div", { class: "two" }, h("label", { class: "f" }, "Bei Verlust von", h("div", { class: "inp" }, sl, h("span", {}, "%"))), h("label", { class: "f" }, "Bei Gewinn von", h("div", { class: "inp" }, tp, h("span", {}, "%")))), save),
      p.closing ? h("p", { class: "mute" }, "Der Verkauf wartet auf den nächsten Börsenkurs.") : h("div", {}, chips([[.25, "25 %"], [.5, "50 %"], [.75, "75 %"], [1, "Alles"]], 1, v => { part = v; lbl(); }, "fill"), h("div", { style: "margin-top:12px" }, btn)), err),
    h("p", { style: "margin-top:16px;text-align:center" }, h("a", { class: "link", href: "#/w/" + p.i, onclick: () => dlg.close() }, "Kursverlauf ansehen")));
}

/* ---------- Rahmen ---------- */
const ICON = { "": "M4 19V9m5.3 10V5m5.4 14v-7M20 19V8", markt: "M4 16l5-5 4 3 7-8", rangliste: "M8 20V10H4v10m6 0V4h4v16m2 0v-7h4v7", aktivitaet: "M4 5h16v11H10l-4 4v-4H4zM8 9h8M8 12h5", regeln: "M6 4h12v16H6zM9 9h6M9 13h6" };
let view = null;
function frame() {
  const r = location.hash.replace(/^#\/?/, "").split("/")[0], cur = r === "w" ? "markt" : r === "spieler" ? "rangliste" : r;
  $("#nav").replaceChildren(...[["", me() ? "Portfolio" : "Start"], ["markt", "Märkte"], ["rangliste", "Rangliste"], ["aktivitaet", "Aktivität"], ["regeln", "Regeln"]].map(([k, l]) => h("a", { href: "#/" + k, "aria-current": k === cur ? "page" : null }, svg("svg", { viewBox: "0 0 24 24", fill: "none", stroke: "currentColor", "stroke-width": 2, "stroke-linecap": "round", "stroke-linejoin": "round", "aria-hidden": "true" }, svg("path", { d: ICON[k] })), l)));
  $("#who").replaceChildren(me() ? h("button", { onclick: () => openDialog(me().name, h("p", { class: "mute" }, me().pin ? "Dein Depot ist mit einer PIN geschützt." : "Dein Depot hat keine PIN. Jeder mit dem Link kann es öffnen."), h("button", { class: "btn soft", style: "margin-top:20px", onclick: async () => { const t = store.token; store.token = null; try { await rpc("bs_logout", { p_token: t }); await load(); } catch { S.me = null; } dlg.close(); location.hash = "#/"; render(); } }, "Abmelden")) }, me().name) : h("a", { href: "#/" }, S.phase === "ende" ? "Anmelden" : "Mitmachen"));
}
function notice(m) { const n = $("#notice"); n.textContent = m || ""; n.hidden = !m; }
function health() { notice(S.phase !== "ende" && S.tick && S.now - S.tick > 420 ? `Die Kurse wurden zuletzt um ${date(S.tick, "dt")} aktualisiert. Orders warten, bis wieder neue kommen.` : ""); }
function render() {
  if (!S) return; frame(); health();
  const [r, a] = location.hash.replace(/^#\/?/, "").split("/");
  view = r === "markt" ? vMarket() : r === "w" ? vInstrument(decodeURIComponent(a || "")) : r === "rangliste" ? vRace() : r === "spieler" ? vPlayer(+a) : r === "aktivitaet" ? vFeed() : r === "regeln" ? vRules() : r === "verwaltung" ? vAdmin() : vPortfolio();
  app.replaceChildren(view.el);
}
async function poll() {
  if (document.hidden) return;
  const ph = S && S.phase, id = me() && me().id;
  try { await load(); if (!S) return; if (ph !== S.phase || id !== (me() && me().id)) render(); else { health(); view.update(); } }
  catch { notice("Keine Verbindung zum Server. Neuer Versuch in wenigen Sekunden."); }
}
addEventListener("hashchange", () => { if (dlg.open) dlg.close(); render(); scrollTo(0, 0); });
document.addEventListener("visibilitychange", poll);
document.title = $("#brand").textContent = CFG.titel || "wirspielenboerse";
if (!CFG.supabaseUrl || !CFG.supabaseKey) app.replaceChildren(h("div", { class: "rules" }, h("h1", {}, "Fast fertig"), h("p", { style: "margin-top:16px" }, "Diese Seite ist noch nicht mit einer Datenbank verbunden. Trag in der Datei config.js die Adresse und den öffentlichen Schlüssel deines Supabase-Projekts ein. Wie das geht, steht Schritt für Schritt in der README.md.")));
else (async function start() {
  app.replaceChildren(h("p", { class: "mute" }, "Lade Kurse"));
  try { await load(); render(); setInterval(poll, 20000); }
  catch { notice("Die Datenbank antwortet nicht. Stimmen Adresse und Schlüssel in config.js, und wurde setup.sql ausgeführt? Neuer Versuch in 10 Sekunden."); setTimeout(start, 10000); }
})();
})();
