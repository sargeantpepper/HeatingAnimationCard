/*
 * House Heating Card for Home Assistant
 *
 * Animated cutaway of a house with one boiler relay and a TRV in each room.
 * Hot water is shown running to the rooms that want heat while the boiler is
 * on. That is worked out from the relay and the TRVs. It is not measured.
 *
 * Same start / keep-running rules as the "Boiler Call-for-Heat (from TRVs)" blueprint.
 */

const CARD_VERSION = "1.3.0";

const DEFAULTS = {
  title: "Heating",
  boiler: "", // boiler relay (switch / input_boolean)
  boiler_in_loft: true, // false draws it below the house
  runtime: "", // optional run-time sensor, shown in the pill
  runtime_label: "Today",
  upstairs: [], // climate entities, left to right
  downstairs: [],
  no_demand: [], // TRVs that never start the boiler; they only warm up while it runs for another room
  checkins: {}, // check in / out per room, e.g. { climate.office_trv: input_boolean.office }
  checkins_inverted: false, // true if "on" means checked out
  fill_page: false, // grow to the bottom of the screen (for a panel view)
  names: {}, // optional, e.g. { climate.master_bedroom_trv: Main bedroom }
  strip_suffix: " TRV",
  flow_temp: "", // optional sensors
  return_temp: "",
  start_delta: 0.5, // the boiler automation's "Start below setpoint by"
  stop_delta: 0,
  use_hvac_action: true,
  min_off_minutes: 5,
  animate: true,
  background_opacity: 100,
  glass_background: false,
  card_background: "",
};

const DOWNSTAIRS = /living|lounge|sitting|family|dining|kitchen|play|garage|hall|lobby|porch|utility|toilet|wc|cloak|conservatory/i; // first guess only
const IGNORE = /test|virtual/i;

// ---------- helpers ----------

const esc = (s) => String(s ?? "").replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[c]));
const num = (v) => {
  const n = parseFloat(v);
  return Number.isFinite(n) ? n : null;
};
const list = (v) => (Array.isArray(v) ? v : v ? [v] : []).filter(Boolean);
const and = (a) => (a.length < 3 ? a.join(" and ") : `${a.slice(0, -1).join(", ")} and ${a[a.length - 1]}`);
const fmtMin = (m) => {
  m = Math.floor(m);
  if (m < 1) return "under a minute";
  if (m < 60) return `${m} min`;
  const h = Math.floor(m / 60);
  if (h < 48) return m % 60 ? `${h} h ${m % 60} min` : `${h} h`;
  return `${Math.floor(h / 24)} days`;
};

const friendly = (states, cfg, id) => {
  if (cfg.names && cfg.names[id]) return cfg.names[id];
  let n = String((states[id] && states[id].attributes.friendly_name) || id.replace(/^climate\./, "").replace(/_/g, " ")).trim();
  const suf = String(cfg.strip_suffix || "");
  if (suf && n.toLowerCase().endsWith(suf.toLowerCase())) n = n.slice(0, -suf.length).trim() || n;
  return n;
};

// Rooms from the config, or every TRV sorted into floors by its name
const findRooms = (states, cfg) => {
  if (list(cfg.upstairs).length || list(cfg.downstairs).length) return { upstairs: list(cfg.upstairs), downstairs: list(cfg.downstairs) };
  const name = (id) => friendly(states, cfg, id);
  const all = Object.keys(states).filter((id) => id.startsWith("climate.") && !IGNORE.test(id + name(id))).sort((a, b) => name(a).localeCompare(name(b)));
  return { upstairs: all.filter((id) => !DOWNSTAIRS.test(name(id))), downstairs: all.filter((id) => DOWNSTAIRS.test(name(id))) };
};
const findBoiler = (states, cfg) => cfg.boiler || Object.keys(states).find((id) => /^(switch|input_boolean)\..*boiler/.test(id) && !IGNORE.test(id)) || "";

// ---------- check in / out ----------

const isSelect = (id) => /^(input_)?select\./.test(id);
const OUT = /out|away|empty|vacant|^off$|^no$/i;
const readCheckin = (states, cfg, room) => {
  const id = (cfg.checkins || {})[room];
  if (!id) return null;
  const s = states[id];
  if (!s || ["unavailable", "unknown"].includes(s.state)) return { id, state: "" };
  const out = isSelect(id) ? OUT.test(s.state) : (s.state !== "on") !== !!cfg.checkins_inverted;
  return { id, state: out ? "out" : "in", since: s.last_changed };
};
const setCheckin = (hass, cfg, id, to) => {
  if (isSelect(id)) {
    const option = ((hass.states[id].attributes || {}).options || []).find((o) => OUT.test(o) === (to === "out"));
    if (!option) return Promise.reject(new Error("no matching option"));
    return hass.callService(id.split(".")[0], "select_option", { entity_id: id, option });
  }
  return hass.callService("homeassistant", (to === "in") !== !!cfg.checkins_inverted ? "turn_on" : "turn_off", { entity_id: id });
};

// ---------- what the heating is doing ----------

