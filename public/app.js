// Agent Office front end: pixel office (canvas) + roster + a real terminal per person.
(() => {
  const W = 512, H = 300;
  const canvas = document.getElementById('world');
  const ctx = canvas.getContext('2d');
  ctx.imageSmoothingEnabled = false;
  const tooltip = document.getElementById('tooltip');

  const state = { rooms: [], people: new Map(), mcps: [], mcpStatus: 'loading', selected: null, hover: null, pendingSpawn: 0 };
  const view = new Map(); // id -> { x, y, frame, doneAt, needAt }
  let layout = null;

  // ---------- socket ----------
  let ws;
  function connect() {
    ws = new WebSocket(`ws://${location.host}/ws`);
    ws.onmessage = (e) => onMsg(JSON.parse(e.data));
    ws.onclose = () => setTimeout(connect, 1000);
  }
  const send = (m) => ws && ws.readyState === 1 && ws.send(JSON.stringify(m));

  function onMsg(m) {
    switch (m.t) {
      case 'init':
        state.rooms = m.rooms; state.mcps = m.mcps; state.mcpStatus = m.mcpStatus;
        state.people = new Map(m.people.map((p) => [p.id, p]));
        relayout(); renderRoster(); fillRoomSelect();
        if (state.selected && !state.people.has(state.selected)) select(null);
        break;
      case 'rooms': state.rooms = m.rooms; relayout(); fillRoomSelect(); break;
      case 'mcps': state.mcps = m.mcps; state.mcpStatus = m.status; relayout(); break;
      case 'person': {
        const isNew = !state.people.has(m.person.id);
        const prev = state.people.get(m.person.id);
        state.people.set(m.person.id, m.person);
        const v = view.get(m.person.id);
        if (v && prev && prev.status !== m.person.status) {
          if (m.person.status === 'done') v.doneAt = Date.now();
          if (m.person.status === 'needs') v.needAt = Date.now();
        }
        if (isNew && state.pendingSpawn > 0) { state.pendingSpawn--; select(m.person.id); }
        renderRoster();
        if (state.selected === m.person.id) renderPanel();
        break;
      }
      case 'left':
        state.people.delete(m.id); view.delete(m.id);
        if (state.selected === m.id) select(null);
        renderRoster();
        break;
      case 'error': state.pendingSpawn = Math.max(0, state.pendingSpawn - 1); alert(m.message); break;
      case 'out': if (m.id === state.selected) term.write(m.data); break;
      case 'replay': if (m.id === state.selected) { term.reset(); term.write(m.data); } break;
    }
  }

  // ---------- layout ----------
  function relayout() {
    const rooms = state.rooms;
    const area = { x: 6, y: 6, w: 378, h: 288 };
    const n = Math.max(1, rooms.length);
    const cols = n <= 2 ? n : n <= 4 ? 2 : 3;
    const rows = Math.ceil(n / cols);
    const gap = 6;
    const rw = Math.floor((area.w - gap * (cols - 1)) / cols);
    const rh = Math.floor((area.h - gap * (rows - 1)) / rows);
    const roomRects = rooms.map((r, i) => {
      const x = area.x + (i % cols) * (rw + gap);
      const y = area.y + Math.floor(i / cols) * (rh + gap);
      const needW = 40;
      const desks = [];
      const dcols = Math.min(3, Math.max(1, Math.floor((rw - needW - 10) / 34)));
      const drows = Math.min(2, Math.max(1, Math.floor((rh - 40) / 36)));
      for (let ry = 0; ry < drows; ry++) for (let cx = 0; cx < dcols; cx++) desks.push({ x: x + 10 + cx * 34, y: y + 26 + ry * 38 });
      const need = { x: x + rw - needW - 2, y: y + 20, w: needW, h: rh - 24 };
      return { room: r, x, y, w: rw, h: rh, desks, need };
    });
    const done = { x: 390, y: 6, w: 46, h: 288 };
    const lib = { x: 442, y: 6, w: 64, h: 288, books: [] };
    // Books: one shelf section per AI.
    let by = lib.y + 22;
    for (const brain of ['claude', 'codex']) {
      const list = state.mcps.filter((m) => m.brain === brain);
      lib.books.push({ header: brain === 'claude' ? 'CLAUDE' : 'CHATGPT', y: by, brain });
      by += 10;
      const perRow = 9;
      const rowsNeeded = Math.max(1, Math.ceil(list.length / perRow));
      list.forEach((m, i) => {
        lib.books.push({ mcp: m, x: lib.x + 5 + (i % perRow) * 6, y: by + Math.floor(i / perRow) * 20, w: 5, h: 15 });
      });
      by += rowsNeeded * 20 + 8;
    }
    layout = { rooms: roomRects, done, lib };
  }

  function targetFor(p) {
    const rr = layout.rooms.find((r) => r.room.id === p.roomId) || layout.rooms[0];
    if (!rr) return { x: 200, y: 150, sit: false };
    const all = [...state.people.values()];
    if (p.status === 'done') {
      const q = all.filter((x) => x.status === 'done').sort((a, b) => (view.get(a.id)?.doneAt || 0) - (view.get(b.id)?.doneAt || 0));
      const i = q.findIndex((x) => x.id === p.id);
      const col = Math.floor(i / 12);
      return { x: layout.done.x + 14 + col * 18, y: layout.done.y + 38 + (i % 12) * 21, sit: false };
    }
    if (p.status === 'needs') {
      const q = all.filter((x) => x.status === 'needs' && x.roomId === p.roomId).sort((a, b) => (view.get(a.id)?.needAt || 0) - (view.get(b.id)?.needAt || 0));
      const i = q.findIndex((x) => x.id === p.id);
      const perCol = Math.max(1, Math.floor((rr.need.h - 24) / 20));
      return { x: rr.need.x + 12 + Math.floor(i / perCol) * 16, y: rr.need.y + 38 + (i % perCol) * 20, sit: false };
    }
    const q = all.filter((x) => x.roomId === p.roomId && (x.status === 'working' || x.status === 'idle')).sort((a, b) => a.createdAt - b.createdAt);
    const i = q.findIndex((x) => x.id === p.id);
    const d = rr.desks[i];
    if (d) return { x: d.x + 11, y: d.y + 15, sit: true, desk: d };
    return { x: rr.x + 20 + (i % 6) * 12, y: rr.y + rr.h - 8, sit: false };
  }

  // ---------- pixel art ----------
  const SKIN = ['#f1c7a3', '#d9a07a', '#a86b4a', '#6e4630'];
  function hash(s) { let h = 0; for (const c of s) h = (h * 31 + c.charCodeAt(0)) | 0; return Math.abs(h); }
  function shade(hex, amt) {
    const n = parseInt(hex.slice(1), 16);
    const f = (v) => Math.max(0, Math.min(255, Math.round(v + amt * 255)));
    return '#' + [f(n >> 16), f((n >> 8) & 255), f(n & 255)].map((v) => v.toString(16).padStart(2, '0')).join('');
  }
  function mix(a, b, t) {
    const pa = parseInt(a.slice(1), 16), pb = parseInt(b.slice(1), 16);
    const ch = (sh) => Math.round(((pa >> sh) & 255) * (1 - t) + ((pb >> sh) & 255) * t);
    return '#' + [16, 8, 0].map((sh) => ch(sh).toString(16).padStart(2, '0')).join('');
  }
  function px(x, y, w, h, c) { ctx.fillStyle = c; ctx.fillRect(Math.round(x), Math.round(y), w, h); }

  const BODY = [
    '...hhhh...',
    '..hhhhhh..',
    '.hhhhhhhh.',
    '.hssssssh.',
    '.sesssses.',
    '.ssssssss.',
    '..ssmmss..',
    '...ssss...',
    '.cccccccc.',
    'sccccccccs',
    's.cccccc.s',
    '..cccccc..',
    '..pppppp..',
    '..pp..pp..',
    '..bb..bb..',
  ];
  const WALK_A = ['.pp....pp.', '.bb....bb.'];
  const WALK_B = ['...pppp...', '...bbbb...'];
  const TYPE_A = ['.cccccccc.', 'ss.cccc.ss'];

  function drawSprite(p, x, y, opts) {
    const room = state.rooms.find((r) => r.id === p.roomId);
    const shirt = room?.color || '#888';
    const pal = {
      h: p.hair, s: SKIN[hash(p.id) % SKIN.length], e: '#1b1830', m: '#c0605a',
      c: shirt, p: '#2c2a4a', b: '#111',
    };
    const rows = BODY.slice();
    if (opts.walking) { const f = opts.frame ? WALK_A : WALK_B; rows[13] = f[0]; rows[14] = f[1]; }
    if (opts.typing && opts.frame) { rows[9] = TYPE_A[0]; rows[10] = TYPE_A[1]; }
    const ox = x - 5, oy = y - 15;
    rows.forEach((row, ry) => { for (let rx = 0; rx < row.length; rx++) { const k = row[rx]; if (k !== '.' && pal[k]) px(ox + rx, oy + ry, 1, 1, pal[k]); } });
    // Shirt shading.
    px(ox + 2, oy + 11, 6, 1, shade(shirt, -0.15));
    // Hat = which AI this person is.
    if (p.brain === 'codex') {
      px(ox + 2, oy + 0, 6, 1, '#111'); px(ox + 1, oy + 1, 8, 1, '#111'); px(ox + 1, oy + 2, 11, 1, '#111');
      px(ox + 4, oy + 1, 2, 1, '#10a37f'); px(ox + 3, oy + 0, 1, 1, '#f4efe1');
    } else {
      px(ox + 4, oy - 1, 2, 1, '#f4efe1');
      px(ox + 3, oy + 0, 4, 1, '#d97757'); px(ox + 2, oy + 1, 6, 1, '#d97757'); px(ox + 1, oy + 2, 8, 1, '#b85f43');
      px(ox + 4, oy + 1, 1, 1, '#fff3d6'); px(ox + 5, oy + 0, 1, 1, '#fff3d6');
    }
  }

  function drawDesk(d, active, glow, t) {
    // Desk top + front.
    px(d.x, d.y + 10, 22, 3, '#a8703f'); px(d.x, d.y + 13, 22, 6, '#7a4d2a'); px(d.x + 1, d.y + 19, 2, 4, '#5a3820'); px(d.x + 19, d.y + 19, 2, 4, '#5a3820');
    // Monitor.
    px(d.x + 13, d.y + 2, 8, 7, '#2a2a3a'); px(d.x + 16, d.y + 9, 2, 1, '#2a2a3a');
    const on = active ? (Math.floor(t / 300) % 2 ? glow : shade(glow, 0.15)) : '#3c3c55';
    px(d.x + 14, d.y + 3, 6, 5, on);
    if (active) { px(d.x + 15, d.y + 4, 3, 1, '#fff'); px(d.x + 15, d.y + 6, 2, 1, '#fff'); }
    // Mug.
    px(d.x + 3, d.y + 7, 3, 3, '#f4efe1'); px(d.x + 6, d.y + 8, 1, 1, '#f4efe1');
  }

  function text(str, x, y, color, size = 8, align = 'left') {
    ctx.font = `${size}px "Press Start 2P"`;
    ctx.textAlign = align; ctx.textBaseline = 'top';
    ctx.fillStyle = '#000'; ctx.fillText(str, x + 1, y + 1);
    ctx.fillStyle = color; ctx.fillText(str, x, y);
  }

  function bubble(x, y, kind, t) {
    const bob = Math.round(Math.sin(t / 180) * 1.5);
    const by = y - 28 + bob;
    if (kind === 'needs') {
      px(x - 5, by, 11, 10, '#000'); px(x - 4, by + 1, 9, 8, '#ff6b6b'); px(x - 1, by + 10, 3, 2, '#000');
      px(x, by + 2, 1, 4, '#fff'); px(x, by + 7, 1, 1, '#fff');
    } else if (kind === 'done') {
      px(x - 5, by, 11, 10, '#000'); px(x - 4, by + 1, 9, 8, '#7bd389');
      [[-2, 5], [-1, 6], [0, 7], [1, 6], [2, 5], [3, 4]].forEach(([dx, dy]) => px(x + dx, by + dy - 1, 1, 1, '#1b1830'));
    } else if (kind === 'working') {
      const n = Math.floor(t / 350) % 4;
      for (let i = 0; i < n; i++) px(x - 3 + i * 3, y - 21, 2, 2, '#f4efe1');
    }
  }

  // ---------- draw ----------
  let last = performance.now();
  function frame(t) {
    const dt = Math.min(0.05, (t - last) / 1000); last = t;
    if (!layout) relayout();
    px(0, 0, W, H, '#120f22');

    // Rooms.
    for (const rr of layout.rooms) {
      const c = rr.room.color;
      for (let ty = rr.y + 16; ty < rr.y + rr.h; ty += 8) for (let tx = rr.x; tx < rr.x + rr.w; tx += 8) {
        px(tx, ty, Math.min(8, rr.x + rr.w - tx), Math.min(8, rr.y + rr.h - ty), ((tx + ty) / 8) % 2 ? mix(c, '#1b1830', 0.78) : mix(c, '#1b1830', 0.72));
      }
      px(rr.x, rr.y, rr.w, 16, mix(c, '#1b1830', 0.25)); px(rr.x, rr.y + 14, rr.w, 2, mix(c, '#000000', 0.5));
      text(rr.room.name.toUpperCase().slice(0, Math.floor((rr.w - 8) / 8)), rr.x + 4, rr.y + 4, '#fff');
      // Need-you rug + sign.
      const nd = rr.need;
      px(nd.x, nd.y + 18, nd.w, nd.h - 18, '#5c1a26'); px(nd.x + 2, nd.y + 20, nd.w - 4, nd.h - 22, '#7a2433');
      for (let yy = nd.y + 24; yy < nd.y + nd.h - 4; yy += 6) px(nd.x + 4, yy, nd.w - 8, 1, '#8f2d3e');
      px(nd.x + 1, nd.y, nd.w - 2, 17, '#000'); px(nd.x + 2, nd.y + 1, nd.w - 4, 15, '#ff6b6b');
      text('NEED', nd.x + nd.w / 2, nd.y + 2, '#1b1830', 6, 'center');
      text('YOU', nd.x + nd.w / 2, nd.y + 9, '#1b1830', 6, 'center');
      // Desks.
      const occupied = new Set();
      for (const p of state.people.values()) {
        const v = view.get(p.id); const tg = v?.target;
        if (tg?.desk && v.arrived) occupied.add(tg.desk);
      }
      for (const d of rr.desks) if (!occupied.has(d)) drawDesk(d, false, c, t);
    }

    // Done lane.
    const dn = layout.done;
    px(dn.x, dn.y, dn.w, dn.h, '#1f5135'); px(dn.x + 3, dn.y + 18, dn.w - 6, dn.h - 21, '#2a6b46');
    for (let yy = dn.y + 24; yy < dn.y + dn.h - 4; yy += 21) px(dn.x + 6, yy + 16, dn.w - 12, 1, '#3f8a5d');
    px(dn.x, dn.y, dn.w, 16, '#7bd389'); text('DONE', dn.x + dn.w / 2, dn.y + 4, '#1b1830', 8, 'center');

    // Library.
    const lb = layout.lib;
    px(lb.x, lb.y, lb.w, lb.h, '#3b2416'); px(lb.x + 2, lb.y + 18, lb.w - 4, lb.h - 20, '#24150c');
    px(lb.x, lb.y, lb.w, 16, '#a8703f'); text('LIBRARY', lb.x + lb.w / 2, lb.y + 5, '#fff3d6', 6, 'center');
    for (const b of lb.books) {
      if (b.header) { text(b.header, lb.x + lb.w / 2, b.y, b.brain === 'codex' ? '#7fe0c2' : '#f0a585', 5, 'center'); continue; }
      const col = `hsl(${hash(b.mcp.name) % 360} 55% ${b.mcp.state === 'connected' ? 55 : 30}%)`;
      px(b.x, b.y, b.w, b.h, col); px(b.x, b.y, 1, b.h, shade('#000000', 0.15)); px(b.x + 1, b.y + 3, b.w - 2, 1, 'rgba(255,255,255,.55)');
      if (b.mcp.state !== 'connected') px(b.x + 1, b.y + 8, 3, 3, '#ffd166');
      px(b.x - 1, b.y + b.h, b.w + 2, 2, '#7a4d2a');
      if (state.hover?.book === b) { ctx.strokeStyle = '#ffd166'; ctx.lineWidth = 1; ctx.strokeRect(b.x - 0.5, b.y - 0.5, b.w + 1, b.h + 1); }
    }
    if (state.mcpStatus === 'loading') text('LOADING…', lb.x + lb.w / 2, lb.y + lb.h - 14, '#a59ec4', 5, 'center');

    // People (sorted by y so nearer ones draw on top).
    const list = [...state.people.values()].map((p) => {
      let v = view.get(p.id);
      const tg = targetFor(p);
      if (!v) {
        const rr = layout.rooms.find((r) => r.room.id === p.roomId) || layout.rooms[0];
        v = { x: rr ? rr.x + rr.w / 2 : 200, y: rr ? rr.y + rr.h - 4 : 280, frame: 0, ft: 0, doneAt: Date.now(), needAt: Date.now() };
        view.set(p.id, v);
      }
      v.target = tg;
      const dx = tg.x - v.x, dy = tg.y - v.y, dist = Math.hypot(dx, dy);
      const speed = 75;
      if (dist > 1) { const s = Math.min(dist, speed * dt); v.x += (dx / dist) * s; v.y += (dy / dist) * s; v.arrived = false; }
      else { v.x = tg.x; v.y = tg.y; v.arrived = true; }
      v.ft += dt; if (v.ft > 0.16) { v.ft = 0; v.frame ^= 1; }
      return { p, v };
    }).sort((a, b) => a.v.y - b.v.y);

    for (const { p, v } of list) {
      const sitting = v.arrived && v.target.sit;
      drawSprite(p, v.x, v.y, { walking: !v.arrived, typing: sitting && p.status === 'working', frame: v.frame });
      if (sitting) drawDesk(v.target.desk, p.status === 'working', state.rooms.find((r) => r.id === p.roomId)?.color || '#4f8cff', t);
      bubble(v.x, v.y + (sitting ? 4 : 0), p.status, t);
      if (state.selected === p.id || state.hover?.person === p.id) {
        const a = Math.round(Math.sin(t / 150) * 2);
        const ay = v.y - (p.status === 'needs' || p.status === 'done' ? 42 : 30) + a;
        px(v.x - 3, ay, 7, 2, '#ffd166'); px(v.x - 2, ay + 2, 5, 1, '#ffd166'); px(v.x - 1, ay + 3, 3, 1, '#ffd166'); px(v.x, ay + 4, 1, 1, '#ffd166');
        text(p.name, v.x, v.y + 3, '#fff', 5, 'center');
      }
    }

    requestAnimationFrame(frame);
  }

  // ---------- input on the canvas ----------
  function worldPos(e) {
    const r = canvas.getBoundingClientRect();
    return { x: ((e.clientX - r.left) / r.width) * W, y: ((e.clientY - r.top) / r.height) * H, sx: e.clientX - r.left, sy: e.clientY - r.top };
  }
  function hit(pt) {
    let best = null;
    for (const p of state.people.values()) {
      const v = view.get(p.id); if (!v) continue;
      if (pt.x >= v.x - 7 && pt.x <= v.x + 7 && pt.y >= v.y - 18 && pt.y <= v.y + 2) best = { person: p.id };
    }
    if (best) return best;
    for (const b of layout?.lib.books || []) if (b.mcp && pt.x >= b.x - 1 && pt.x <= b.x + b.w && pt.y >= b.y && pt.y <= b.y + b.h) return { book: b };
    return null;
  }
  canvas.addEventListener('mousemove', (e) => {
    const pt = worldPos(e);
    state.hover = hit(pt);
    if (!state.hover) { tooltip.hidden = true; canvas.style.cursor = 'default'; return; }
    canvas.style.cursor = 'pointer';
    let html = '';
    if (state.hover.person) {
      const p = state.people.get(state.hover.person);
      html = `${esc(p.name)} · ${p.brainLabel} · ${esc(roomName(p.roomId))}<br>${esc(statusText(p))}`;
    } else {
      const m = state.hover.book.mcp;
      html = `${esc(m.name)} <span style="color:#a59ec4">(${esc(m.source)})</span><br>${m.state === 'connected' ? 'Connected' : esc(m.label)}`;
    }
    tooltip.innerHTML = html; tooltip.hidden = false;
    const stage = document.getElementById('stage').getBoundingClientRect();
    const cr = canvas.getBoundingClientRect();
    tooltip.style.left = Math.min(cr.left - stage.left + pt.sx + 14, stage.width - 260) + 'px';
    tooltip.style.top = cr.top - stage.top + pt.sy + 14 + 'px';
  });
  canvas.addEventListener('mouseleave', () => { state.hover = null; tooltip.hidden = true; });
  canvas.addEventListener('click', (e) => {
    const h = hit(worldPos(e));
    if (h?.person) select(h.person);
    else if (h?.book) openBook(h.book.mcp);
  });

  // ---------- roster + panel ----------
  const esc = (s) => String(s ?? '').replace(/[&<>"]/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' }[c]));
  const roomName = (id) => state.rooms.find((r) => r.id === id)?.name || '?';
  function statusText(p) {
    if (p.status === 'needs') return `Needs you: ${p.needText || ''}`;
    if (p.status === 'done') return 'Done! Click me.';
    if (p.status === 'idle') return 'Waiting at desk';
    return p.activity || 'Working…';
  }
  const STATUS_LABEL = { working: 'WORKING', needs: 'NEEDS YOU', done: 'DONE', idle: 'AT DESK' };

  function renderRoster() {
    const el = document.getElementById('roster');
    const people = [...state.people.values()].sort((a, b) => a.createdAt - b.createdAt);
    if (!people.length) { el.innerHTML = '<div class="card" style="--c:#555;cursor:default"><div class="act">No one here yet. Hit + NEW AGENT to hire someone.</div></div>'; return; }
    el.innerHTML = people.map((p) => {
      const room = state.rooms.find((r) => r.id === p.roomId);
      return `<div class="card ${state.selected === p.id ? 'sel' : ''}" data-id="${p.id}" style="--c:${room?.color || '#888'}">
        <div class="top"><span>${esc(p.name)}</span><span><span class="chip brain-${p.brain}">${p.brainLabel.toUpperCase()}</span> <span class="chip ${p.status}">${STATUS_LABEL[p.status] || p.status}</span></span></div>
        <div class="act">${esc(roomName(p.roomId))} · ${esc(statusText(p))}</div></div>`;
    }).join('');
    el.querySelectorAll('.card[data-id]').forEach((c) => c.addEventListener('click', () => select(c.dataset.id)));
  }

  const panelEmpty = document.getElementById('panelEmpty');
  const panelBody = document.getElementById('panelBody');
  function select(id) {
    state.selected = id;
    panelEmpty.hidden = !!id; panelBody.hidden = !id;
    renderRoster();
    if (!id) return;
    renderPanel();
    term.reset();
    send({ t: 'replay', id });
    requestAnimationFrame(() => { fitTerm(); term.focus(); });
  }
  function renderPanel() {
    const p = state.people.get(state.selected); if (!p) return;
    document.getElementById('pName').textContent = p.name;
    document.getElementById('pMeta').innerHTML = `<span class="chip brain-${p.brain}">${p.brainLabel.toUpperCase()}</span> ${esc(roomName(p.roomId))} room${p.task ? ' · ' + esc(p.task.slice(0, 80)) : ''}`;
    document.getElementById('pActivity').textContent = p.status === 'working' ? p.activity || 'Working…' : '';
    const chat = document.getElementById('chat');
    chat.hidden = p.status !== 'done';
    document.getElementById('chatText').textContent = p.summary || '';
    const needs = document.getElementById('needsBox');
    needs.hidden = p.status !== 'needs';
    needs.textContent = `${p.name} needs you: ${p.needText || 'see terminal'}`;
    document.getElementById('backBtn').hidden = p.status !== 'done';
  }
  document.getElementById('backBtn').addEventListener('click', () => state.selected && send({ t: 'backToWork', id: state.selected }));
  document.getElementById('fireBtn').addEventListener('click', () => {
    const p = state.people.get(state.selected);
    if (p && confirm(`Send ${p.name} home? This closes their terminal.`)) send({ t: 'kill', id: p.id });
  });

  // ---------- terminal ----------
  const term = new Terminal({
    fontFamily: 'Menlo, Monaco, monospace', fontSize: 13, cursorBlink: true, allowProposedApi: true,
    theme: { background: '#0d0b18', foreground: '#f4efe1', cursor: '#ffd166', selectionBackground: '#3a3360' },
  });
  const fit = new FitAddon.FitAddon();
  term.loadAddon(fit);
  term.open(document.getElementById('term'));
  term.onData((d) => state.selected && send({ t: 'input', id: state.selected, data: d }));
  function fitTerm() {
    if (!state.selected) return;
    try { fit.fit(); send({ t: 'resize', id: state.selected, cols: term.cols, rows: term.rows }); } catch {}
  }
  new ResizeObserver(() => fitTerm()).observe(document.getElementById('term'));

  // ---------- dialogs ----------
  function fillRoomSelect() {
    document.getElementById('roomSelect').innerHTML = state.rooms.map((r) => `<option value="${r.id}">${esc(r.name)}</option>`).join('');
  }
  const agentDlg = document.getElementById('agentDlg');
  document.getElementById('newAgentBtn').addEventListener('click', () => { document.getElementById('agentForm').reset(); agentDlg.showModal(); });
  agentDlg.addEventListener('close', () => {
    if (agentDlg.returnValue !== 'ok') return;
    const f = new FormData(document.getElementById('agentForm'));
    state.pendingSpawn++;
    send({ t: 'spawn', roomId: f.get('roomId'), name: f.get('name'), task: f.get('task'), brain: f.get('brain') });
  });
  const roomDlg = document.getElementById('roomDlg');
  document.getElementById('newRoomBtn').addEventListener('click', () => { document.getElementById('roomForm').reset(); roomDlg.showModal(); });
  roomDlg.addEventListener('close', () => {
    if (roomDlg.returnValue !== 'ok') return;
    const f = new FormData(document.getElementById('roomForm'));
    send({ t: 'addRoom', name: f.get('name'), color: f.get('color'), cwd: f.get('cwd'), prompt: f.get('prompt') });
  });
  function openBook(m) {
    document.getElementById('bookTitle').textContent = m.name.toUpperCase();
    document.getElementById('bookBody').innerHTML =
      `<b>Shelf:</b> ${m.brain === 'codex' ? 'ChatGPT' : 'Claude'} (${esc(m.source)})<br><b>Status:</b> ${m.state === 'connected' ? 'Connected' : esc(m.label)}<br><b>Where:</b> <span style="word-break:break-all">${esc(m.target)}</span>` +
      (m.state !== 'connected' ? '<br><br>To log in, hire an agent and run <b>/mcp</b> in their terminal.' : '');
    document.getElementById('bookDlg').showModal();
  }

  function sizeCanvas() {
    const stage = document.getElementById('stage');
    const office = document.querySelector('.office');
    const availW = stage.clientWidth - 8;
    const availH = Math.max(240, office.clientHeight - 200);
    const scale = Math.max(1, Math.min(availW / W, availH / H));
    canvas.style.width = Math.floor(W * scale) + 'px';
    canvas.style.height = Math.floor(H * scale) + 'px';
  }
  window.addEventListener('resize', sizeCanvas);
  sizeCanvas();

  document.fonts.load('8px "Press Start 2P"').finally(() => { connect(); requestAnimationFrame(frame); });
})();