const compute = (states, cfg, now) => {
  const room = (id) => {
    const t = states[id], r = { id, name: friendly(states, cfg, id), cur: null, tgt: null, start: false, keep: false, kind: "missing", checkin: readCheckin(states, cfg, id) };
    if (!t) return r;
    if (["unavailable", "unknown"].includes(t.state)) return { ...r, kind: "offline" };
    r.cur = num(t.attributes.current_temperature);
    r.tgt = num(t.attributes.temperature);
    if (t.state === "off") return { ...r, kind: "off" };
    const known = r.cur != null && r.tgt != null;
    const heating = cfg.use_hvac_action !== false && t.attributes.hvac_action === "heating"; // Aqara E1 has no hvac_action
    r.start = heating || (known && r.cur <= r.tgt - Number(cfg.start_delta));
    r.keep = heating || (known && r.cur < r.tgt + Number(cfg.stop_delta));
    r.kind = r.keep || r.start ? "calling" : "ok";
    return r;
  };
  const ids = findRooms(states, cfg);
  const floors = [["Upstairs", ids.upstairs], ["Downstairs", ids.downstairs]].map(([name, a]) => ({ name, rooms: a.map(room) })).filter((f) => f.rooms.length);
  const rooms = floors.flatMap((f) => f.rooms);

  const id = findBoiler(states, cfg), b = states[id];
  const boiler = { id, state: b ? b.state : "missing", min: b ? Math.max(0, (now - new Date(b.last_changed).getTime()) / 60000) : 0 };
  const on = boiler.state === "on";
  for (const r of rooms) {
    r.hot = on && r.keep; // an open TRV gets hot water whoever asked for it
    r.asks = !list(cfg.no_demand).includes(r.id);
    if (r.kind === "calling" && !r.asks && !on) r.kind = "waiting";
  }

  const calling = rooms.filter((r) => r.keep && r.asks), starting = rooms.filter((r) => r.start && r.asks);
  const passive = rooms.filter((r) => r.keep && !r.asks);
  const lost = rooms.filter((r) => r.kind === "offline" || r.kind === "missing").length;
  const who = (a) => (a.length > 2 ? `${a.length} rooms` : and(a.map((r) => r.name)));
  const been = `Boiler ${on ? "on" : "off"} for ${fmtMin(boiler.min)}`;
  let tone, head, why;
  if (!rooms.length) [tone, head, why] = ["bad", "No TRVs found", "Edit the card and pick your rooms."];
  else if (!id) [tone, head, why] = ["bad", "No boiler relay set", "Edit the card and pick the relay."];
  else if (!["on", "off"].includes(boiler.state)) [tone, head, why] = ["bad", boiler.state === "missing" ? "Boiler relay not found" : "Boiler relay offline", id];
  else if (on && calling.length) [tone, head, why] = ["heat", `Heating ${who(rooms.filter((r) => r.hot))}`, been];
  else if (on) [tone, head, why] = ["heat", "Finishing its run", `No room is asking for more heat. ${been}`];
  else if (starting.length) [tone, head, why] = ["wait", `${who(starting)} need${starting.length === 1 ? "s" : ""} heat`, boiler.min < Number(cfg.min_off_minutes) ? `Boiler resting, off for ${fmtMin(boiler.min)}` : been];
  else if (calling.length) [tone, head, why] = ["ok", "No heat needed yet", `${who(calling)} just below target. ${been}`];
  else if (passive.length) [tone, head, why] = ["ok", "No rooms asking for heat", `${who(passive)} will warm up when the boiler next runs. ${been}`];
  else [tone, head, why] = ["ok", "No rooms need heat", been];
  if (lost && rooms.length) why += ` · ${lost} TRV${lost > 1 ? "s" : ""} offline`;
  return { floors, rooms, boiler, tone, head, why };
};

// ---------- drawing ----------

const DASH = 24, SLAB = 22, ROOM_H = 142, SWITCH_H = 40, PLANT = 92, DUCT = 34, WALL = 5, MIN_CELL = 86;

const pipe = (p, r = 5) => {
  let d = `M${p[0]}`;
  for (let i = 1; i < p.length - 1; i++) {
    const [a, b, c] = [p[i - 1], p[i], p[i + 1]];
    const at = (q) => {
      const l = Math.hypot(q[0] - b[0], q[1] - b[1]) || 1, k = Math.min(r, l / 2);
      return [b[0] + ((q[0] - b[0]) / l) * k, b[1] + ((q[1] - b[1]) / l) * k].map((n) => +n.toFixed(2));
    };
    d += `L${at(a)}Q${b} ${at(c)}`;
  }
  return `${d}L${p[p.length - 1]}`;
};

// Furniture silhouettes, 46 wide, standing on y = 0. First match wins.
const FURNITURE = [
  [/bath|shower|en.?suite/i, `<path d="M1,-20H45V-15C45,-7 41,-4 36,-4H10C5,-4 1,-7 1,-15Z"/><path d="M9,-4h4v4h-4zM33,-4h4v4h-4z"/><path class="ln" d="M40,-20V-32q0,-4 -4,-4t-4,4"/>`],
  [/toilet|wc|cloak/i, `<path d="M28,-36h12v18h-12zM10,-19h30v5q-2,7 -10,8v6h-12v-6q-7,-2 -8,-13z"/>`],
  [/kitchen/i, `<path d="M0,-24H46V-21H0zM2,-19H21V0H2zM25,-19H44V0H25z"/><path d="M28,-33h13v8h-13z"/><path class="ln" d="M41,-31h5M8,-24v-7q0,-4 4,-4t4,4"/><path class="cut" d="M28,-15h13v9h-13z"/>`],
  [/dining/i, `<path d="M8,-22H38V-18H25V-3H31V0H15V-3H21V-18H8zM0,-30h3v14h8v16h-3v-12h-5v12h-3zM46,-30h-3v14h-8v16h3v-12h5v12h3z"/><path d="M19,-28h8l-2,6h-4z"/>`],
  [/living|lounge|sitting|family/i, `<path d="M6,-28Q6,-31 9,-31H37Q40,-31 40,-28V-17H6z"/><path d="M0,-20q0,-3 3,-3t3,3v6H40v-6q0,-3 3,-3t3,3V-4H0zM4,-4h4v4h-4zM38,-4h4v4h-4z"/>`],
  [/play|games|toy/i, `<path d="M2,-14H16V0H2zM18,-14H32V0H18zM10,-29H24V-15H10z"/><circle cx="40" cy="-6" r="6"/>`],
  [/office|study|desk/i, `<path d="M0,-21H46V-18H43V0H40V-18H18V0H3V-18H0z"/><path d="M12,-38H34V-25H12zM21,-25h4v4h-4z"/>`],
  [/garage|hall|landing|lobby|porch|utility/i, `<path d="M8,-46H32V0H8z"/><circle class="cut" cx="28" cy="-22" r="1.8"/><path class="cut" d="M12,-42h16v13h-16z"/><path d="M36,0V-10H46V0z"/>`],
  [/bed|nursery|guest|spare|room/i, `<path d="M0,-32H4V-16H46V-4H43V0H40V-4H4V0H0z"/><path d="M6,-24h12q3,0 3,3v3H6z"/>`],
  [/./, `<path d="M14,-14H32L29,0H17z"/><path d="M23,-14C10,-18 8,-28 12,-34C20,-32 23,-24 23,-14C23,-26 27,-34 36,-36C38,-26 34,-16 23,-14z"/>`],
];

const layout = (W, floors, loft, RH) => {
  const x0 = 10, x1 = W - 10, ix0 = x0 + WALL, ix1 = x1 - WALL - DUCT;
  const perRow = Math.max(1, Math.floor((ix1 - ix0) / MIN_CELL));
  const apex = loft ? 22 : 6; // leaves room for the chimney
  const roof = loft ? 124 : Math.min(74, Math.max(50, W * 0.115)), top = apex + roof;
  const y0 = loft ? top + SLAB : top; // the loft has a floor of its own for the pipes
  const rows = floors.flatMap((f) => {
    const n = Math.ceil(f.rooms.length / perRow), size = Math.ceil(f.rooms.length / n);
    return Array.from({ length: n }, (_, i) => f.rooms.slice(i * size, (i + 1) * size));
  });
  const base = y0 + rows.length * (RH + SLAB);
  const F = ix1 + 10, R = ix1 + 24, mid = Math.round(W / 2);
  const B = loft ? { x: mid - 26, y: top - 64, w: 52, h: 60 } : { x: x1 - 66, y: base + 12, w: 66, h: PLANT - 14 };
  // pipes between the boiler and the top or bottom of the riser
  const out = loft ? [[mid + 12, B.y + B.h], [mid + 12, top + 6], [F, top + 6]] : [[F, B.y]];
  const back = loft ? [[R, top + 15], [mid - 12, top + 15], [mid - 12, B.y + B.h]] : [[R, B.y]];
  const cells = [], slabs = [];
  rows.forEach((row, i) => {
    const y = y0 + i * (RH + SLAB), fy = y + RH, w = (ix1 - ix0) / row.length;
    slabs.push(fy);
    row.forEach((r, j) => {
      const x = ix0 + j * w, rw = Math.min(56, Math.max(30, w - 68)), gap = Math.max(3, (w - rw - 46) / 3);
      const a = Math.round(x + gap), b = Math.round(a + rw);
      cells.push({
        r, x, y, w, fy, a, b, rw, fx: b + gap, first: !j,
        flow: pipe([...out, [F, fy + 6], [a + 4, fy + 6], [a + 4, fy - 14]]),
        ret: pipe([[b - 4, fy - 14], [b - 4, fy + 15], [R, fy + 15], ...back]),
      });
    });
  });
  return { W, RH, H: base + (loft ? 32 : PLANT), loft, apex, B, x0, x1, ix0, ix1, roof, top, base, cells, slabs: loft ? [top, ...slabs] : slabs };
};

// Filling the page: enlarge the drawing as far as the space allows, then stretch the rooms to use the rest
const fit = (W, avail, floors, loft, RH) => {
  for (let k = avail ? 2.4 : 1; k > 1.001; k -= 0.05) {
    const w = Math.floor(W / k);
    if (w < 560) continue;
    const spare = avail / k - layout(w, floors, loft, RH).H;
    if (spare >= 0) return { k, L: stretch(w, avail / k, floors, loft, RH) };
  }
  return { k: 1, L: avail ? stretch(W, avail, floors, loft, RH) : layout(W, floors, loft, RH) };
};
const stretch = (W, H, floors, loft, RH) => {
  const L = layout(W, floors, loft, RH), rows = L.slabs.length - (loft ? 1 : 0);
  return layout(W, floors, loft, RH + Math.max(0, Math.min(140, Math.floor((H - L.H) / rows))));
};

const draw = (L) => {
  const { x0, x1, top, base, apex, B } = L, mid = L.W / 2;
  const each = (f) => L.cells.map(f).join("");
  const id = (c) => `data-room="${esc(c.r.id)}"`;
  const pipes = (cls, k) => each((c) => `<path class="${cls}" ${id(c)} d="${c[k]}"/>`);
  const ch = L.loft ? mid + 40 : x0 + (x1 - x0) * 0.78, cy = top - ((x1 + 8 - ch) / (x1 + 8 - mid)) * (L.roof);
  const bcx = B.x + B.w / 2, k = B.w / 66;
  return `<svg class="art" width="${L.W}" height="${L.H}" viewBox="0 0 ${L.W} ${L.H}" aria-hidden="true">
  <defs>
    <linearGradient id="glow" x1="0" y1="1" x2="0" y2="0"><stop offset="0" stop-color="var(--hot)" stop-opacity=".55"/><stop offset="1" stop-color="var(--hot)" stop-opacity=".08"/></linearGradient>
    <linearGradient id="rad" x1="0" y1="0" x2="1" y2="1"><stop offset="0" stop-color="#ff7a2f"/><stop offset="1" stop-color="#e8a566"/></linearGradient>
  </defs>
  <g class="smoke">${[0, 1, 2].map((i) => `<circle cx="${ch + 7}" cy="${cy - 22}" r="4" style="animation-delay:${-i * 1.1}s"/>`).join("")}</g>
  <path class="wall" d="M${ch},${cy + 14}V${cy - 16}h14V${cy + 20}Z"/>
  <path class="roof" d="M${x0 - 8},${top}L${mid},${apex}L${x1 + 8},${top}Z"/>
  ${L.loft ? `<path class="room" d="M${x0 + 20},${top}L${mid},${apex + 13}L${x1 - 20},${top}Z"/>` : ""}
  <rect class="room" x="${x0}" y="${top}" width="${x1 - x0}" height="${base - top}"/>
  <rect class="duct" x="${L.ix1}" y="${top}" width="${DUCT}" height="${base - top}"/>
  ${each((c) => `<rect class="glow" ${id(c)} x="${c.x}" y="${c.y}" width="${c.w}" height="${L.RH}" fill="url(#glow)"/>`)}
  ${each((c) => `<rect class="shade" data-shade="${esc(c.r.id)}" x="${c.x}" y="${c.y}" width="${c.w}" height="${L.RH}"/>`)}
  ${L.slabs.map((y) => `<rect class="slab" x="${x0}" y="${y}" width="${x1 - x0}" height="${SLAB}"/>`).join("")}
  <rect class="wall" x="${x0}" y="${top}" width="${WALL}" height="${base - top}"/><rect class="wall" x="${x1 - WALL}" y="${top}" width="${WALL}" height="${base - top}"/>
  ${each((c) => (c.first ? "" : `<rect class="wall" x="${c.x - 1.5}" y="${c.y}" width="3" height="${L.RH}"/>`))}
  ${each((c) => `<g class="furn" transform="translate(${c.fx.toFixed(1)},${c.fy})">${FURNITURE.find(([re]) => re.test(c.r.name))[1]}</g>`)}
  ${pipes("halo", "ret")}${pipes("base", "ret")}${pipes("live r", "ret")}${pipes("dash r", "ret")}
  ${pipes("halo", "flow")}${pipes("base", "flow")}${pipes("live f", "flow")}${pipes("dash f", "flow")}
  ${each((c) => {
    const y = c.fy - 38, n = Math.round(c.rw / 7);
    let fins = "", waves = "";
    for (let k = 1; k < n; k++) fins += `M${(c.a + (k * c.rw) / n).toFixed(1)},${y + 4}v20`;
    for (let k = 0; k < 3; k++) waves += `<path style="animation-delay:${-k * 0.8}s" d="M${(c.a + ((k + 0.5) * c.rw) / 3).toFixed(1)},${y - 4}q-4,-4 0,-8t0,-8"/>`;
    return `<g class="rad" ${id(c)}><rect class="rb" x="${c.a}" y="${y}" width="${c.rw}" height="28" rx="4"/><rect class="rh" x="${c.a}" y="${y}" width="${c.rw}" height="28" rx="4" fill="url(#rad)"/><path class="fins" d="${fins}"/></g><g class="waves" ${id(c)}>${waves}</g>`;
  })}
  <rect class="bb" x="${B.x}" y="${B.y}" width="${B.w}" height="${B.h}" rx="${10 * k}"/><circle class="bw" cx="${bcx}" cy="${B.y + B.h / 2}" r="${24 * k}"/>
  <g class="flame" transform="translate(${bcx},${B.y + B.h / 2 + 17 * k}) scale(${1.25 * k})"><path class="f1" d="M0,0C-9,0 -12,-7 -9,-13C-8,-10 -6,-10 -6,-12C-6,-19 0,-21 1,-27C7,-22 11,-15 10,-8C10,-3 6,0 0,0Z"/><path class="f2" d="M0,0C-5,0 -6,-4 -4,-8C-2,-7 -1,-10 0,-14C4,-10 6,-6 5,-3C4,-1 2,0 0,0Z"/></g>
  </svg>`;
};

const STYLE = `
  :host { display:block; --hot:#ff8a3d; --ret:#4f9fe0; --fg:var(--primary-text-color,#fff); --cardbg:var(--ha-card-background, var(--card-background-color,#1c1c1c)); }
  ha-card { display:block; box-sizing:border-box; padding:16px; overflow:hidden; font-size:14px; }
  [hidden] { display:none !important; }
  .t-heat,.t-wait { --tone:#ffb74d; } .t-ok { --tone:#6fd8a8; } .t-off { --tone:#8fc9ec; } .t-bad { --tone:var(--error-color,#ef5350); }
  .t-heat,.t-wait,.t-ok,.t-off,.t-bad { --tt:color-mix(in srgb, var(--tone) 78%, var(--fg)); }
  .head { display:flex; flex-wrap:wrap; align-items:center; gap:10px 16px; margin-bottom:8px; }
  .badge { width:56px; height:56px; border-radius:16px; flex:none; display:flex; align-items:center; justify-content:center; --mdc-icon-size:30px; background:color-mix(in srgb, var(--fg) 14%, transparent); color:var(--fg); }
  .t-heat .badge,.t-wait .badge,.t-bad .badge { background:color-mix(in srgb, var(--tone) 22%, transparent); color:var(--tt); }
  .ht { flex:1 1 170px; min-width:0; } .title { font-size:.9em; color:var(--secondary-text-color); }
  .hl { font-size:1.25em; font-weight:700; line-height:1.25; color:var(--fg); } .sub { color:var(--secondary-text-color); line-height:1.35; }
  button { all:unset; box-sizing:border-box; cursor:pointer; -webkit-tap-highlight-color:transparent; }
  button:focus-visible { outline:2px solid var(--primary-color,#03a9f4); outline-offset:-2px; border-radius:10px; }
  .pill { display:flex; align-items:center; gap:7px; padding:10px 16px; border-radius:24px; font-weight:700; white-space:nowrap; --mdc-icon-size:20px; background:color-mix(in srgb, #8fc9ec 28%, transparent); color:color-mix(in srgb, #8fc9ec 78%, var(--fg)); }
  .pill.on { background:color-mix(in srgb, #ffb74d 24%, transparent); color:color-mix(in srgb, #ffb74d 78%, var(--fg)); }
  .pill.bad { background:color-mix(in srgb, var(--error-color,#ef5350) 24%, transparent); color:var(--fg); }
  .stage { position:relative; margin:0 auto; } .art { display:block; overflow:visible; }
  .roof { fill:color-mix(in srgb, var(--fg) 17%, var(--cardbg)); } .wall { fill:color-mix(in srgb, var(--fg) 28%, var(--cardbg)); }
  .slab { fill:color-mix(in srgb, var(--fg) 17%, var(--cardbg)); } .room { fill:color-mix(in srgb, var(--fg) 9%, var(--cardbg)); } .duct { fill:color-mix(in srgb, var(--fg) 13%, var(--cardbg)); }
  .furn { fill:color-mix(in srgb, var(--fg) 25%, var(--cardbg)); } .furn .ln { fill:none; stroke:color-mix(in srgb, var(--fg) 25%, var(--cardbg)); stroke-width:2.5; } .furn .cut { fill:color-mix(in srgb, var(--fg) 9%, var(--cardbg)); }
  .glow { opacity:0; transition:opacity 2s; } .glow.hot { opacity:.85; }
  .halo,.base,.live,.dash { fill:none; stroke-linecap:round; stroke-linejoin:round; }
  .halo { stroke:color-mix(in srgb, var(--fg) 15%, var(--cardbg)); stroke-width:8; stroke-linecap:butt; }
  .base { stroke:color-mix(in srgb, var(--fg) 34%, var(--cardbg)); stroke-width:5; }
  .live { stroke-width:5; opacity:0; transition:opacity .8s; } .live.hot { opacity:1; } .live.f { stroke:var(--hot); } .live.r { stroke:var(--ret); }
  .dash { stroke-width:2.2; stroke-dasharray:7 17; stroke-dashoffset:var(--o,0px); display:none; } .dash.f { stroke:#fff1dc; } .dash.r { stroke:#e2f2ff; }
  .dash.hot { display:inline; animation:hh-flow 1s linear infinite; }
  @keyframes hh-flow { from { stroke-dashoffset:var(--o,0px); } to { stroke-dashoffset:calc(var(--o,0px) - ${DASH}px); } }
  .rb { fill:color-mix(in srgb, var(--fg) 42%, var(--cardbg)); } .rh { opacity:0; transition:opacity 2s; } .rad.hot .rh { opacity:1; }
  .fins { stroke:var(--cardbg); stroke-opacity:.5; stroke-width:1.5; fill:none; }
  .waves { display:none; fill:none; stroke:var(--hot); stroke-width:2; stroke-linecap:round; } .waves.hot { display:inline; }
  .waves path { opacity:.6; animation:hh-rise 2.4s ease-out infinite; }
  @keyframes hh-rise { 0% { opacity:0; transform:translateY(5px); } 35% { opacity:.85; } 100% { opacity:0; transform:translateY(-9px); } }
  .bb { fill:color-mix(in srgb, var(--fg) 22%, var(--cardbg)); stroke:color-mix(in srgb, var(--fg) 38%, var(--cardbg)); stroke-width:1.5; } .bw { fill:color-mix(in srgb, var(--cardbg) 70%, #000); }
  .flame,.smoke { display:none; } .on .flame,.on .smoke { display:inline; }
  .f1 { fill:#ff7a2f; animation:hh-flick .55s ease-in-out infinite alternate; } .f2 { fill:#ffd166; animation:hh-flick .4s ease-in-out infinite alternate-reverse; }
  @keyframes hh-flick { from { transform:scale(1,.9); } to { transform:scale(.93,1.06); } }
  .smoke { fill:color-mix(in srgb, var(--fg) 45%, transparent); }
  .smoke circle { opacity:0; transform-box:fill-box; transform-origin:center; animation:hh-smoke 3.3s ease-out infinite; }
  @keyframes hh-smoke { 0% { opacity:0; transform:translate(0,6px) scale(.5); } 25% { opacity:.55; } 100% { opacity:0; transform:translate(14px,-13px) scale(1.7); } }
  .still * { animation:none !important; }
  .rm { position:absolute; display:flex; flex-direction:column; justify-content:flex-start; padding:9px 1px 0 8px; overflow:hidden; }
  .rn,.rd { font-size:12px; line-height:16px; color:color-mix(in srgb, var(--fg) 85%, transparent); overflow:hidden; text-overflow:ellipsis; white-space:nowrap; }
  .rt { font-size:23px; font-weight:700; line-height:29px; color:var(--tt); font-variant-numeric:tabular-nums; } .rd { font-variant-numeric:tabular-nums; }
  .sw { position:absolute; display:flex; box-sizing:border-box; border-radius:14px; background:color-mix(in srgb, var(--fg) 12%, var(--cardbg)); padding:2px; }
  .sw button { flex:1; min-width:0; display:flex; align-items:center; justify-content:center; gap:5px; border-radius:12px; --mdc-icon-size:18px; font-size:12px; color:color-mix(in srgb, var(--fg) 75%, transparent); }
  .sw button.sel { font-weight:700; color:#1d1b20; background:#8d929d; } .sw button.sel.in { background:#6fd8a8; }
  .sw.wait button.sel { animation:hh-wait 1s ease-in-out infinite; } .sw.dead { opacity:.4; } .sw.dead button { cursor:not-allowed; }
  @keyframes hh-wait { 50% { opacity:.5; } }
  .shade { fill:#000; opacity:0; transition:opacity .6s; } .shade.out { opacity:.2; }
  .bl { position:absolute; display:block; text-align:right; padding:16px 10px 0 0; color:var(--secondary-text-color); font-size:13px; line-height:18px; } .bl b { display:block; font-size:16px; line-height:22px; color:var(--fg); }
  .legend { position:absolute; font-size:12px; line-height:21px; color:var(--secondary-text-color); padding-top:15px; }
  .legend.line { display:flex; justify-content:center; gap:20px; padding:0; } .legend div { white-space:nowrap; }
  .legend i { display:inline-block; width:18px; height:5px; border-radius:3px; margin-right:7px; vertical-align:2px; } .legend b { color:var(--fg); }
`;

class HouseHeatingCard extends HTMLElement {
  constructor() {
    super();
    this.attachShadow({ mode: "open" });
  }

  static async getConfigElement() {
    if (!customElements.get("ha-form")) {
      try {
        const helpers = await window.loadCardHelpers();
        const entities = await helpers.createCardElement({ type: "entities", entities: [] });
        await entities.constructor.getConfigElement();
      } catch (e) {
        /* fall through to the wait below */
      }
      await Promise.race([customElements.whenDefined("ha-form"), new Promise((r) => setTimeout(r, 4000))]);
    }
    return document.createElement("house-heating-card-editor");
  }

  static getStubConfig(hass) {
    const st = hass ? hass.states : {};
    return { type: "custom:house-heating-card", boiler: findBoiler(st, {}), ...findRooms(st, DEFAULTS) };
  }

  setConfig(config) {
    if (!config) throw new Error("Invalid configuration");
    this._config = { ...DEFAULTS, ...config };
    this._key = "";
    this._update();
  }

  set hass(hass) {
    this._hass = hass;
    this._update();
  }

  connectedCallback() {
    this._timer = setInterval(() => this._update(), 15000);
    this._ro = new ResizeObserver(() => requestAnimationFrame(() => this._update()));
    this._ro.observe(this);
    this._io = new IntersectionObserver((e) => {
      this._visible = e[e.length - 1].isIntersecting;
      this._motion();
    });
    this._io.observe(this);
    this._rs = () => this._update();
    window.addEventListener("resize", this._rs);
    this._mq = window.matchMedia("(prefers-reduced-motion: reduce)");
    this._mqf = () => this._motion();
    this._mq.addEventListener("change", this._mqf);
    this._update();
  }

  disconnectedCallback() {
    clearInterval(this._timer);
    this._ro.disconnect();
    this._io.disconnect();
    window.removeEventListener("resize", this._rs);
    this._mq.removeEventListener("change", this._mqf);
  }

  getCardSize() {
    return 10;
  }
  getGridOptions() {
    return { columns: 12, min_columns: 6 };
  }

  _q(s) {
    return this.shadowRoot.querySelector(s);
  }

  _update() {
    if (!this._hass || !this._config || !this.isConnected) return;
    if (!this._q("ha-card")) this._frame();
    const box = this._q(".box"), fill = this._config.fill_page;
    const W = Math.min(fill ? Infinity : 960, Math.floor(box.clientWidth));
    if (W < 180) return; // not laid out yet; the ResizeObserver calls back
    const m = compute(this._hass.states, this._config, Date.now());
    // redraw only when the shape changes, so state changes don't restart the animation
    const avail = fill ? Math.max(0, Math.floor(window.innerHeight - box.getBoundingClientRect().top - window.scrollY - 30)) : 0;
    const key = JSON.stringify([W, avail, this._config, m.floors.map((f) => f.rooms.map((r) => [r.id, r.name]))]);
    if (key !== this._key) {
      this._key = key;
      this._build(W, avail, m);
    }
    this._paint(m);
  }

  _frame() {
    this.shadowRoot.innerHTML = `<style>${STYLE}</style><ha-card>
      <div class="head"><div class="badge"><ha-icon></ha-icon></div><div class="ht"><div class="title"></div><div class="hl"></div><div class="sub"></div></div>
      <button class="pill" hidden><ha-icon></ha-icon><span></span></button></div><div class="box"><div class="stage"></div></div></ha-card>`;
    this._q("ha-card").addEventListener("click", (ev) => {
      const to = ev.target.closest("[data-to]");
      if (to) {
        this._check(to.parentElement.dataset.sw, to.dataset.to);
        return;
      }
      const el = ev.target.closest("[data-e]");
      if (el && el.dataset.e) this.dispatchEvent(new CustomEvent("hass-more-info", { bubbles: true, composed: true, detail: { entityId: el.dataset.e } }));
    });
  }

  // Show the choice straight away, and go back to the real state if it doesn't take
  _check(room, to) {
    const now = readCheckin(this._hass.states, this._config, room);
    this._pending = this._pending || {};
    if (!now || !now.state || this._pending[room] || now.state === to) return;
    const done = () => {
      clearTimeout(timer);
      delete this._pending[room];
      this._update();
    };
    const timer = setTimeout(done, 5000);
    this._pending[room] = { to, done };
    this._update();
    setCheckin(this._hass, this._config, now.id, to).catch(done);
  }

  _build(W, avail, m) {
    const c = this._config, op = Math.max(0, Math.min(100, Number(c.background_opacity ?? 100)));
    const bg = c.card_background || "var(--ha-card-background, var(--card-background-color, #fff))";
    this._q("ha-card").style.cssText = [
      op < 100 || c.card_background ? `background:color-mix(in srgb, ${bg} ${op}%, transparent)` : "",
      c.card_background ? `--cardbg:${c.card_background}` : "",
      c.glass_background ? "backdrop-filter:blur(16px) saturate(1.4);-webkit-backdrop-filter:blur(16px) saturate(1.4)" : "",
      op < 100 ? "box-shadow:none" : "",
    ].filter(Boolean).join(";");
    const stage = this._q(".stage");
    if (!m.rooms.length) {
      stage.innerHTML = "";
      stage.style.cssText = this._q(".box").style.cssText = "";
      return;
    }
    const switches = m.rooms.some((r) => r.checkin);
    const { k: scale, L } = fit(W, avail, m.floors, c.boiler_in_loft !== false, ROOM_H + (switches ? SWITCH_H : 0));
    stage.style.cssText = `width:${L.W}px;height:${L.H}px;${scale > 1 ? `margin:0;transform-origin:0 0;transform:scale(${W / L.W})` : ""}`;
    this._q(".box").style.height = scale > 1 ? `${Math.ceil((L.H * W) / L.W)}px` : "";
    const at = (x, y, w, h) => `style="left:${x}px;top:${y}px;width:${w}px;height:${h}px"`;
    stage.innerHTML = draw(L)
      + L.cells.map((k) => `<button class="rm" data-rl="${esc(k.r.id)}" data-e="${esc(k.r.id)}" ${at(k.x, k.y, k.w, L.RH)}><div class="rn">${esc(k.r.name)}</div><div class="rt"></div><div class="rd"></div></button>`).join("")
      + L.cells.filter((k) => k.r.checkin).map((k) => `<div class="sw" data-sw="${esc(k.r.id)}" role="group" aria-label="${esc(k.r.name)}" ${at(k.x + 6, k.y + 74, Math.min(k.w - 12, 170), 38)}>${[["in", "mdi:login", "In"], ["out", "mdi:logout", "Out"]].map(([to, ic, label]) =>
        `<button class="${to}" data-to="${to}" aria-label="Check ${to}" title="Check ${to}"><ha-icon icon="${ic}"></ha-icon>${k.w >= 130 ? label : ""}</button>`).join("")}</div>`).join("")
      + `<div class="legend ${L.loft ? "line" : ""}" ${at(L.x0 + 4, L.base + 12, L.loft ? L.x1 - L.x0 - 8 : 120, L.loft ? 20 : 70)}></div><button class="bl" data-e="${esc(m.boiler.id)}" ${at(L.B.x - 108, L.B.y, L.B.w + 108, L.B.h)}><div style="margin-right:${L.B.w}px"><b></b><span></span></div></button>`;
    this._legend = "";
    // return dashes count back from the boiler, so rooms sharing a pipe move as one
    stage.querySelectorAll(".dash.r").forEach((p) => p.style.setProperty("--o", `${(-(p.getTotalLength() % DASH)).toFixed(2)}px`));
  }

  _paint(m) {
    const c = this._config, st = this._hass.states, stage = this._q(".stage");
    const text = (el, t) => el.textContent !== t && (el.textContent = t);
    const icon = (el, i) => el.getAttribute("icon") !== i && el.setAttribute("icon", i);
    const on = m.boiler.state === "on";
    this._q(".head").className = `head t-${m.tone}`;
    icon(this._q(".badge ha-icon"), { heat: "mdi:fire", wait: "mdi:timer-sand", ok: "mdi:radiator", bad: "mdi:alert" }[m.tone]);
    text(this._q(".title"), c.title || "");
    text(this._q(".hl"), m.head);
    text(this._q(".sub"), m.why);

    const pill = this._q(".pill");
    pill.hidden = !c.runtime;
    if (c.runtime) {
      const s = st[c.runtime], v = s ? num(s.state) : null;
      const unit = { h: 60, hr: 60, min: 1, s: 1 / 60, d: 1440 }[(s && s.attributes.unit_of_measurement) || "h"] || 60;
      const mins = Math.round((v || 0) * unit);
      const t = !s ? "Run time not found" : v == null ? "–" : mins < 60 ? `${mins} min` : `${Math.floor(mins / 60)} h ${mins % 60} min`;
      pill.className = `pill ${!s ? "bad" : on ? "on" : ""}`;
      pill.dataset.e = c.runtime;
      icon(pill.querySelector("ha-icon"), on ? "mdi:fire" : "mdi:timer-outline");
      text(pill.querySelector("span"), s && c.runtime_label ? `${c.runtime_label} · ${t}` : t);
    }
    if (!m.rooms.length) return;

    stage.classList.toggle("on", on);
    const by = Object.fromEntries(m.rooms.map((r) => [r.id, r]));
    stage.querySelectorAll("[data-room]").forEach((el) => el.classList.toggle("hot", by[el.dataset.room].hot));
    stage.querySelectorAll("[data-rl]").forEach((el) => {
      const r = by[el.dataset.rl], tgt = r.tgt == null ? "" : `${r.tgt.toFixed(1)}°`;
      const [tone, detail] = { calling: ["heat", tgt ? `Heat to ${tgt}` : "Needs heat"], waiting: ["off", tgt ? `Waiting · ${tgt}` : "Waiting"], ok: ["ok", tgt ? `Target ${tgt}` : "–"], off: ["off", "Off"], offline: ["bad", "Offline"], missing: ["bad", "Not found"] }[r.kind];
      el.className = `rm t-${tone}`;
      text(el.querySelector(".rt"), r.cur == null ? "–" : `${r.cur.toFixed(1)}°`);
      text(el.querySelector(".rd"), detail);
      el.title = `${r.name}: ${detail}`;
    });
    stage.querySelectorAll("[data-shade]").forEach((el) => {
      const k = by[el.dataset.shade].checkin;
      el.classList.toggle("out", !!k && k.state === "out");
    });
    stage.querySelectorAll("[data-sw]").forEach((el) => {
      const k = by[el.dataset.sw].checkin, wait = (this._pending || {})[el.dataset.sw];
      if (wait && k.state === wait.to) {
        wait.done(); // paints again
        return;
      }
      const shown = wait ? wait.to : k.state;
      el.className = `sw ${wait ? "wait" : ""} ${k.state ? "" : "dead"}`;
      el.title = !k.state ? `${k.id} is not available` : `Checked ${k.state} for ${fmtMin((Date.now() - new Date(k.since).getTime()) / 60000)}`;
      el.querySelectorAll("button").forEach((b) => {
        b.classList.toggle("sel", b.dataset.to === shown);
        b.setAttribute("aria-pressed", b.dataset.to === shown);
      });
    });
    text(this._q(".bl b"), { on: "Boiler on", off: "Boiler off", missing: "No boiler" }[m.boiler.state] || "Boiler offline");
    text(this._q(".bl span"), ["on", "off"].includes(m.boiler.state) ? fmtMin(m.boiler.min) : "");
    const temp = (id) => (id ? ` <b>${st[id] && num(st[id].state) != null ? `${num(st[id].state).toFixed(1)}°` : "–"}</b>` : "");
    const legend = `<div><i style="background:var(--hot)"></i>Flow${temp(c.flow_temp)}</div><div><i style="background:var(--ret)"></i>Return${temp(c.return_temp)}</div>`;
    if (legend !== this._legend) this._q(".legend").innerHTML = this._legend = legend;
    this._motion();
  }

  // Stop when off screen, switched off, or the device asks for less motion
  _motion() {
    const stage = this._q(".stage");
    if (!stage || !this._config) return;
    const still = !this._config.animate || this._visible === false || (this._mq && this._mq.matches);
    stage.classList.toggle("still", !!still);
    if (still) return;
    for (const a of stage.getAnimations({ subtree: true })) if (a.animationName === "hh-flow" && a.startTime !== 0) a.startTime = 0;
  }
}

// ---------- visual editor ----------

const row = (name, label, selector) => ({ name, label, selector });
const climates = { entity: { domain: "climate", multiple: true, reorder: true } };
const temperature = { entity: { domain: "sensor", device_class: "temperature" } };
const SCHEMA = [
  row("boiler", "Boiler relay", { entity: { domain: ["switch", "input_boolean"] } }),
  row("upstairs", "Upstairs rooms, left to right", climates),
  row("downstairs", "Downstairs rooms, left to right", climates),
  row("boiler_in_loft", "Boiler is in the loft", { boolean: {} }),
  row("no_demand", "Rooms that don't request heat from the boiler", climates),
  row("runtime", "Boiler run-time sensor (optional)", { entity: { domain: "sensor" } }),
  row("runtime_label", "Text before the run time", { text: {} }),
  row("title", "Title", { text: {} }),
  row("strip_suffix", "Text to remove from the end of names", { text: {} }),
  row("flow_temp", "Boiler flow temperature (optional)", temperature),
  row("return_temp", "Boiler return temperature (optional)", temperature),
  row("fill_page", "Fill the page (use a Panel view)", { boolean: {} }),
  row("animate", "Animate", { boolean: {} }),
  { type: "expandable", name: "", flatten: true, title: "Boiler rules (match your boiler automation)", schema: [
    row("start_delta", "Start below setpoint by", { number: { min: 0, max: 3, step: 0.1, mode: "box", unit_of_measurement: "°C" } }),
    row("stop_delta", "Stop above setpoint by", { number: { min: -1, max: 2, step: 0.1, mode: "box", unit_of_measurement: "°C" } }),
    row("min_off_minutes", "Minimum off time", { number: { min: 0, max: 60, step: 1, mode: "box", unit_of_measurement: "min" } }),
    row("use_hvac_action", "Trust the valve's \"heating\" status", { boolean: {} }),
  ] },
  { type: "expandable", name: "", flatten: true, title: "Background", schema: [
    row("background_opacity", "Background opacity", { number: { min: 0, max: 100, step: 5, mode: "slider", unit_of_measurement: "%" } }),
    row("glass_background", "Frosted glass background", { boolean: {} }),
    row("card_background", "Background colour (optional, e.g. #483d51)", { text: {} }),
  ] },
];

// one check-in picker per room
const checkinSchema = (states, c) => {
  const rooms = findRooms(states, c);
  return { type: "expandable", name: "", flatten: true, title: "Check in / out", schema: [
    ...[...rooms.upstairs, ...rooms.downstairs].map((id) => row(`checkin:${id}`, friendly(states, c, id), { entity: { domain: ["input_boolean", "switch", "input_select", "select"] } })),
    row("checkins_inverted", "\"On\" means checked out", { boolean: {} }),
  ] };
};

class HouseHeatingCardEditor extends HTMLElement {
  setConfig(config) {
    this._config = config || {};
    this._render();
  }
  set hass(hass) {
    this._hass = hass;
    this._render();
  }
  _render() {
    if (!this._hass || !this._config) return;
    if (!this._form) {
      if (!customElements.get("ha-form")) {
        this.textContent = "The form could not be loaded. Refresh the page, or edit this card in YAML.";
        return;
      }
      this.textContent = "";
      this._form = document.createElement("ha-form");
      this._form.computeLabel = (s) => s.label || s.title || s.name;
      this._form.addEventListener("value-changed", (ev) => {
        ev.stopPropagation();
        const out = { ...this._config, ...ev.detail.value }, checkins = { ...(this._config.checkins || {}) };
        for (const k of Object.keys(out)) {
          if (!k.startsWith("checkin:")) continue;
          if (out[k]) checkins[k.slice(8)] = out[k];
          else delete checkins[k.slice(8)];
          delete out[k];
        }
        out.checkins = checkins;
        for (const k of Object.keys(out)) if (k in DEFAULTS && !(k in this._config) && JSON.stringify(out[k]) === JSON.stringify(DEFAULTS[k])) delete out[k];
        this._config = out;
        this.dispatchEvent(new CustomEvent("config-changed", { bubbles: true, composed: true, detail: { config: out } }));
      });
      this.append(this._form);
    }
    const c = { ...DEFAULTS, ...this._config };
    const extra = checkinSchema(this._hass.states, c), key = JSON.stringify(extra);
    if (key !== this._schemaKey) {
      this._schemaKey = key;
      this._form.schema = [...SCHEMA.slice(0, 3), extra, ...SCHEMA.slice(3)];
    }
    this._form.hass = this._hass;
    this._form.data = { ...Object.fromEntries(Object.entries(c.checkins || {}).map(([k, v]) => [`checkin:${k}`, v])), ...c, boiler: findBoiler(this._hass.states, c), ...findRooms(this._hass.states, c) };
  }
}

if (!customElements.get("house-heating-card-editor")) customElements.define("house-heating-card-editor", HouseHeatingCardEditor);
if (!customElements.get("house-heating-card")) customElements.define("house-heating-card", HouseHeatingCard);

window.customCards = window.customCards || [];
window.customCards.push({ type: "house-heating-card", name: "House Heating Card", description: "Animated cutaway of the house, showing which rooms the boiler is heating", preview: true });
console.info(`%c HOUSE-HEATING-CARD %c v${CARD_VERSION} `, "background:#ff8a3d;color:#fff;font-weight:bold", "background:#333;color:#fff");
