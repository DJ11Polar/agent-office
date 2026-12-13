// Agent Office webview: a cozy pixel office. Everything here is drawn in code,
// pixel by pixel, on a 512x300 canvas that is scaled up crisply.
(() => {
  const vscode = acquireVsCodeApi();
  // Two shapes: the classic 512x300 2x2 office, or a long 760x200 strip when the
  // pane is wide and short (all rooms in one row), so nothing gets squished.
  let W = 512, H = 300, wide = false;
  const canvas = document.getElementById('world');
  const ctx = canvas.getContext('2d');
  ctx.imageSmoothingEnabled = false;
  const tooltip = document.getElementById('tooltip');

  const state = { rooms: [], people: new Map(), mcps: [], mcpStatus: 'loading', books: [], secrets: [], libStatus: 'loading', selected: null, hover: null };
  const view = new Map(); // id -> on-screen position + animation state
  const hearts = []; // floating hearts
  let layout = null;

  // ---------- offices ----------
  // The extension sends every office, person, book and secret; the canvas shows one
  // office at a time (state.* holds that office's slice) or the whole city.
  const world = { offices: [], people: new Map(), books: [], secrets: [] };
  const saved0 = vscode.getState() || {};
  state.officeId = saved0.officeId || 'hq';
  state.mode = saved0.mode === 'city' ? 'city' : 'office';
  state.journal = [];
  const leaving = new Map(); // id -> person walking out the door of this office
  const travelers = []; // people walking between buildings (city view)
  let anim = null; // { kind: 'in' | 'out', officeId, t0 }
  const remember = (patch) => { try { vscode.setState({ ...(vscode.getState() || {}), ...patch }); } catch {} };

  const THEMES = {
    monument: { bg: '#241b38', tint: '#ffd27a', amt: 0.25, wall: 'columns', floor: 'marble', plant: 'torch', frame: '#ffd27a', label: "THE MONUMENT" },
    sherwood: { bg: '#18261a', tint: '#4f8a3c', amt: 0.45, wall: 'logs', floor: 'wood', plant: 'tree', frame: '#a8744e' },
    home: { bg: '#2b2030', tint: '#ffb3a7', amt: 0.25, wall: 'flowers', floor: 'carpet', plant: 'plant', frame: '#ffb3a7' },
    toybox: { bg: '#2a1d3a', tint: '#ff9fd0', amt: 0.3, wall: 'dots', floor: 'checker', plant: 'teddy', frame: '#ff9fd0' },
    cafe: { bg: '#261a14', tint: '#c58b5a', amt: 0.45, wall: 'bricks', floor: 'tile', plant: 'plant', frame: '#e0a86e' },
    neon: { bg: '#100a20', tint: '#b14dff', amt: 0.5, wall: 'neon', floor: 'dark', plant: 'lamp', frame: '#ff4fd8' },
    lab: { bg: '#14252a', tint: '#7fe0d6', amt: 0.4, wall: 'plain', floor: 'tile', plant: 'cactus', frame: '#7fe0d6' },
    terminal: { bg: '#0a130c', tint: '#2ecc71', amt: 0.6, wall: 'ticker', floor: 'dark', plant: 'lamp', frame: '#2ecc71' },
    blueprint: { bg: '#12223d', tint: '#5b8fd6', amt: 0.5, wall: 'grid', floor: 'grid', plant: 'plant', frame: '#8fb8ff' },
  };
  const curOffice = () => world.offices.find((o) => o.id === state.officeId) || world.offices.find((o) => o.id === 'hq') || world.offices[0];
  const theme = () => THEMES[curOffice()?.style] || THEMES.blueprint;
  const officeName = (id) => world.offices.find((o) => o.id === id)?.name || 'Monument';

  function applyOffice() {
    const o = curOffice();
    if (!o) return;
    state.officeId = o.id;
    state.rooms = o.rooms || [];
    const hq = o.id === 'hq';
    state.people = new Map([...world.people].filter(([, p]) => state.mode === 'city' || p.officeId === o.id));
    for (const id of [...view.keys()]) if (!state.people.has(id) && !leaving.has(id)) view.delete(id);
    const inOffice = (b) => hq || (b.offices || [b.officeId]).includes(o.id);
    state.books = world.books.filter((b) => b.kind !== 'JOURNAL' && inOffice(b));
    state.journal = world.books.filter((b) => b.kind === 'JOURNAL' && inOffice(b)).sort((a, b) => b.name.localeCompare(a.name) || b.mtime - a.mtime);
    state.secrets = world.secrets.filter((x) => hq || x.officeId === o.id);
    const th = THEMES[o.style] || THEMES.blueprint;
    document.body.dataset.style = o.style;
    document.documentElement.style.setProperty('--frame', th.frame);
    document.getElementById('officeTitle').textContent = state.mode === 'city' ? 'AGENT CITY' : o.name.toUpperCase();
    document.getElementById('cityBtn').textContent = state.mode === 'city' ? '▣ OFFICE' : '▦ CITY';
    document.getElementById('roomBtn').hidden = state.mode === 'city' || hq;
    document.getElementById('editBtn').hidden = state.mode === 'city';
    document.getElementById('officeBtn').hidden = state.mode !== 'city';
  }
  // Someone's work moved to another office: walk out this door / in the other one.
  function onOfficeChange(prev, now) {
    travelers.push({ id: now.id, p: now, from: prev.officeId, to: now.officeId, t0: performance.now() });
    if (state.mode !== 'office' || !layout?.door) return;
    if (prev.officeId === state.officeId) leaving.set(now.id, prev);
    if (now.officeId === state.officeId) {
      const v = view.get(now.id);
      view.set(now.id, { ...(v || {}), x: layout.door.x, y: layout.door.y, frame: 0, ft: 0, queuedAt: Date.now(), blinkAt: performance.now() + 2000, celebrated: true });
    }
  }

  const send = (m) => vscode.postMessage(m);

  window.addEventListener('message', (e) => {
    const m = e.data;
    switch (m.t) {
      case 'state':
        world.offices = m.offices || []; state.mcps = m.mcps; state.mcpStatus = m.mcpStatus;
        world.books = m.books || []; world.secrets = m.secrets || []; state.libStatus = m.libStatus;
        state.presets = m.presets || state.presets || [];
        world.people = new Map(m.people.filter((p) => !goneIds?.has(p.id)).map((p) => [p.id, p]));
        applyOffice();
        relayout(); renderRoster(); fillRooms(); renderDetail(); renderLibrary(); renderChips(); renderTodo();
        if (annDlg.open) renderAnnounce();
        break;
      case 'todos': world.todos = m.all || {}; renderTodo(); if (ansDlg.open) renderAnswer(); break;
      case 'imageSaved': {
        const shot = pendingImg.get(m.reqId); pendingImg.delete(m.reqId);
        if (shot) { shot.path = m.path || null; shot.error = m.error || ''; shot.redraw?.(); }
        break;
      }
      case 'poof': poofPerson(m.id); break;
      case 'commands':
        cmdCache.set(m.id, m.list || []);
        if (cmdState.open && m.id === ansId) renderCmds();
        break;
      case 'bookText':
        if (dlgItem?.item.id === m.id) {
          const pre = document.querySelector('#bookBody .book-text');
          if (pre) pre.textContent = (m.text || '(empty book)') + (m.truncated ? '\n\n… open it in the editor to read the rest.' : '');
        }
        break;
      case 'secretValues':
        if (dlgItem?.item.id === m.id) { dlgItem.values = m.entries; renderEnvTable(); }
        break;
      case 'person': {
        if (goneIds?.has(m.person.id)) break;
        const prev = world.people.get(m.person.id);
        world.people.set(m.person.id, m.person);
        if (prev && prev.officeId !== m.person.officeId) onOfficeChange(prev, m.person);
        applyOffice();
        const v = view.get(m.person.id);
        if (v && prev && prev.status !== m.person.status) {
          v.queuedAt = Date.now();
          if (m.person.status === 'done') v.celebrated = false;
        }
        if (m.justHired) select(m.person.id);
        renderRoster(); renderDetail(); renderChips();
        if (ansId === m.person.id && ansDlg.open) renderAnswer();
        if (annDlg.open) renderAnnounce();
        break;
      }
      case 'left':
        poofPerson(m.id);
        world.people.delete(m.id); state.people.delete(m.id); view.delete(m.id); leaving.delete(m.id);
        if (state.selected === m.id) state.selected = null;
        renderRoster(); renderDetail();
        break;
      case 'peekEmpty':
        if (ansId === m.id && ansDlg.open && !String(world.people.get(m.id)?.summary || '').trim())
          document.getElementById('ansBody').innerHTML = '<p class="muted">No recent message found. Use BIG TERMINAL to scroll back, or just send new instructions below.</p>';
        break;
      case 'live':
        live.set(m.id, { text: m.text, steps: m.steps || [] });
        if (ansId === m.id && ansDlg.open) renderAnswer();
        break;
      case 'openPerson': if (world.people.has(m.id)) jumpTo(m.id); break;
      case 'select': select(m.id); break;
      case 'openHire': openHire(); break;
      case 'folder': { const el = document.getElementById(folderTarget || 'cwdInput'); if (el) { el.value = m.path; el.dispatchEvent(new Event('input', { bubbles: true })); } break; }
    }
  });

  // ---------- color helpers ----------
  const OUT = '#3b2747';
  function hexToRgb(h) { const n = parseInt(h.slice(1), 16); return [n >> 16, (n >> 8) & 255, n & 255]; }
  function mix(a, b, t) {
    const A = hexToRgb(a), B = hexToRgb(b);
    return '#' + A.map((v, i) => Math.round(v * (1 - t) + B[i] * t).toString(16).padStart(2, '0')).join('');
  }
  function hash(s) { let h = 7; for (const c of String(s)) h = (h * 31 + c.charCodeAt(0)) | 0; return Math.abs(h); }
  function px(x, y, w, h, c) { ctx.fillStyle = c; ctx.fillRect(Math.round(x), Math.round(y), w, h); }
  function rrect(x, y, w, h, c, outline) {
    x = Math.round(x); y = Math.round(y);
    if (outline) { px(x + 1, y - 1, w - 2, 1, outline); px(x + 1, y + h, w - 2, 1, outline); px(x - 1, y + 1, 1, h - 2, outline); px(x + w, y + 1, 1, h - 2, outline); px(x, y, 1, 1, outline); px(x + w - 1, y, 1, 1, outline); px(x, y + h - 1, 1, 1, outline); px(x + w - 1, y + h - 1, 1, 1, outline); }
    px(x + 1, y, w - 2, h, c); px(x, y + 1, w, h - 2, c);
  }
  function text(str, x, y, color, size = 8, align = 'left', shadow = OUT) {
    ctx.font = `${size}px "Press Start 2P"`;
    ctx.textAlign = align; ctx.textBaseline = 'top';
    if (shadow) { ctx.fillStyle = shadow; ctx.fillText(str, x + 1, y + 1); }
    ctx.fillStyle = color; ctx.fillText(str, x, y);
  }
  const HEART = ['.x.x.', 'xxxxx', 'xxxxx', '.xxx.', '..x..'];
  function heart(x, y, c = '#ff6f9c') { HEART.forEach((r, ry) => { for (let rx = 0; rx < 5; rx++) if (r[rx] === 'x') px(x + rx, y + ry, 1, 1, c); }); }

  // ---------- layout ----------
  function relayout() {
    const rooms = state.rooms;
    const libX = W - 6 - 62, doneX = libX - 6 - 50;
    const area = { x: 6, y: 6, w: doneX - 12, h: H - 12 };
    const n = Math.max(1, rooms.length);
    const cols = wide ? (n <= 4 ? n : Math.ceil(n / 2)) : n <= 2 ? n : n <= 4 ? 2 : 3;
    const rows = Math.ceil(n / cols);
    const gap = 6;
    const rw = Math.floor((area.w - gap * (cols - 1)) / cols);
    const rh = Math.floor((area.h - gap * (rows - 1)) / rows);
    const roomRects = rooms.map((r, i) => {
      const x = area.x + (i % cols) * (rw + gap);
      const y = area.y + Math.floor(i / cols) * (rh + gap);
      const needW = 38;
      const deskArea = { x: x + 6, y: y + 28, w: rw - needW - 14, h: rh - 34 };
      const dcols = Math.min(3, Math.max(1, Math.floor((deskArea.w - 6) / 38)));
      const drows = Math.min(2, Math.max(1, Math.floor(deskArea.h / 40)));
      const desks = [];
      // The Monument's plaza has a statue instead of desks: people gather around it.
      // Front row = boss desks (the terminals you talk to); the rest = worker desks for their sub-agents.
      if (curOffice()?.id !== 'hq') for (let ry = 0; ry < drows; ry++) for (let cx = 0; cx < dcols; cx++) desks.push({ x: deskArea.x + 6 + cx * 38, y: deskArea.y + 2 + ry * 40, boss: ry === 0 && cx === 0 });
      const podium = { x: Math.round(deskArea.x + deskArea.w / 2 - 9), y: y + rh - 24, w: 18, h: 16 };
      return { room: r, x, y, w: rw, h: rh, desks, deskArea, podium, need: { x: x + rw - needW - 3, y: y + 24, w: needW, h: rh - 28 } };
    });
    const done = { x: doneX, y: 6, w: 50, h: H - 12 };
    const CORNER_H = 62;
    done.perCol = Math.max(1, Math.floor((done.h - 52 - 40 - CORNER_H) / 25));
    // The office door, at the bottom of the hallway: people leave and arrive here.
    const door = { x: done.x + done.w / 2, y: done.y + done.h - 6, rect: { x: done.x + 13, y: done.y + done.h - 38, w: done.w - 26, h: 33 } };
    // The bookcase: .md books on the top shelves, .env secrets in the locked cabinet.
    const lib = { x: libX, y: 6, w: 62, h: H - 12, books: [], shelves: [] };
    const perRow = 8, rowH = 21;
    const bookRows = H >= 280 ? 5 : 2, secretRows = H >= 280 ? 2 : 1;
    lib.bookRows = bookRows;
    const bookTop = lib.y + 28;
    for (let r = 0; r < bookRows; r++) lib.shelves.push(bookTop + r * rowH + 16);
    state.books.slice(0, perRow * bookRows).forEach((b, i) => {
      const h = 12 + (hash(b.id) % 4);
      lib.books.push({ book: b, x: lib.x + 6 + (i % perRow) * 6.5, y: bookTop + Math.floor(i / perRow) * rowH + 16 - h, w: 5, h });
    });
    const secTop = bookTop + bookRows * rowH + 8;
    lib.cabinet = { x: lib.x + 4, y: secTop + 9, w: lib.w - 8, h: secretRows * rowH + 6 };
    for (let r = 0; r < secretRows; r++) lib.shelves.push(lib.cabinet.y + 2 + r * rowH + 16);
    state.secrets.slice(0, perRow * secretRows).forEach((sct, i) => {
      const h = 11 + (hash(sct.id) % 4);
      lib.books.push({ secret: sct, x: lib.x + 6 + (i % perRow) * 6.5, y: lib.cabinet.y + 2 + Math.floor(i / perRow) * rowH + 16 - h, w: 5, h });
    });
    lib.secTop = secTop;
    // The Waiting Corner: just above the exit, where agents stand while they watch for something.
    const corner = { x: done.x + 3, y: door.rect.y - 14 - CORNER_H, w: done.w - 6, h: CORNER_H };
    layout = { rooms: roomRects, done, lib, door, corner };
  }

  function targetFor(p) {
    const rr = layout.rooms.find((r) => r.room.id === p.roomId) || layout.rooms[0];
    if (!rr) return { x: 200, y: 150, sit: false };
    const all = [...state.people.values()];
    const order = (a, b) => (view.get(a.id)?.queuedAt || 0) - (view.get(b.id)?.queuedAt || 0);
    if (isWatching(p) && layout.corner) {
      const c = layout.corner, q = all.filter(isWatching).sort(order);
      const i = Math.max(0, q.findIndex((x) => x.id === p.id)), row = Math.floor(i / 3) % 2;
      return { x: c.x + 9 + (i % 3) * 14 + (row ? 7 : 0), y: c.y + 34 + row * 16, sit: false, spot: 'watch' };
    }
    if (isAnswer(p)) {
      const q = all.filter((x) => isAnswer(x) && x.roomId === rr.room.id).sort(order);
      const i = Math.max(0, q.findIndex((x) => x.id === p.id));
      const off = i === 0 ? 0 : (i % 2 ? -1 : 1) * Math.ceil(i / 2) * 15;
      return { x: rr.podium.x + rr.podium.w / 2 + off, y: rr.podium.y + 6, sit: false, spot: 'podium', front: i === 0 };
    }
    if (p.status === 'done') {
      const q = all.filter((x) => x.status === 'done' && !isAnswer(x) && !isWatching(x)).sort(order);
      const i = q.findIndex((x) => x.id === p.id);
      const per = layout.done.perCol;
      const col = Math.floor(i / per);
      return { x: layout.done.x + 16 + col * 18, y: layout.done.y + 48 + (i % per) * 25, sit: false, spot: 'done' };
    }
    if (p.status === 'needs') {
      const q = all.filter((x) => x.status === 'needs' && x.roomId === p.roomId).sort(order);
      const i = q.findIndex((x) => x.id === p.id);
      const perCol = Math.max(1, Math.floor((rr.need.h - 30) / 20));
      return { x: rr.need.x + 12 + Math.floor(i / perCol) * 14, y: rr.need.y + 44 + (i % perCol) * 20, sit: false, spot: 'needs' };
    }
    const q = all.filter((x) => x.roomId === p.roomId && atDesk(x)).sort((a, b) => a.createdAt - b.createdAt);
    const i = q.findIndex((x) => x.id === p.id);
    const d = [...rr.desks.filter((x) => x.boss), ...rr.desks.filter((x) => !x.boss).reverse()][i];
    if (d) return { x: d.x + 8, y: d.y + 15, sit: true, desk: d };
    return { x: rr.deskArea.x + 10 + (i % 6) * 13, y: rr.y + rr.h - 6, sit: false };
  }
  // A boss with workers out stays at the boss desk (even between turns) so they can report in.
  const hasTeam = (p) => (p.team || []).length > 0;
  const atDesk = (p) => !isWatching(p) && (p.status === 'working' || p.status === 'idle' || (hasTeam(p) && p.status === 'done'));
  // Watching for something (a text, a deploy, a file): they wait in the Waiting Corner, not at their desk.
  function isWatching(p) { return !!(p && p.watch && p.status !== 'needs'); }
  // A finished turn whose reply is mostly words (long, tables, headings) is an ANSWER:
  // that person walks to their room's podium so you can read it big.
  function isAnswer(p) {
    if (!p || p.status !== 'done' || hasTeam(p) || isWatching(p)) return false;
    const s = String(p.summary || '');
    if (s.length >= 700) return true;
    const table = /^\s*\|.+\|\s*$/m.test(s) && /^\s*\|?\s*:?-{3,}/m.test(s);
    const heads = (s.match(/^#{1,4} /gm) || []).length;
    return s.length >= 300 && (table || heads >= 2);
  }

  // ---------- workers: the sub-agents each boss sends out ----------
  const workerView = new Map(); // 'w:<id>' -> view (position etc.)
  const leavingWorkers = new Set();
  function workerList() {
    const out = [];
    for (const boss of state.people.values()) for (const w of boss.team || []) out.push({ w, boss, key: `w:${w.id}` });
    return out;
  }
  function workerTargets(list, bossViews) {
    const byRoom = new Map();
    for (const it of list) { const k = it.boss.roomId; if (!byRoom.has(k)) byRoom.set(k, []); byRoom.get(k).push(it); }
    const bossDesksUsed = new Set([...bossViews.values()].map((v) => v.target?.desk).filter(Boolean));
    for (const [roomId, items] of byRoom) {
      const rr = layout.rooms.find((r) => r.room.id === roomId) || layout.rooms[0];
      if (!rr) continue;
      const free = rr.desks.filter((d) => !d.boss && !bossDesksUsed.has(d));
      let n = 0, stand = 0;
      for (const it of items) {
        const bv = bossViews.get(it.boss.id);
        if (it.w.status === 'reporting' && bv) {
          const k = items.filter((x) => x.w.status === 'reporting' && x.boss.id === it.boss.id).indexOf(it);
          it.target = { x: bv.x + 14 + (k % 4) * 9, y: bv.y + 6 + Math.floor(k / 4) * 8, sit: false, report: true };
        } else if (free[n]) { const d = free[n++]; it.target = { x: d.x + 8, y: d.y + 15, sit: true, desk: d }; }
        else { it.target = { x: rr.deskArea.x + 12 + (stand % 8) * 11, y: rr.deskArea.y + rr.deskArea.h - 4 - Math.floor(stand / 8) * 10, sit: false }; stand++; }
      }
    }
  }


  // ---------- characters ----------
  const SKIN = ['#ffd9bf', '#f3c09a', '#d99a6c', '#a86b4a', '#7a4b33'];
  const BODY = [
    '...ooooooo..',
    '..ohhhhhhho.',
    '.ohhHHhhhhho',
    '.ohhhhhhhhho',
    '.ohsssssssho',
    '.osswssswsso',
    '.ossesssesso',
    '.osbssmssbso',
    '...osssssо..'.replace('о', 'o'),
    '..oCcccccCo.',
    '.oscccccccso',
    '...ppppppp..',
    '...ff...ff..',
  ];
  const WALK = [['..ff.....ff.'], ['....ff.ff...']];
  const TYPE_HANDS = '..scccccccs.';

  function drawPerson(p, x, y, o) {
    const room = state.rooms.find((r) => r.id === p.roomId);
    const shirt = room?.color || '#b39dff';
    const pal = {
      o: OUT, h: p.hair, H: mix(p.hair, '#ffffff', 0.4), s: SKIN[hash(p.id) % SKIN.length], w: '#ffffff', e: '#2b1d3a',
      b: '#ff9fb4', m: o.happy ? '#a8384c' : '#c45c6a', c: shirt, C: mix(shirt, '#2a2140', 0.25), p: '#6a5a8f', f: OUT,
    };
    const rows = BODY.slice();
    if (o.walking) rows[12] = WALK[o.frame][0];
    if (o.typing && o.frame) rows[10] = TYPE_HANDS;
    if (o.blink) rows[5] = '.ossssssssso';
    const ox = Math.round(x) - 6, oy = Math.round(y) - 13 - (o.hop || 0);
    // Soft shadow.
    ctx.fillStyle = 'rgba(30, 18, 45, .28)';
    ctx.fillRect(Math.round(x) - 4, Math.round(y), 9, 1); ctx.fillRect(Math.round(x) - 3, Math.round(y) + 1, 7, 1);
    rows.forEach((row, ry) => { for (let rx = 0; rx < 12; rx++) { const k = row[rx]; if (k !== '.' && pal[k]) px(ox + rx, oy + ry, 1, 1, pal[k]); } });
    // Hat = which AI they are (workers wear a hard hat).
    if (o.worker) {
      px(ox + 3, oy - 2, 7, 1, '#ffd23f'); px(ox + 2, oy - 1, 9, 2, '#ffd23f'); px(ox + 1, oy + 1, 11, 1, '#e0a800'); px(ox + 6, oy - 3, 1, 1, '#ffe98a');
    } else if (p.brain === 'none') {
      // Plain terminal: no hat, just a cute hair tuft.
      px(ox + 6, oy - 1, 1, 1, pal.h); px(ox + 7, oy - 2, 1, 1, pal.h);
    } else if (p.brain === 'codex') {
      const cap = '#2e2e38';
      px(ox + 6, oy - 2, 1, 1, cap);
      px(ox + 3, oy - 1, 7, 1, cap); px(ox + 2, oy, 9, 1, cap); px(ox + 1, oy + 1, 11, 1, cap); px(ox + 1, oy + 2, 11, 1, '#1d1d24');
      px(ox + 9, oy + 2, 5, 1, '#1d1d24');
      px(ox + 5, oy, 3, 1, '#10a37f'); px(ox + 6, oy - 1, 1, 1, '#10a37f'); px(ox + 6, oy + 1, 1, 1, '#10a37f');
    } else {
      const k = '#e08a64', band = '#f5b08c';
      px(ox + 5, oy - 4, 3, 2, '#fff1dc'); px(ox + 6, oy - 5, 1, 1, '#fff1dc');
      px(ox + 4, oy - 2, 5, 1, k); px(ox + 3, oy - 1, 7, 1, k); px(ox + 2, oy, 9, 1, k); px(ox + 1, oy + 1, 11, 1, band); px(ox + 1, oy + 2, 11, 1, band);
      px(ox + 2, oy + 1, 1, 1, '#ffd2bd'); px(ox + 4, oy + 1, 1, 1, '#ffd2bd'); px(ox + 6, oy + 1, 1, 1, '#ffd2bd'); px(ox + 8, oy + 1, 1, 1, '#ffd2bd'); px(ox + 10, oy + 1, 1, 1, '#ffd2bd');
      px(ox + 6, oy - 1, 1, 1, '#fff1dc'); // tiny sparkle
    }
  }

  function bubble(x, y, kind, t) {
    const bob = Math.round(Math.sin(t / 200) * 1.5);
    const bx = Math.round(x) - 6, by = Math.round(y) - 30 + bob;
    if (kind === 'needs' || kind === 'done') {
      rrect(bx, by, 13, 10, '#fff6e9', OUT);
      px(bx + 5, by + 10, 3, 1, '#fff6e9'); px(bx + 6, by + 11, 1, 1, '#fff6e9'); px(bx + 4, by + 10, 1, 1, OUT); px(bx + 8, by + 10, 1, 1, OUT); px(bx + 5, by + 11, 1, 1, OUT); px(bx + 7, by + 11, 1, 1, OUT); px(bx + 6, by + 12, 1, 1, OUT);
      if (kind === 'needs') { px(bx + 6, by + 2, 1, 4, '#ff5a6e'); px(bx + 6, by + 7, 1, 1, '#ff5a6e'); }
      else heart(bx + 4, by + 2);
    } else if (kind === 'answer') {
      rrect(bx - 3, by - 2, 19, 12, '#fff6e9', OUT);
      px(bx + 5, by + 10, 3, 1, '#fff6e9'); px(bx + 6, by + 11, 1, 1, '#fff6e9');
      for (let i = 0; i < 3; i++) px(bx, by + 1 + i * 3, i === 2 ? 8 : 13, 1, '#6c9cff');
    } else if (kind === 'watch') {
      // A little hourglass that flips every couple of seconds.
      rrect(bx, by, 13, 11, '#e6fbff', OUT);
      px(bx + 5, by + 11, 3, 1, '#e6fbff'); px(bx + 6, by + 12, 1, 1, '#e6fbff');
      const flip = Math.floor(t / 1800) % 2, sand = '#e0a83a', g = '#3a8fa0';
      px(bx + 3, by + 1, 7, 1, g); px(bx + 3, by + 9, 7, 1, g);
      px(bx + 4, by + 2, 5, 1, g); px(bx + 5, by + 3, 3, 1, g); px(bx + 6, by + 4, 1, 2, g); px(bx + 5, by + 6, 3, 1, g); px(bx + 4, by + 7, 5, 1, g); px(bx + 4, by + 8, 5, 1, g);
      const k = (t % 1800) / 1800, top = flip ? 1 - k : k;
      if (top > 0.2) px(bx + 5, by + 2, 3, 1, sand);
      if (top > 0.6) px(bx + 6, by + 3, 1, 1, sand);
      if (Math.floor(t / 150) % 2) px(bx + 6, by + 5, 1, 1, sand);
      if (top < 0.8) px(bx + 5, by + 8, 3, 1, sand);
      if (top < 0.4) px(bx + 4, by + 7, 5, 1, sand);
    } else if (kind === 'working') {
      const n = Math.floor(t / 320) % 4;
      for (let i = 0; i < n; i++) px(x - 3 + i * 3, y - 26 + bob, 2, 2, '#fff6e9');
    }
  }

  // ---------- room pieces ----------
  function drawRoom(rr, t) {
    const th = THEMES[rr.room.background] || theme(); // a room can have its own background
    const c = mix(rr.room.color, th.tint, th.amt);
    const dark = th.floor === 'dark';
    // Wallpaper: each office has its own.
    const paper = dark ? mix(c, '#0b0716', 0.7) : mix(c, '#fff6e9', 0.55), stripe = dark ? mix(c, '#0b0716', 0.55) : mix(c, '#fff6e9', 0.42);
    px(rr.x, rr.y, rr.w, 22, paper);
    drawWall(rr, th, c, paper, stripe, t);
    px(rr.x, rr.y, rr.w, 3, mix(c, '#2a2140', 0.35));
    px(rr.x, rr.y + 19, rr.w, 3, '#8a5a3c'); px(rr.x, rr.y + 19, rr.w, 1, '#a8744e');
    // Window with a drifting cloud.
    const wx = rr.need.x - 26;
    if (wx > rr.x + 74) {
      rrect(wx, rr.y + 5, 20, 12, '#fff6e9', OUT);
      px(wx + 2, rr.y + 7, 16, 8, '#a8dcff');
      const cx = wx + 2 + Math.floor((t / 400 + hash(rr.room.id)) % 16);
      ctx.save(); ctx.beginPath(); ctx.rect(wx + 2, rr.y + 7, 16, 8); ctx.clip();
      px(cx, rr.y + 10, 5, 2, '#ffffff'); px(cx + 1, rr.y + 9, 3, 1, '#ffffff');
      ctx.restore();
      px(wx + 9, rr.y + 7, 2, 8, '#fff6e9'); px(wx + 2, rr.y + 10, 16, 1, '#fff6e9');
    }
    drawFloor(rr, th, c);
    // Rug under the desks (a statue on the Monument's plaza).
    const da = rr.deskArea;
    if (curOffice()?.id === 'hq') { drawStatue(da.x + da.w / 2, da.y + Math.min(da.h - 30, 30 + 13 * 4 + 8), t, 4); if (rr === layout.rooms[0]) drawKiosk(da.x + 6, da.y + da.h - 34, t); }
    else {
      rrect(da.x, da.y, da.w, da.h, dark ? mix(c, '#0b0716', 0.45) : mix(c, '#fff6e9', 0.35), mix(c, '#2a2140', 0.25));
      for (let ry = da.y + 4; ry < da.y + da.h - 3; ry += 6) for (let rx2 = da.x + 4 + ((ry / 6) % 2) * 3; rx2 < da.x + da.w - 3; rx2 += 6) px(rx2, ry, 1, 1, dark ? mix(c, '#ffffff', 0.2) : mix(c, '#fff6e9', 0.15));
    }
    drawDecor(rr.x + 4, rr.y + rr.h - 12, th.plant, t);
    // Room name plaque.
    const name = rr.room.name.toUpperCase().slice(0, Math.max(3, Math.floor((rr.w - 70) / 8)));
    rrect(rr.x + 4, rr.y + 5, name.length * 8 + 8, 12, mix(c, '#2a2140', 0.15), OUT);
    text(name, rr.x + 8, rr.y + 7, '#fff6e9', 8);
    // Need-you corner: pink rug + sign.
    const nd = rr.need;
    const waiting = [...state.people.values()].some((p) => p.status === 'needs' && p.roomId === rr.room.id);
    rrect(nd.x, nd.y + 18, nd.w, nd.h - 18, '#ffb3c4', '#e0708b');
    for (let yy = nd.y + 24; yy < nd.y + nd.h - 2; yy += 5) for (let xx = nd.x + 3; xx < nd.x + nd.w - 2; xx += 5) px(xx, yy, 1, 1, '#ffd3de');
    const wig = waiting ? Math.round(Math.sin(t / 90) * 1) : 0;
    rrect(nd.x + 2 + wig, nd.y, nd.w - 4, 17, '#ff7a8a', OUT);
    text('NEED', nd.x + nd.w / 2 + wig, nd.y + 2, '#fff6e9', 6, 'center');
    text('YOU', nd.x + nd.w / 2 + wig, nd.y + 9, '#fff6e9', 6, 'center');
  }

  // The podium: whoever finished with a written answer stands behind it.
  function drawPodium(rr, t) {
    const pd = rr.podium; if (!pd) return;
    const busy = [...state.people.values()].some((p) => isAnswer(p) && p.roomId === rr.room.id);
    const x = pd.x, y = pd.y;
    px(x - 2, y, pd.w + 4, 3, '#b0643f'); px(x - 2, y, pd.w + 4, 1, '#d98a5c');
    px(x, y + 3, pd.w, pd.h - 3, '#7a3f28'); px(x, y + 3, pd.w, 1, '#ffd27a');
    px(x + 2, y + 6, pd.w - 4, 5, busy ? '#ffd27a' : '#5c2e1c');
    if (busy) { ctx.font = '4px "Press Start 2P"'; ctx.textAlign = 'center'; ctx.textBaseline = 'top'; ctx.fillStyle = '#5c2e1c'; ctx.fillText('READ', x + pd.w / 2, y + 6.5); }
    px(x - 3, y + pd.h, pd.w + 6, 2, '#5c2e1c');
    // little mic
    px(x + pd.w - 5, y - 4, 1, 4, '#3f3560'); px(x + pd.w - 6, y - 6, 3, 2, busy ? '#ff6f9c' : '#574a7d');
  }

  function drawChair(d, color) {
    px(d.x + 3, d.y + 10, 11, 3, mix(color, '#2a2140', 0.2)); px(d.x + 4, d.y + 9, 9, 1, mix(color, '#fff6e9', 0.2));
  }
  function drawDesk(d, active, color, t, bossName) {
    if (d.boss) {
      // Boss desk: dark wood, gold trim, nameplate.
      px(d.x - 2, d.y + 12, 34, 3, '#b0643f'); px(d.x - 2, d.y + 15, 34, 7, '#7a3f28'); px(d.x - 2, d.y + 15, 34, 1, '#ffd27a');
      px(d.x - 1, d.y + 22, 3, 3, '#5c2e1c'); px(d.x + 28, d.y + 22, 3, 3, '#5c2e1c');
      const plate = (bossName || 'BOSS').toUpperCase().slice(0, 6);
      rrect(d.x + 15 - plate.length * 2.5 - 2, d.y + 16, plate.length * 5 + 4, 5, '#ffd27a', null);
      ctx.font = '4px "Press Start 2P"'; ctx.textAlign = 'center'; ctx.textBaseline = 'top'; ctx.fillStyle = '#5c2e1c'; ctx.fillText(plate, d.x + 15, d.y + 16.5);
    } else {
      px(d.x, d.y + 12, 30, 3, '#f0c896'); px(d.x, d.y + 15, 30, 6, '#d29a62'); px(d.x, d.y + 15, 30, 1, '#b8814f');
      px(d.x + 1, d.y + 21, 2, 4, '#a8744e'); px(d.x + 27, d.y + 21, 2, 4, '#a8744e');
    }
    // Laptop, beside the person.
    px(d.x + 15, d.y + 4, 10, 7, '#5a4a7a'); px(d.x + 14, d.y + 11, 12, 1, '#c9c3d9');
    if (active) {
      px(d.x + 16, d.y + 5, 8, 5, mix(color, '#ffffff', 0.45));
      const s = Math.floor(t / 250);
      for (let i = 0; i < 3; i++) px(d.x + 17, d.y + 6 + i * 1.5, 2 + ((s + i * 3) % 5), 1, mix(color, '#2a2140', 0.2));
    } else px(d.x + 16, d.y + 5, 8, 5, '#3f3560');
    // Mug with steam.
    px(d.x + 26, d.y + 8, 3, 4, '#fff6e9'); px(d.x + 29, d.y + 9, 1, 2, '#fff6e9'); px(d.x + 26, d.y + 8, 3, 1, '#8a5a3c');
    if (active) { const s = Math.floor(t / 300) % 3; px(d.x + 27 + (s === 1 ? 1 : 0), d.y + 5 - s, 1, 2, 'rgba(255,255,255,.7)'); }
  }

  function drawDone(t) {
    const dn = layout.done;
    rrect(dn.x, dn.y, dn.w, dn.h, '#bfeccf', OUT);
    for (let yy = dn.y + 30; yy < dn.y + dn.h - 4; yy += 9) for (let xx = dn.x + 4 + (yy % 2) * 4; xx < dn.x + dn.w - 3; xx += 8) {
      const k = hash(`${xx}${yy}`) % 5;
      if (k === 0) { px(xx, yy, 1, 1, '#ff9fb4'); px(xx - 1, yy + 1, 3, 1, '#ffb3c4'); px(xx, yy + 2, 1, 1, '#ff9fb4'); }
      else if (k === 1) px(xx, yy, 1, 1, '#ffffff');
      else px(xx, yy, 1, 1, '#a5dfbb');
    }
    for (let i = 0; i < dn.perCol; i++) { const sy = dn.y + 48 + i * 25; px(dn.x + 10, sy, 13, 2, '#a5dfbb'); }
    rrect(dn.x + 4, dn.y + 4, dn.w - 8, 20, '#8be3b0', OUT);
    text('DONE', dn.x + dn.w / 2, dn.y + 7, '#2a2140', 8, 'center', null);
    heart(dn.x + dn.w / 2 - 2, dn.y + 16 + Math.round(Math.sin(t / 250)));
  }

  const KIND_COLOR = { OFFICE: '#ffd27a', JOURNAL: '#c9a0ff', 'AGENT RULES': '#ff8a5c', README: '#6c9cff', MEMORY: '#ff8fbf', SKILL: '#b39dff', PLAN: '#ffcc66', DOCS: '#7fd6a0', NOTES: '#8ad4e6', CHANGELOG: '#d9c08a', LICENSE: '#b4a8cf' };
  const kindColor = (k) => KIND_COLOR[k] || '#8ad4e6';

  function drawLibrary(t) {
    const lb = layout.lib;
    rrect(lb.x, lb.y, lb.w, lb.h, '#8a5a3c', OUT);
    px(lb.x + 3, lb.y + 24, lb.w - 6, lb.h - 28, '#5c3a28');
    rrect(lb.x + 4, lb.y + 4, lb.w - 8, 16, '#f0c896', OUT);
    text('LIBRARY', lb.x + lb.w / 2, lb.y + 9, '#5c3a28', 6, 'center', null);
    // Locked cabinet for the secrets.
    const cb = lb.cabinet;
    text('SECRET', lb.x + lb.w / 2, lb.secTop, '#ffd27a', 6, 'center');
    rrect(cb.x, cb.y, cb.w, cb.h, '#2e1724', '#ffd27a');
    for (const sy of lb.shelves) { px(lb.x + 3, sy, lb.w - 6, 2, '#a8744e'); px(lb.x + 3, sy + 2, lb.w - 6, 1, '#4a2e1f'); }
    for (const b of lb.books) {
      const hov = state.hover?.spine === b;
      if (b.book) {
        const col = kindColor(b.book.kind);
        px(b.x, b.y + 1, b.w, b.h - 1, col); px(b.x + 1, b.y, b.w - 2, 1, col);
        px(b.x + 1, b.y + 3, b.w - 2, 1, 'rgba(255,255,255,.6)'); px(b.x + 1, b.y + b.h - 4, b.w - 2, 1, 'rgba(255,255,255,.35)');
      } else {
        const col = b.secret.template ? '#5a4d78' : '#8a2f52';
        px(b.x, b.y + 1, b.w, b.h - 1, col); px(b.x + 1, b.y, b.w - 2, 1, col);
        px(b.x + 2, b.y + 4, 1, 2, '#ffd27a'); // tiny gold lock
      }
      if (hov) { ctx.strokeStyle = '#ffd27a'; ctx.lineWidth = 1; ctx.strokeRect(b.x - 0.5, b.y - 0.5, b.w + 1, b.h + 1); }
    }
    // Padlock on the cabinet.
    px(cb.x + cb.w - 9, cb.y + cb.h - 9, 6, 5, '#ffd27a'); px(cb.x + cb.w - 8, cb.y + cb.h - 12, 4, 1, '#ffd27a'); px(cb.x + cb.w - 8, cb.y + cb.h - 11, 1, 2, '#ffd27a'); px(cb.x + cb.w - 5, cb.y + cb.h - 11, 1, 2, '#ffd27a'); px(cb.x + cb.w - 7, cb.y + cb.h - 8, 2, 2, '#2e1724');
    if (state.libStatus === 'loading' && !state.books.length) text('LOADING…', lb.x + lb.w / 2, lb.y + 60, '#c9bde6', 6, 'center');
    const more = state.books.length - lb.books.filter((b) => b.book).length;
    if (more > 0) text(`+${more}`, lb.x + lb.w - 5, lb.y + 28 + lb.bookRows * 21 - 1, '#f0c896', 6, 'right');
    // Tiny MCP plaque.
    const on = state.mcps.filter((m) => m.state === 'connected').length;
    text(state.mcpStatus === 'loading' ? 'MCP …' : `MCP ${on}`, lb.x + lb.w / 2, lb.y + lb.h - 40, '#9a7f6a', 6, 'center', null);
    // A sleepy cat on a cushion at the bottom.
    const cx = lb.x + 18, cy = lb.y + lb.h - 14;
    rrect(cx - 4, cy + 6, 26, 5, '#ff9fb4', OUT);
    const cat = '#b9a8c9', dark = '#8e7fa3';
    px(cx + 2, cy + 1, 14, 5, cat); px(cx + 1, cy + 2, 16, 4, cat); px(cx + 14, cy - 1, 6, 6, cat);
    px(cx + 14, cy - 3, 2, 2, cat); px(cx + 18, cy - 3, 2, 2, cat); px(cx + 15, cy - 2, 1, 1, '#ff9fb4'); px(cx + 18, cy - 2, 1, 1, '#ff9fb4');
    px(cx + 15, cy + 1, 2, 1, OUT); px(cx + 18, cy + 1, 2, 1, OUT); px(cx + 4, cy + 2, 6, 1, dark); px(cx, cy + 4, 3, 2, dark);
    const z = Math.floor(t / 700) % 3;
    for (let i = 0; i <= z; i++) text('z', cx + 21 + i * 4, cy - 8 - i * 6, '#fff6e9', 6, 'left', null);
  }


  // ---------- office themes: walls, floors, decor ----------
  function drawWall(rr, th, c, paper, stripe, t) {
    const y = rr.y, w = rr.w, x0 = rr.x;
    switch (th.wall) {
      case 'logs': for (let ly = y + 3; ly < y + 19; ly += 4) { px(x0, ly, w, 3, mix('#8a5a3c', c, 0.15)); px(x0, ly + 3, w, 1, '#5c3a28'); } break;
      case 'flowers': for (let fx = x0 + 4; fx < x0 + w; fx += 9) { const fy = y + 6 + ((fx / 9) % 2) * 6; px(fx, fy, 3, 1, '#ff8fb0'); px(fx + 1, fy - 1, 1, 3, '#ff8fb0'); px(fx + 1, fy, 1, 1, '#ffe08a'); } break;
      case 'dots': for (let fy = y + 4; fy < y + 19; fy += 5) for (let fx = x0 + 3 + (fy % 2) * 3; fx < x0 + w; fx += 6) px(fx, fy, 2, 2, ['#ffffff', '#ffd27a', '#9fd4ff'][(fx + fy) % 3]); break;
      case 'bricks': for (let fy = y + 3, r = 0; fy < y + 19; fy += 4, r++) { px(x0, fy + 3, w, 1, mix(paper, '#5c3a28', 0.35)); for (let fx = x0 + (r % 2) * 5; fx < x0 + w; fx += 10) px(fx, fy, 1, 3, mix(paper, '#5c3a28', 0.35)); } break;
      case 'neon': { const on = Math.floor(t / 700) % 2; px(x0, y + 12, w, 1, on ? '#ff4fd8' : '#9b2f8a'); px(x0, y + 15, w, 1, on ? '#4fe3ff' : '#2a7f99'); break; }
      case 'ticker': { const off = Math.floor(t / 90) % 12; for (let fx = x0 + 2 - off; fx < x0 + w; fx += 12) { if (fx < x0) continue; px(fx, y + 8, 6, 1, '#2ecc71'); px(fx + 2, y + 6, 1, 5, '#2ecc71'); } px(x0, y + 14, w, 1, '#1d6b3c'); break; }
      case 'grid': for (let fx = x0; fx < x0 + w; fx += 6) px(fx, y + 3, 1, 16, stripe); for (let fy = y + 3; fy < y + 19; fy += 6) px(x0, fy, w, 1, stripe); break;
      case 'columns': for (let fx = x0 + 6; fx < x0 + w - 4; fx += 22) { px(fx, y + 3, 5, 16, '#fff1dc'); px(fx - 1, y + 3, 7, 2, '#ffd27a'); px(fx + 1, y + 6, 1, 12, '#e6d3b4'); } break;
      case 'plain': px(x0, y + 14, w, 2, stripe); break;
      default: for (let sx = x0 + 2; sx < x0 + w; sx += 6) px(sx, y + 3, 2, 17, stripe);
    }
  }
  function drawFloor(rr, th, c) {
    const fx = rr.x, fy = rr.y + 22, fw = rr.w, fh = rr.h - 22;
    const tile = (a, b, size) => { for (let yy = 0; yy < fh; yy += size) for (let xx = 0; xx < fw; xx += size) px(fx + xx, fy + yy, Math.min(size, fw - xx), Math.min(size, fh - yy), ((xx + yy) / size) % 2 ? a : b); };
    switch (th.floor) {
      case 'checker': tile('#fff1f7', mix(c, '#ffffff', 0.55), 6); break;
      case 'tile': tile(mix(c, '#fff6e9', 0.75), mix(c, '#fff6e9', 0.62), 8); break;
      case 'carpet': px(fx, fy, fw, fh, mix(c, '#fff6e9', 0.5)); for (let yy = fy + 2; yy < fy + fh; yy += 4) for (let xx = fx + 2 + (yy % 8 ? 2 : 0); xx < fx + fw; xx += 4) px(xx, yy, 1, 1, mix(c, '#fff6e9', 0.35)); break;
      case 'dark': px(fx, fy, fw, fh, mix(c, '#0b0716', 0.82)); for (let yy = fy + 5; yy < fy + fh; yy += 10) px(fx, yy, fw, 1, mix(c, '#0b0716', 0.6)); break;
      case 'grid': px(fx, fy, fw, fh, mix(c, '#0e1a33', 0.55)); for (let xx = fx; xx < fx + fw; xx += 8) px(xx, fy, 1, fh, mix(c, '#ffffff', 0.25)); for (let yy = fy; yy < fy + fh; yy += 8) px(fx, yy, fw, 1, mix(c, '#ffffff', 0.25)); break;
      case 'marble': tile('#f4ecdf', '#e9dfcf', 12); for (let yy = fy + 3; yy < fy + fh; yy += 12) px(fx + ((yy * 7) % fw), yy, 5, 1, '#d9ccb6'); break;
      default: {
        const wood = mix('#e2b282', c, 0.1), seam = mix(wood, '#5c3a28', 0.18);
        px(fx, fy, fw, fh, wood);
        let row = 0;
        for (let yy = fy; yy < fy + fh; yy += 6, row++) { px(fx, yy + 5, fw, 1, seam); for (let xx = fx + ((row * 13) % 24); xx < fx + fw; xx += 24) px(xx, yy, 1, 5, seam); }
      }
    }
  }
  function drawDecor(x, y, kind, t) {
    switch (kind) {
      case 'tree': px(x + 3, y + 3, 3, 8, '#7a4b2a'); rrect(x - 1, y - 7, 11, 11, '#3f8f3a', '#2a5e28'); px(x + 1, y - 5, 3, 2, '#5cb052'); px(x + 5, y - 2, 2, 2, '#e04a4a'); break;
      case 'teddy': px(x, y + 1, 3, 3, '#c98b5a'); px(x + 6, y + 1, 3, 3, '#c98b5a'); rrect(x, y + 2, 9, 9, '#d9a06b', OUT); px(x + 2, y + 5, 1, 1, OUT); px(x + 6, y + 5, 1, 1, OUT); px(x + 3, y + 7, 3, 2, '#f3d1a8'); px(x + 4, y + 7, 1, 1, OUT); break;
      case 'lamp': { const on = Math.floor(t / 900) % 2; px(x + 4, y + 2, 1, 9, '#6a5a8f'); rrect(x + 1, y - 3, 7, 5, on ? '#ff4fd8' : '#4fe3ff', OUT); px(x + 2, y + 10, 5, 1, '#6a5a8f'); break; }
      case 'cactus': px(x + 1, y + 6, 7, 5, '#d0704a'); px(x + 3, y - 3, 3, 9, '#4aa85a'); px(x + 1, y, 2, 3, '#4aa85a'); px(x + 6, y - 1, 2, 3, '#4aa85a'); px(x + 4, y - 4, 1, 1, '#ff8fb0'); break;
      case 'torch': { const f = Math.floor(t / 150) % 2; px(x + 4, y + 1, 2, 10, '#8a6a3c'); px(x + 3, y - 3 + f, 4, 4, '#ffb34d'); px(x + 4, y - 4 + f, 2, 2, '#fff1a8'); break; }
      default: px(x + 1, y + 5, 7, 6, '#d0704a'); px(x, y + 5, 9, 2, '#e88d62'); px(x + 2, y - 2, 5, 7, '#5cbf6a'); px(x, y, 3, 4, '#4aa85a'); px(x + 6, y, 3, 4, '#4aa85a'); px(x + 3, y - 4, 3, 3, '#7ad688');
    }
  }
  // HQ directory kiosk: a board listing every agent; click it to open the directory.
  let kioskRect = null;
  function drawKiosk(x, y, t) {
    const all = [...world.people.values()];
    const needs = all.filter((p) => p.status === 'needs').length, working = all.filter((p) => p.status === 'working').length;
    kioskRect = { x: x - 2, y: y - 2, w: 40, h: 36 };
    const hov = state.hover?.kiosk;
    px(x + 17, y + 22, 3, 10, '#6b4a2e');
    rrect(x, y, 37, 24, hov ? '#3a2f58' : '#2a2140', needs ? '#ff5a6e' : '#ffd27a');
    text('WHO\'S', x + 18.5, y + 3, '#ffd27a', 6, 'center', null);
    text('WHO', x + 18.5, y + 10, '#ffd27a', 6, 'center', null);
    const blink = Math.floor(t / 500) % 2;
    if (needs) text(`${needs}!`, x + 18.5, y + 17, blink ? '#ff5a6e' : '#ffb3c4', 6, 'center', null);
    else text(`${all.length}`, x + 18.5, y + 17, working ? '#6c9cff' : '#c9bde6', 6, 'center', null);
  }
  // A golden statue of you (the BODY sprite, 2x, all gold) on a pedestal.
  const GOLD = { o: '#8a5a12', h: '#f0b93a', H: '#ffe08a', s: '#ffd04d', w: '#fff1a8', e: '#8a5a12', b: '#ffd04d', m: '#c98a1a', c: '#e6a62a', C: '#c98a1a', p: '#d79a24', f: '#8a5a12' };
  function drawStatue(cx, baseY, t, sc = 2) {
    rrect(cx - 16, baseY - 8, 32, 10, '#e9dfcf', '#8c7f6a'); px(cx - 14, baseY - 5, 28, 1, '#d4c7ae');
    text('YOU', cx, baseY - 6, '#8a5a12', 6, 'center', null);
    const ox = Math.round(cx - 6 * sc), oy = Math.round(baseY - 8 - 13 * sc);
    BODY.forEach((row, ry) => { for (let rx = 0; rx < 12; rx++) { const k = row[rx]; if (k !== '.' && GOLD[k]) px(ox + rx * sc, oy + ry * sc, sc, sc, GOLD[k]); } });
    // Crown + sparkle.
    px(ox + 3 * sc, oy - 3, 6 * sc, 3, '#ffd04d'); for (let i = 0; i < 3; i++) px(ox + (3 + i * 3) * sc, oy - 6, 2, 3, '#ffd04d');
    const sp = Math.floor(t / 300) % 4;
    px(ox - 4 + sp * 9, oy + 4 + (sp % 2) * 8, 1, 3, '#fff6c9'); px(ox - 5 + sp * 9, oy + 5 + (sp % 2) * 8, 3, 1, '#fff6c9');
  }
  function drawCorner(t) {
    const c = layout.corner;
    if (!c) return;
    const n = [...state.people.values()].filter(isWatching).length;
    // A round rug, a wall clock that actually ticks, and a sign.
    rrect(c.x, c.y + 26, c.w, c.h - 26, '#9fd8e6', OUT);
    for (let yy = c.y + 30; yy < c.y + c.h - 2; yy += 6) for (let xx = c.x + 3 + ((yy / 6) % 2) * 3; xx < c.x + c.w - 2; xx += 6) px(xx, yy, 1, 1, '#c8eef6');
    rrect(c.x + 1, c.y, c.w - 2, 14, n ? '#5fc6d9' : '#8fc9d4', OUT);
    text('WAITING', c.x + c.w / 2, c.y + 4, '#14303a', 6, 'center', null);
    const cx = c.x + c.w / 2, cy = c.y + 20;
    rrect(cx - 5, cy - 4, 11, 9, '#fff6e9', OUT);
    px(cx, cy, 1, 1, '#2a2140');
    const s = Math.floor(t / 1000) % 8, H8 = [[0, -3], [2, -2], [3, 0], [2, 2], [0, 3], [-2, 2], [-3, 0], [-2, -2]];
    const [hx, hy] = H8[s];
    px(cx + Math.sign(hx), cy + Math.sign(hy), 1, 1, '#ff5a6e'); px(cx + hx, cy + hy, 1, 1, '#ff5a6e');
    px(cx, cy - 2, 1, 2, '#2a2140');
    if (n) { rrect(c.x + c.w - 9, c.y + 15, 9, 9, '#ffd23f', OUT); text(String(n), c.x + c.w - 4.5, c.y + 16, '#2a2140', 6, 'center', null); }
  }
  function drawDoor(t) {
    const d = layout.door?.rect;
    if (!d) return;
    const opening = leaving.size > 0 || travelers.some((tr) => performance.now() - tr.t0 < 1500 && tr.to === state.officeId);
    rrect(d.x - 2, d.y - 2, d.w + 4, d.h + 3, '#8a5a3c', OUT);
    px(d.x, d.y, d.w, d.h, opening ? '#2a2140' : '#c98b5a');
    if (!opening) { px(d.x + 2, d.y + 2, d.w - 4, d.h / 2 - 3, '#d9a06b'); px(d.x + 2, d.y + d.h / 2 + 1, d.w - 4, d.h / 2 - 3, '#d9a06b'); px(d.x + d.w - 5, d.y + d.h / 2, 2, 2, '#ffd27a'); }
    else { px(d.x + 1, d.y + 1, 3, d.h - 1, '#c98b5a'); }
    text('EXIT', d.x + d.w / 2, d.y - 9, '#2a2140', 6, 'center', null);
  }

  // ---------- the city: every office as a building around the Monument ----------
  function cityLayout() {
    const others = world.offices.filter((o) => o.id !== 'hq');
    const cx = W / 2, cy = H / 2 - 4;
    const bw = wide ? 70 : 70, bh = wide ? 50 : 60;
    // Two streets of buildings (top + bottom) with the Monument square in between;
    // on a wide pane the Monument takes the middle column instead.
    const half = Math.ceil(others.length / 2);
    const rowsY = wide ? [10, H - bh - 22] : [14, H - bh - 22];
    const b = others.map((o, i) => {
      const row = i < half ? 0 : 1, idx = row ? i - half : i, count = row ? others.length - half : half;
      let x;
      if (wide) {
        const slots = count + 1, mid = Math.floor(slots / 2), slot = idx >= mid ? idx + 1 : idx;
        x = Math.round(12 + slot * ((W - 24 - bw) / Math.max(1, slots - 1)));
      } else x = Math.round(14 + idx * ((W - 28 - bw) / Math.max(1, count - 1)));
      const y = rowsY[row];
      return { office: o, x, y, w: bw, h: bh, door: { x: x + bw / 2, y: y + bh + 2 } };
    });
    const hq = world.offices.find((o) => o.id === 'hq');
    const mon = hq ? { office: hq, x: cx - 30, y: cy - 34, w: 60, h: 62, door: { x: cx, y: cy + 30 } } : null;
    return { buildings: b, monument: mon, cx, cy };
  }
  function buildingFor(id, city) { return id === 'hq' ? city.monument : city.buildings.find((b) => b.office.id === id); }

  function drawCityFrame(t) {
    const city = cityLayout();
    // Zoom: from the whole city into one building (or back out).
    let k = 0, target = null;
    if (anim && (anim.kind === 'in' || anim.kind === 'out')) {
      const raw = Math.min(1, (t - anim.t0) / 480);
      const e = raw < 0.5 ? 2 * raw * raw : 1 - Math.pow(-2 * raw + 2, 2) / 2;
      k = anim.kind === 'in' ? e : 1 - e;
      target = buildingFor(anim.officeId, city);
      if (raw >= 1) {
        if (anim.kind === 'in') { state.mode = 'office'; state.officeId = anim.officeId; remember({ mode: 'office', officeId: anim.officeId }); applyOffice(); relayout(); renderAll(); anim = { kind: 'enter', t0: t }; }
        else anim = null;
      }
    }
    ctx.save();
    if (target && k > 0) {
      const s = 1 + k * (Math.min(W / target.w, H / target.h) - 1);
      const tx = target.x + target.w / 2, ty = target.y + target.h / 2;
      ctx.translate(W / 2, H / 2); ctx.scale(s, s); ctx.translate(-(W / 2 + (tx - W / 2) * k), -(H / 2 + (ty - H / 2) * k));
    }
    // Grass, paths to the monument.
    px(0, 0, W, H, '#8fcf86');
    for (let y = 0; y < H; y += 7) for (let x = (y * 3) % 11; x < W; x += 11) px(x, y, 1, 2, '#7fbf76');
    for (const bl of city.buildings) path2(bl.door.x, bl.door.y, city.cx, city.cy + 26);
    rrect(city.cx - 44, city.cy - 6, 88, 46, '#e9dcc0', '#c9b893');
    for (const bl of city.buildings) drawBuilding(bl, t);
    if (city.monument) drawMonument(city.monument, t);
    // People walking between offices.
    for (let i = travelers.length - 1; i >= 0; i--) {
      const tr = travelers[i], dur = 2600, q = (performance.now() - tr.t0) / dur;
      if (q >= 1) { travelers.splice(i, 1); continue; }
      const a = buildingFor(tr.from, city), b = buildingFor(tr.to, city);
      if (!a || !b) continue;
      const mid = { x: city.cx, y: city.cy + 26 };
      const pt = q < 0.5 ? lerpPt(a.door, mid, q * 2) : lerpPt(mid, b.door, (q - 0.5) * 2);
      drawPerson(tr.p, pt.x, pt.y, { walking: true, frame: Math.floor(t / 150) % 2, hop: Math.floor(t / 150) % 2 });
    }
    ctx.restore();
    if (state.mode === 'city' && !anim) drawCityLegend();
    if (state.mode === 'city' && !anim) text('CLICK AN OFFICE TO GO INSIDE', W - 6, 5, '#2a5e28', 6, 'right', null);
  }
  const lerpPt = (a, b, q) => ({ x: a.x + (b.x - a.x) * q, y: a.y + (b.y - a.y) * q });
  function path2(x1, y1, x2, y2) {
    const n = Math.ceil(Math.hypot(x2 - x1, y2 - y1) / 2);
    for (let i = 0; i <= n; i++) { const x = x1 + (x2 - x1) * (i / n), y = y1 + (y2 - y1) * (i / n); px(x - 3, y - 3, 7, 7, '#e9dcc0'); }
  }
  // How busy an office is right now: bosses working + their workers working.
  function officeActivity(id) {
    const ppl = [...world.people.values()].filter((p) => p.officeId === id);
    const workers = ppl.reduce((n, p) => n + (p.team || []).filter((w) => w.status === 'working').length, 0);
    return { busy: ppl.filter((p) => p.status === 'working').length + workers, needs: ppl.some((p) => p.status === 'needs'), people: ppl.length };
  }
  // One status color per person, used for the little dots on the city buildings.
  const DOT = { working: '#6c9cff', podium: '#ffd23f', needs: '#ff5a6e', done: '#5fd98a', idle: '#c9bde6', watch: '#5fc6d9' };
  function dotKind(p) {
    if (p.status === 'needs') return 'needs';
    if (isWatching(p)) return 'watch';
    if (isAnswer(p)) return 'podium';
    if (p.status === 'done') return 'done';
    if (p.status === 'working' || (p.team || []).some((w) => w.status === 'working')) return 'working';
    return 'idle';
  }
  function drawDot(p, hx, hy, t) {
    const k = dotKind(p);
    rrect(hx, hy - 6, 6, 6, DOT[k], OUT);
    // Working dots blink a light so a busy building reads at a glance.
    if (k === 'working' && Math.floor(t / 400 + hash(p.id)) % 2) px(hx + 2, hy - 4, 2, 2, '#e6efff');
    if (k === 'podium') px(hx + 2, hy - 5, 2, 3, '#8a5a12');
  }
  function drawCityLegend() {
    const items = [['working', 'WORKING'], ['podium', 'PODIUM ANSWER'], ['needs', 'NEEDS YOU'], ['watch', 'WAITING'], ['done', 'DONE']];
    let x = 6; const y = H - 13;
    rrect(3, y - 3, items.reduce((n, [, l]) => n + l.length * 6 + 16, 4), 13, 'rgba(42,33,64,.82)', null);
    for (const [k, l] of items) { rrect(x + 1, y, 6, 6, DOT[k], OUT); text(l, x + 10, y, '#fff6e9', 6, 'left', null); x += l.length * 6 + 16; }
  }
  function cityPeople(id) { return [...world.people.values()].filter((p) => p.officeId === id); }
  function drawBuilding(bl, t) {
    const o = bl.office, th = THEMES[o.style] || THEMES.blueprint, { x, y, w, h } = bl;
    const hov = state.hover?.building === o.id;
    const act = officeActivity(o.id);
    if (act.busy) {
      // Being worked in: a pulsing glow, a busy counter and smoke from the roof.
      const pulse = 0.35 + 0.35 * Math.sin(t / 260);
      ctx.fillStyle = `rgba(255, 226, 120, ${pulse})`; ctx.fillRect(x - 5, y + 10, w + 10, h - 6);
      for (let i = 0; i < 3; i++) { const q = ((t / 1400 + i / 3) % 1); const sy = y - 2 - q * 16, sx = x + w - 14 + Math.sin(q * 6 + i) * 3; ctx.globalAlpha = 1 - q; rrect(sx, sy, 5 + q * 4, 4 + q * 3, '#f4f0ff', null); ctx.globalAlpha = 1; }
    }
    const wall = { sherwood: '#8a5a3c', home: '#ffd9cf', toybox: '#ffc2e2', cafe: '#b8704a', neon: '#2a1a4a', lab: '#e8f7f5', terminal: '#14241a', blueprint: '#3a64a8' }[o.style] || '#b39dff';
    const roof = { sherwood: '#3f7a35', home: '#e0707a', toybox: '#a98bff', cafe: '#7a3a28', neon: '#ff4fd8', lab: '#5fc9bf', terminal: '#2ecc71', blueprint: '#22406e' }[o.style] || '#6a5a8f';
    px(x + 3, y + h - 2, w, 4, 'rgba(30,18,45,.25)');
    rrect(x, y + 16, w, h - 16, wall, OUT);
    // Roof by style.
    if (o.style === 'sherwood') { for (let i = 0; i < 16; i++) px(x - 3 + i, y + 16 - i, w + 6 - i * 2, 1, roof); px(x + w / 2 - 2, y - 3, 4, 6, '#3f7a35'); }
    else if (o.style === 'toybox') { rrect(x - 2, y + 6, w + 4, 12, roof, OUT); rrect(x + 6, y, 10, 10, '#d9a06b', OUT); rrect(x + w - 16, y, 10, 10, '#d9a06b', OUT); }
    else if (o.style === 'cafe') { rrect(x - 2, y + 8, w + 4, 9, roof, OUT); for (let i = 0; i < w; i += 8) px(x + i, y + 17, 4, 4, '#fff1dc'); }
    else if (o.style === 'neon') { rrect(x - 1, y + 8, w + 2, 9, '#1a1030', OUT); const on = Math.floor(t / 600) % 2; text('ON AIR', x + w / 2, y + 10, on ? '#ff4fd8' : '#4fe3ff', 6, 'center', null); }
    else if (o.style === 'home') { for (let i = 0; i < 14; i++) px(x + i * 2.6 - 2, y + 16 - i, w + 4 - i * 5.2, 1, roof); px(x + w - 16, y + 2, 5, 8, '#8a5a3c'); }
    else { rrect(x - 2, y + 9, w + 4, 8, roof, OUT); }
    // Windows: lit when someone is working.
    const ppl = cityPeople(o.id), busy = ppl.some((p) => p.status === 'working');
    const lit = busy ? '#ffe08a' : o.style === 'neon' || o.style === 'terminal' ? '#3a2a5a' : '#a8dcff';
    for (let r = 0; r < 2; r++) for (let c2 = 0; c2 < 3; c2++) { const wx = x + 7 + c2 * ((w - 20) / 2), wy = y + 22 + r * 12; rrect(wx, wy, 8, 7, lit, OUT); }
    // Door.
    px(x + w / 2 - 5, y + h - 13, 10, 13, '#5c3a28'); px(x + w / 2 + 2, y + h - 7, 1, 1, '#ffd27a');
    // Sign.
    const name = o.name.toUpperCase();
    const label = name.length > 13 ? name.slice(0, 12) + '…' : name;
    const lw = label.length * 6 + 8;
    rrect(x + w / 2 - lw / 2, y + h + 4, lw, 11, hov ? '#ffd27a' : '#2a2140', OUT);
    text(label, x + w / 2, y + h + 6, hov ? '#2a2140' : '#fff6e9', 6, 'center', null);
    // Who's inside: little heads, red ! if someone needs you.
    ppl.slice(0, 5).forEach((p, i) => {
      const hx = x + 6 + i * 8, hy = y + h - 4;
      drawDot(p, hx, hy, t);
    });
    if (act.busy) { const lbl = `⚙${act.busy}`; rrect(x - 4, y + 8, 22, 11, '#ffd23f', OUT); text(String(act.busy), x + 11, y + 10, '#2a2140', 6, 'center', null); px(x - 1, y + 11, 4, 4, '#2a2140'); px(x, y + 12, 2, 2, '#ffd23f'); }
    if (ppl.some((p) => p.status === 'needs')) { const bob = Math.round(Math.sin(t / 160) * 2); rrect(x + w - 10, y - 4 + bob, 9, 10, '#ff5a6e', OUT); text('!', x + w - 5.5, y - 2 + bob, '#fff6e9', 6, 'center', null); }
    if (hov) { ctx.strokeStyle = '#ffd27a'; ctx.lineWidth = 1; ctx.strokeRect(x - 3.5, y - 3.5, w + 7, h + 7); }
  }
  function drawMonument(m, t) {
    const hov = state.hover?.building === 'hq';
    drawStatue(m.x + m.w / 2, m.y + m.h - 6, t, 2);
    // Books stacked around the base: the ultimate context.
    const cols = ['#ff8a5c', '#6c9cff', '#ff8fbf', '#b39dff', '#7fd6a0', '#ffcc66'];
    for (let i = 0; i < 6; i++) { px(m.x - 8 + i * 3, m.y + m.h - 14 - (i % 2) * 2, 2, 8 + (i % 2) * 2, cols[i]); px(m.x + m.w - 10 + i * 3, m.y + m.h - 14 - ((i + 1) % 2) * 2, 2, 8 + ((i + 1) % 2) * 2, cols[5 - i]); }
    const lw = 92;
    rrect(m.x + m.w / 2 - lw / 2, m.y + m.h + 6, lw, 11, hov ? '#ffd27a' : '#8a5a12', OUT);
    text("THE MONUMENT", m.x + m.w / 2, m.y + m.h + 8, hov ? '#2a2140' : '#fff1a8', 6, 'center', null);
    cityPeople('hq').slice(0, 6).forEach((p, i) => { const hx = m.x + 4 + i * 9, hy = m.y + m.h + 24; drawDot(p, hx, hy, t); });
    if (hov) { ctx.strokeStyle = '#ffd27a'; ctx.strokeRect(m.x - 3.5, m.y - 3.5, m.w + 7, m.h + 7); }
  }
  function cityHit(pt) {
    const city = cityLayout();
    for (const b of [...city.buildings, city.monument].filter(Boolean)) if (pt.x >= b.x - 3 && pt.x <= b.x + b.w + 3 && pt.y >= b.y - 6 && pt.y <= b.y + b.h + 16) return { building: b.office.id };
    return null;
  }
  function goCity() {
    if (state.mode === 'city') return;
    anim = { kind: 'out', officeId: state.officeId, t0: performance.now() };
    state.mode = 'city'; remember({ mode: 'city' }); applyOffice(); renderAll();
  }
  function enterOffice(id) {
    if (anim) return;
    anim = { kind: 'in', officeId: id, t0: performance.now() };
  }
  function renderAll() { renderRoster(); fillRooms(); renderDetail(); renderLibrary(); renderChips(); renderTodo(); }

  function moveToward(v, tg, dt, speed) {
    const dx = tg.x - v.x, dy = tg.y - v.y, dist = Math.hypot(dx, dy);
    v.ft = (v.ft || 0) + dt; if (v.ft > 0.15) { v.ft = 0; v.frame ^= 1; }
    if (dist > 0.8) { const st = Math.min(dist, speed * dt); v.x += (dx / dist) * st; v.y += (dy / dist) * st; v.arrived = false; return false; }
    v.x = tg.x; v.y = tg.y; v.arrived = true; return true;
  }
  function drawWorker(it, v, t) {
    const g = v.ghost || {};
    const w = it.w?.status ? it.w : g.w || {};
    const boss = it.boss || g.boss;
    const fake = { id: it.key, hair: ['#5b3a29', '#2b2233', '#e0893a', '#f2d06b', '#a0522d', '#8e7cc3'][hash(it.key) % 6], brain: 'claude', roomId: boss?.roomId };
    const sitting = v.arrived && v.target?.sit;
    ctx.save(); ctx.translate(v.x, v.y); ctx.scale(0.8, 0.8); ctx.translate(-v.x, -v.y);
    drawPerson(fake, v.x, v.y, { walking: !v.arrived, typing: sitting && w.status === 'working', frame: v.frame, hop: !v.arrived && v.frame ? 1 : 0, worker: true });
    ctx.restore();
    if (sitting) drawDesk(v.target.desk, w.status === 'working', state.rooms.find((r) => r.id === boss?.roomId)?.color || '#6c9cff', t);
    if (w.status === 'reporting' && v.arrived) {
      const bob = Math.round(Math.sin(t / 200) * 1.5);
      rrect(v.x - 5, v.y - 26 + bob, 10, 11, '#fff6e9', OUT); px(v.x - 3, v.y - 24 + bob, 6, 1, '#8a8aa8'); px(v.x - 3, v.y - 22 + bob, 6, 1, '#8a8aa8'); px(v.x - 3, v.y - 20 + bob, 4, 1, '#8a8aa8');
    } else if (w.status === 'working' && sitting) {
      const n = Math.floor(t / 320 + hash(it.key)) % 4;
      for (let i = 0; i < n; i++) px(v.x - 3 + i * 3, v.y - 22, 2, 2, '#ffd23f');
    }
    if (state.hover?.worker === it.key) { rrect(v.x - 4, v.y + 3, 8, 3, '#ffd27a', null); }
  }

  // ---------- main loop ----------
  let last = performance.now();
  function frame(t) {
    const dt = Math.min(0.05, (t - last) / 1000); last = t;
    if (!layout) relayout();
    if (state.mode === 'city' || anim?.kind === 'in' || anim?.kind === 'out') { drawCityFrame(t); requestAnimationFrame(frame); return; }
    const fade = anim?.kind === 'enter' ? Math.min(1, (t - anim.t0) / 260) : 1;
    if (anim?.kind === 'enter' && fade >= 1) anim = null;
    px(0, 0, W, H, theme().bg);
    if (fade < 1) { ctx.save(); const s = 0.92 + 0.08 * fade; ctx.translate(W / 2, H / 2); ctx.scale(s, s); ctx.translate(-W / 2, -H / 2); ctx.globalAlpha = fade; }
    for (const rr of layout.rooms) drawRoom(rr, t);
    drawDone(t);
    drawCorner(t);
    drawDoor(t);
    drawLibrary(t);

    // Move everyone toward where they belong.
    const list = [...state.people.values()].map((p) => {
      let v = view.get(p.id);
      const tg = targetFor(p);
      if (!v) {
        const rr = layout.rooms.find((r) => r.room.id === p.roomId) || layout.rooms[0];
        v = { x: rr ? rr.x + rr.w / 2 : 200, y: rr ? rr.y + rr.h - 4 : 280, frame: 0, ft: 0, queuedAt: Date.now(), blinkAt: t + 1500 + Math.random() * 3000, celebrated: false };
        view.set(p.id, v);
      }
      v.target = tg;
      const dx = tg.x - v.x, dy = tg.y - v.y, dist = Math.hypot(dx, dy);
      if (dist > 0.8) { const s = Math.min(dist, 70 * dt); v.x += (dx / dist) * s; v.y += (dy / dist) * s; v.arrived = false; }
      else { v.x = tg.x; v.y = tg.y; v.arrived = true; }
      v.ft += dt; if (v.ft > 0.15) { v.ft = 0; v.frame ^= 1; }
      if (t > v.blinkAt + 140) v.blinkAt = t + 2200 + Math.random() * 3200;
      if (p.status === 'done' && v.arrived && !v.celebrated) {
        v.celebrated = true;
        for (let i = 0; i < 5; i++) hearts.push({ x: v.x - 6 + Math.random() * 12, y: v.y - 16, vy: 10 + Math.random() * 10, life: 1.4 + Math.random() * 0.6, c: ['#ff6f9c', '#ffb3c4', '#ffd27a'][i % 3] });
      }
      return { p, v };
    }).sort((a, b) => a.v.y - b.v.y);

    // Workers (sub-agents): sit at worker desks, walk over to report, then head out.
    const bossViews = new Map(list.map(({ p, v }) => [p.id, v]));
    const wl = workerList();
    workerTargets(wl, bossViews);
    const live = new Set(wl.map((it) => it.key));
    for (const key of workerView.keys()) if (!live.has(key)) leavingWorkers.add(key);
    const wItems = [];
    for (const it of wl) {
      let v = workerView.get(it.key);
      const bv = bossViews.get(it.boss.id);
      if (!v) { v = { x: bv ? bv.x : layout.door.x, y: bv ? bv.y + 4 : layout.door.y, frame: 0, ft: 0 }; workerView.set(it.key, v); }
      leavingWorkers.delete(it.key);
      v.target = it.target || { x: v.x, y: v.y };
      moveToward(v, v.target, dt, 85);
      wItems.push({ worker: it, v });
    }
    for (const key of [...leavingWorkers]) {
      const v = workerView.get(key);
      if (!v || !layout.door) { workerView.delete(key); leavingWorkers.delete(key); continue; }
      v.target = { x: layout.door.x, y: layout.door.y };
      if (moveToward(v, v.target, dt, 85)) { workerView.delete(key); leavingWorkers.delete(key); continue; }
      wItems.push({ worker: { key, w: { status: 'leaving' }, boss: null, ghost: v.ghost }, v });
    }
    for (const it of wItems) if (it.worker.w) it.v.ghost = it.worker.ghost || { w: it.worker.w, boss: it.worker.boss };
    const all = [...list, ...wItems].sort((a, b) => a.v.y - b.v.y);

    // Chairs go behind people, desks in front of sitting people.
    const used = new Set();
    for (const { v } of all) if (v.arrived && v.target?.sit) used.add(v.target.desk);
    for (const rr of layout.rooms) for (const d of rr.desks) { drawChair(d, rr.room.color); if (!used.has(d)) drawDesk(d, false, rr.room.color, t); }

    for (const item of all) {
      const { p, v } = item;
      if (item.worker) { drawWorker(item.worker, v, t); continue; }
      const sitting = v.arrived && v.target.sit;
      const hop = !v.arrived ? (v.frame ? 1 : 0) : p.status === 'done' && !isWatching(p) ? Math.max(0, Math.round(Math.sin(t / 220 + hash(p.id)) * 3)) : 0;
      drawPerson(p, v.x, v.y, { walking: !v.arrived, typing: sitting && p.status === 'working', frame: v.frame, blink: t > v.blinkAt && t < v.blinkAt + 140, hop, happy: p.status === 'done' });
      if (sitting) drawDesk(v.target.desk, p.status === 'working' || (p.team || []).some((w) => w.status === 'working'), state.rooms.find((r) => r.id === p.roomId)?.color || '#6c9cff', t, p.name);
      if (sitting && v.target.desk.boss && hasTeam(p)) { const n = p.team.filter((w) => w.status === 'working').length; if (n) { rrect(v.x + 8, v.y - 24, 13, 8, '#ffd23f', OUT); text(String(n), v.x + 14.5, v.y - 23, '#2a2140', 6, 'center', null); } }
      bubble(v.x, v.y - hop + (sitting ? 2 : 0), isAnswer(p) && v.arrived ? 'answer' : isWatching(p) && v.arrived ? 'watch' : p.status, t);
      if (state.selected === p.id || state.hover?.person === p.id) {
        const a = Math.round(Math.sin(t / 150) * 2);
        const ay = v.y - (p.status === 'needs' || p.status === 'done' ? 44 : 34) + a;
        px(v.x - 3, ay, 7, 2, '#ffd27a'); px(v.x - 2, ay + 2, 5, 1, '#ffd27a'); px(v.x - 1, ay + 3, 3, 1, '#ffd27a'); px(v.x, ay + 4, 1, 1, '#ffd27a');
        const w = p.name.length * 6 + 6;
        rrect(v.x - w / 2, v.y + 4, w, 9, '#2a2140', OUT);
        text(p.name, v.x, v.y + 6, '#fff6e9', 6, 'center', null);
      }
    }

    for (const rr of layout.rooms) drawPodium(rr, t);

    // People heading out the door to another office.
    for (const [id, p] of leaving) {
      const v = view.get(id);
      if (!v || !layout.door) { leaving.delete(id); continue; }
      const tg = layout.door, dx = tg.x - v.x, dy = tg.y - v.y, dist = Math.hypot(dx, dy);
      if (dist < 1.5) { leaving.delete(id); if (!state.people.has(id)) view.delete(id); continue; }
      const st = Math.min(dist, 80 * dt); v.x += (dx / dist) * st; v.y += (dy / dist) * st;
      v.ft += dt; if (v.ft > 0.15) { v.ft = 0; v.frame ^= 1; }
      drawPerson(p, v.x, v.y, { walking: true, frame: v.frame, hop: v.frame ? 1 : 0 });
      const to = world.people.get(id)?.officeId;
      const lbl = `→ ${officeName(to).toUpperCase().slice(0, 14)}`;
      const w = lbl.length * 6 + 6;
      rrect(v.x - w / 2, v.y - 32, w, 9, '#2a2140', OUT); text(lbl, v.x, v.y - 30, '#ffd27a', 6, 'center', null);
    }

    // Floating hearts.
    for (let i = hearts.length - 1; i >= 0; i--) {
      const h = hearts[i];
      h.y -= h.vy * dt; h.x += Math.sin(t / 200 + i) * 0.2; h.life -= dt;
      if (h.life <= 0) { hearts.splice(i, 1); continue; }
      ctx.globalAlpha = Math.min(1, h.life);
      heart(Math.round(h.x), Math.round(h.y), h.c);
      ctx.globalAlpha = 1;
    }
    drawConfetti(dt);
    if (fade < 1) ctx.restore();
    requestAnimationFrame(frame);
  }

  // ---------- canvas input ----------
  function worldPos(e) {
    const r = canvas.getBoundingClientRect();
    return { x: ((e.clientX - r.left) / r.width) * W, y: ((e.clientY - r.top) / r.height) * H, sx: e.clientX - r.left, sy: e.clientY - r.top };
  }
  function hit(pt) {
    let best = null;
    for (const p of state.people.values()) {
      const v = view.get(p.id); if (!v) continue;
      if (pt.x >= v.x - 7 && pt.x <= v.x + 7 && pt.y >= v.y - 20 && pt.y <= v.y + 2) best = { person: p.id };
    }
    if (best) return best;
    for (const rr of layout?.rooms || []) {
      const pd = rr.podium;
      if (pd && pt.x >= pd.x - 3 && pt.x <= pd.x + pd.w + 3 && pt.y >= pd.y - 6 && pt.y <= pd.y + pd.h + 2) {
        const p = [...state.people.values()].find((x) => isAnswer(x) && x.roomId === rr.room.id);
        if (p) return { podium: p.id };
      }
    }
    for (const [key, v] of workerView) if (pt.x >= v.x - 6 && pt.x <= v.x + 6 && pt.y >= v.y - 16 && pt.y <= v.y + 2) return { worker: key };
    if (kioskRect && curOffice()?.id === 'hq' && pt.x >= kioskRect.x && pt.x <= kioskRect.x + kioskRect.w && pt.y >= kioskRect.y && pt.y <= kioskRect.y + kioskRect.h) return { kiosk: true };
    const cn = layout?.corner;
    if (cn && pt.x >= cn.x && pt.x <= cn.x + cn.w && pt.y >= cn.y && pt.y <= cn.y + 26) return { corner: true };
    const lb = layout?.lib;
    for (const b of lb?.books || []) if (pt.x >= b.x - 1 && pt.x <= b.x + b.w + 1 && pt.y >= b.y && pt.y <= b.y + b.h) return { spine: b };
    if (lb && pt.x >= lb.x && pt.x <= lb.x + lb.w && pt.y >= lb.y && pt.y <= lb.y + lb.h) return { bookcase: true };
    return null;
  }
  canvas.addEventListener('mousemove', (e) => {
    const pt = worldPos(e);
    state.hover = state.mode === 'city' ? cityHit(pt) : hit(pt);
    if (state.hover?.building) {
      const o = world.offices.find((x) => x.id === state.hover.building);
      const ppl = [...world.people.values()].filter((p) => p.officeId === o.id);
      const nb = world.books.filter((b) => b.kind !== 'JOURNAL' && (o.id === 'hq' || (b.offices || []).includes(o.id))).length;
      tooltip.innerHTML = `<b>${esc(o.name)}</b> · ${ppl.length} ${ppl.length === 1 ? 'person' : 'people'} · ${nb} books<br>${o.id === 'hq' ? 'Global context for every office' : esc((o.folders || []).slice(0, 3).join(', ') || 'no folders yet')}`;
      tooltip.hidden = false; canvas.style.cursor = 'pointer';
      const stage = document.getElementById('stage').getBoundingClientRect(), cr = canvas.getBoundingClientRect();
      tooltip.style.left = Math.max(0, Math.min(cr.left - stage.left + pt.sx + 14, stage.width - 280)) + 'px';
      tooltip.style.top = cr.top - stage.top + pt.sy + 16 + 'px';
      return;
    }
    if (!state.hover) { tooltip.hidden = true; canvas.style.cursor = 'default'; return; }
    canvas.style.cursor = 'pointer';
    if (state.hover.worker) {
      const v = workerView.get(state.hover.worker), it = workerList().find((x) => x.key === state.hover.worker);
      const w = it?.w || v?.ghost?.w || {}, boss = it?.boss || v?.ghost?.boss;
      tooltip.innerHTML = `<b>${esc(w.desc || 'Worker')}</b> <span style="color:#ffd23f">${esc(w.type || 'sub-agent')}</span><br>${boss ? `Works for ${esc(boss.name)} · ` : ''}${esc(w.status === 'reporting' ? 'Reporting back to the boss' : w.activity || 'Heading out')}`;
    } else if (state.hover.kiosk) {
      const all = [...world.people.values()], nd = all.filter((p) => p.status === 'needs').length;
      tooltip.innerHTML = `<b>Directory</b> · ${all.length} agents${nd ? ` · <span style="color:#ff5a6e">${nd} need you</span>` : ''}<br>Click to see who's doing what and jump to them`;
    } else if (state.hover.corner) {
      const w = [...state.people.values()].filter(isWatching);
      tooltip.innerHTML = `<b>Waiting Corner</b> · agents watching for something (a text, a deploy, a timer)<br>${w.length ? w.map((p) => `${esc(p.name)}: ${esc(p.watch.what)}`).join('<br>') : 'Nobody is waiting right now'}`;
    } else if (state.hover.podium) {
      const p = state.people.get(state.hover.podium);
      tooltip.innerHTML = `<b>${esc(p.name)}'s answer</b><br>Click to read it big and reply`;
    } else if (state.hover.person) {
      const p = state.people.get(state.hover.person);
      tooltip.innerHTML = `<b>${esc(p.name)}</b> · ${p.brainLabel} · ${esc(roomName(p.roomId))}<br>${esc(statusText(p))}`;
    } else if (state.hover.spine?.book) {
      const b = state.hover.spine.book;
      tooltip.innerHTML = `<b>${esc(b.title)}</b> <span style="color:#c9bde6">${esc(b.kind)}</span><br>${esc(b.rel)}`;
    } else if (state.hover.spine?.secret) {
      const sct = state.hover.spine.secret;
      tooltip.innerHTML = `<b>${esc(sct.name)}</b> <span style="color:#c9bde6">${sct.keys.length} keys</span><br>${esc(sct.rel)}`;
    } else {
      tooltip.innerHTML = `<b>Library</b> · ${state.books.length} books, ${state.secrets.length} secrets<br>Click to ${document.getElementById('library').hidden ? 'open' : 'close'} the library`;
    }
    tooltip.hidden = false;
    const stage = document.getElementById('stage').getBoundingClientRect();
    const cr = canvas.getBoundingClientRect();
    tooltip.style.left = Math.max(0, Math.min(cr.left - stage.left + pt.sx + 14, stage.width - 280)) + 'px';
    tooltip.style.top = cr.top - stage.top + pt.sy + 16 + 'px';
  });
  canvas.addEventListener('mouseleave', () => { state.hover = null; tooltip.hidden = true; });
  canvas.addEventListener('click', (e) => {
    if (state.mode === 'city') { const b = cityHit(worldPos(e)); if (b) enterOffice(b.building); return; }
    const h = hit(worldPos(e));
    if (h?.person) openPerson(h.person);
    else if (h?.podium) openAnswer(h.podium);
    else if (h?.spine?.book) openMd(h.spine.book);
    else if (h?.spine?.secret) openEnv(h.spine.secret);
    else if (h?.bookcase) toggleLibrary();
    else if (h?.kiosk) openDirectory();
  });

  // The library panel pops up / goes away when you click the bookcase (remembered).
  const libEl = document.getElementById('library');
  function toggleLibrary(open = libEl.hidden) {
    libEl.hidden = !open;
    try { vscode.setState({ ...(vscode.getState() || {}), libOpen: open }); } catch {}
    if (open) requestAnimationFrame(() => libEl.scrollIntoView({ behavior: 'smooth', block: 'start' }));
  }
  libEl.hidden = !(vscode.getState() || {}).libOpen;
  document.getElementById('libClose').addEventListener('click', () => toggleLibrary(false));

  // ---------- roster + detail ----------
  const esc = (s) => String(s ?? '').replace(/[&<>"]/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' }[c]));
  const roomName = (id) => state.rooms.find((r) => r.id === id)?.name || '?';
  const STATUS_LABEL = { working: 'WORKING', needs: 'NEEDS YOU', done: 'DONE', idle: 'CHILLING' };
  function statusText(p) {
    if (p.status === 'needs') return `Needs you: ${p.ask?.title || p.needText || 'check my terminal'}. Click me to answer`;
    if (isWatching(p)) return `In the Waiting Corner: ${p.watch.what}. Click me to check in`;
    if (isAnswer(p)) return 'Answered at the podium. Click me to read it big';
    if (p.status === 'done') return 'Done! Click me ♥';
    if (p.status === 'idle') return p.brain === 'none' ? 'Empty terminal. Start claude or codex in me!' : 'At my desk. Click me to see my last reply';
    return p.activity || 'Working…';
  }

  function renderRoster() {
    const el = document.getElementById('roster');
    const people = [...state.people.values()].sort((a, b) => a.createdAt - b.createdAt);
    if (!people.length) { el.innerHTML = `<div class="empty">${state.mode === 'city' ? 'Nobody is working yet.' : 'This office is empty. Hit <b>+ HIRE</b>, or start claude in a terminal and give it work for this office.'}</div>`; return; }
    el.innerHTML = people.map((p) => {
      const room = state.rooms.find((r) => r.id === p.roomId);
      return `<div class="card ${state.selected === p.id ? 'sel' : ''}" data-id="${p.id}" style="--c:${room?.color || '#888'}">
        <div class="top"><span>${esc(p.name)}</span><span><span class="chip brain-${p.brain}">${p.brainLabel.toUpperCase()}</span> <span class="chip ${p.status}">${STATUS_LABEL[p.status] || p.status}</span></span></div>
        <div class="act">${esc(state.mode === 'city' ? officeName(p.officeId) : roomName(p.roomId))} · ${esc(statusText(p))}</div>${teamLine(p)}</div>`;
    }).join('');
    el.querySelectorAll('.card[data-id]').forEach((c) => c.addEventListener('click', () => openPerson(c.dataset.id)));
  }

  function teamLine(p) {
    const team = p.team || [];
    if (!team.length) return '';
    const working = team.filter((w) => w.status === 'working').length, reporting = team.length - working;
    return `<div class="team">⛑ ${working ? `${working} worker${working === 1 ? '' : 's'} out` : ''}${working && reporting ? ' · ' : ''}${reporting ? `${reporting} reporting back` : ''}</div>`;
  }
  // Office chips in the top bar: which offices are being worked in right now.
  function renderChips() {
    const el = document.getElementById('officeChips');
    if (!el) return;
    el.innerHTML = world.offices.map((o) => {
      const a = officeActivity(o.id);
      const cls = a.needs ? 'needs' : a.busy ? 'busy' : a.people ? 'here' : '';
      const short = o.id === 'hq' ? 'HQ' : o.name.split(/\s+/)[0].toUpperCase().slice(0, 9);
      return `<button class="ochip ${cls} ${state.mode === 'office' && o.id === state.officeId ? 'cur' : ''}" data-o="${o.id}" title="${esc(o.name)}${a.busy ? ` · ${a.busy} working` : ''}${a.needs ? ' · needs you' : ''}"><i></i>${esc(short)}${a.busy ? ` <b>${a.busy}</b>` : ''}</button>`;
    }).join('');
  }
  document.getElementById('officeChips')?.addEventListener('click', (e) => {
    const b = e.target.closest('.ochip'); if (!b) return;
    const id = b.dataset.o;
    if (state.mode === 'city') { enterOffice(id); return; }
    if (id === state.officeId) return;
    state.officeId = id; remember({ officeId: id }); applyOffice(); relayout(); renderAll(); anim = { kind: 'enter', t0: performance.now() };
  });
  function select(id) { state.selected = id; renderRoster(); renderDetail(); }
  function renderDetail() {
    const p = world.people.get(state.selected);
    const box = document.getElementById('detail');
    box.hidden = !p;
    if (!p) return;
    document.getElementById('dName').textContent = p.name;
    document.getElementById('dMeta').innerHTML = `<span class="chip brain-${p.brain}">${p.brainLabel.toUpperCase()}</span> ${esc(officeName(p.officeId))}${p.task ? ' · ' + esc(p.task.slice(0, 90)) : ''}`;
    const os = document.getElementById('officeSel');
    os.innerHTML = world.offices.map((o) => `<option value="${o.id}">${esc(o.name)}</option>`).join('');
    os.value = p.officeId;
    const pr = world.offices.find((o) => o.id === p.officeId)?.rooms || [];
    document.getElementById('dAct').textContent = p.status === 'working' ? p.activity || 'Working…' : p.status === 'idle' ? 'Relaxing at my desk' : '';
    const needs = document.getElementById('dNeeds');
    needs.hidden = p.status !== 'needs';
    needs.textContent = `I need you! ${p.needText || 'Check my terminal.'}`;
    document.getElementById('dChat').hidden = p.status !== 'done';
    document.getElementById('dSummary').textContent = p.summary || 'All done!';
    document.getElementById('backBtn').hidden = p.status !== 'done';
    document.getElementById('readBtn').hidden = !isAnswer(p);
    const mv = document.getElementById('moveSel');
    mv.innerHTML = pr.map((r) => `<option value="${r.id}">${esc(r.name)}</option>`).join('');
    mv.value = p.roomId;
  }
  document.getElementById('moveSel').addEventListener('change', (e) => state.selected && send({ t: 'move', id: state.selected, roomId: e.target.value }));
  document.getElementById('termBtn').addEventListener('click', () => state.selected && send({ t: 'show', id: state.selected }));
  document.getElementById('officeSel').addEventListener('change', (e) => state.selected && send({ t: 'setOffice', id: state.selected, officeId: e.target.value }));
  document.getElementById('briefBtn').addEventListener('click', () => state.selected && send({ t: 'brief', id: state.selected }));
  document.getElementById('cityBtn').addEventListener('click', () => (state.mode === 'city' ? enterOffice(state.officeId) : goCity()));
  document.getElementById('ctxBtn').addEventListener('click', () => send({ t: 'openContext', officeId: state.officeId }));
  document.getElementById('backBtn').addEventListener('click', () => state.selected && send({ t: 'backToWork', id: state.selected }));
  document.getElementById('readBtn').addEventListener('click', () => state.selected && openAnswer(state.selected));

  // ---------- the podium: read an answer big, reply without the cramped terminal ----------
  const ansDlg = document.getElementById('ansDlg');
  let ansId = null;
  function inline(s) {
    return s.replace(/`([^`]+)`/g, '<code>$1</code>')
      .replace(/\*\*([^*]+)\*\*/g, '<b>$1</b>')
      .replace(/(^|[\s(])\*([^*\s][^*]*)\*/g, '$1<i>$2</i>')
      .replace(/\[([^\]]+)\]\(([^)]+)\)/g, '<u title="$2">$1</u>');
  }
  function mdToHtml(src) {
    const lines = esc(String(src || '')).split('\n');
    const out = [];
    let para = [], list = null;
    const flushPara = () => { if (para.length) out.push(`<p>${inline(para.join('<br>'))}</p>`); para = []; };
    const flushList = () => { if (list) out.push(`<${list.tag}>${list.items.map((x) => `<li>${inline(x)}</li>`).join('')}</${list.tag}>`); list = null; };
    for (let i = 0; i < lines.length; i++) {
      const l = lines[i];
      if (/^\s*```/.test(l)) {
        flushPara(); flushList();
        const code = [];
        while (++i < lines.length && !/^\s*```/.test(lines[i])) code.push(lines[i]);
        out.push(`<pre>${code.join('\n')}</pre>`); continue;
      }
      if (/^\s*\|.*\|\s*$/.test(l)) {
        flushPara(); flushList();
        const rows = [];
        while (i < lines.length && /^\s*\|.*\|\s*$/.test(lines[i])) rows.push(lines[i++]);
        i--;
        const cells = (r) => r.trim().replace(/^\|/, '').replace(/\|$/, '').split('|').map((c) => inline(c.trim()));
        const body = rows.filter((r) => !/^\s*\|?[\s:|-]+\|?\s*$/.test(r));
        const [head, ...rest] = body;
        out.push(`<table><thead><tr>${cells(head).map((c) => `<th>${c}</th>`).join('')}</tr></thead><tbody>${rest.map((r) => `<tr>${cells(r).map((c) => `<td>${c}</td>`).join('')}</tr>`).join('')}</tbody></table>`);
        continue;
      }
      let m;
      if ((m = l.match(/^(#{1,4})\s+(.*)$/))) { flushPara(); flushList(); out.push(`<h${Math.min(4, m[1].length + 1)}>${inline(m[2])}</h${Math.min(4, m[1].length + 1)}>`); continue; }
      if ((m = l.match(/^\s*[-*•]\s+(.*)$/)) || (m = l.match(/^\s*\d+[.)]\s+(.*)$/))) {
        flushPara();
        const tag = /^\s*\d/.test(l) ? 'ol' : 'ul';
        if (!list || list.tag !== tag) { flushList(); list = { tag, items: [] }; }
        list.items.push(m[1]); continue;
      }
      if ((m = l.match(/^\s*&gt;\s?(.*)$/))) { flushPara(); flushList(); out.push(`<blockquote>${inline(m[1]) || '&nbsp;'}</blockquote>`); continue; }
      if (!l.trim()) { flushPara(); flushList(); continue; }
      flushList(); para.push(l);
    }
    flushPara(); flushList();
    return out.join('');
  }
  // Clicking someone opens the big read-and-reply box for anyone running claude or codex:
  // read their last reply (done / at desk), answer what they're waiting on (needs you),
  // or watch them work and stop or redirect them (working). Empty terminals open the terminal.
  function openPerson(id) {
    select(id);
    const p = state.people.get(id) || world.people.get(id);
    if (p && p.brain !== 'none') openAnswer(id);
    else send({ t: 'show', id });
  }
  const STATE_LINE = {
    idle: ['AT DESK', 'Not working right now. Anything you send starts a new turn.'],
    done: ['DONE', 'Finished their last turn.'],
    working: ['WORKING', ''],
    needs: ['NEEDS YOU', ''],
  };
  const live = new Map(); // id -> { text, steps } while they work
  const optBtn = (label, choice, extra = '', cls = '') => `<button type="button" class="btn ${cls}" data-choice="${choice}" ${extra}>${label}</button>`;
  function renderAsk(p) {
    const box = document.getElementById('askBox');
    box.hidden = p.status !== 'needs';
    if (box.hidden) return;
    const a = p.ask, codex = p.brain === 'codex';
    const set = (id, v) => { const el = document.getElementById(id); el.textContent = v || ''; el.hidden = !v; };
    let opts = '', hint = '';
    if (a?.kind === 'question') {
      set('askTitle', a.title); set('askNote', a.detail); set('askDetail', '');
      const simple = !a.multi && !a.more;
      opts = (simple ? a.options.map((o, i) => `<button type="button" class="btn opt" data-choice="option" data-index="${i}"><b>${esc(o.label)}</b>${o.description ? `<span>${esc(o.description)}</span>` : ''}</button>`).join('') : '') + optBtn('NONE OF THESE (ESC)', 'no', '', 'danger');
      hint = simple ? 'To answer in your own words, type below and press NONE OF THESE: it cancels the menu and sends your text.'
        : `${a.more ? 'They asked several questions at once' : 'This one allows several picks'}, which needs the terminal: press BIG TERMINAL. Options: ${a.options.map((o) => o.label).join(' / ')}`;
    } else if (a?.kind === 'plan') {
      set('askTitle', a.title); set('askNote', ''); set('askDetail', a.detail);
      opts = optBtn('YES, GO (AUTO-ACCEPT EDITS)', 'yes', '', 'primary') + optBtn('YES, BUT ASK ME BEFORE EDITS', 'always') + optBtn('NO, KEEP PLANNING', 'no', '', 'danger');
      hint = 'NO sends anything you typed below as feedback on the plan.';
    } else if (a) {
      set('askTitle', a.title); set('askNote', a.note); set('askDetail', a.detail);
      opts = optBtn('YES', 'yes', '', 'primary') + optBtn("YES, DON'T ASK AGAIN", 'always') + optBtn('NO', 'no', '', 'danger');
      hint = `NO sends anything you typed below as instructions instead.${codex ? '' : " \"Don't ask again\" picks their second option (usually: allow this for the rest of the session)."}`;
    } else {
      set('askTitle', p.needText || 'Waiting on you'); set('askNote', codex ? 'ChatGPT approvals: YES = y, ALWAYS = a, NO = Esc.' : "Couldn't read exactly what they're asking (a startup, trust or login prompt?)."); set('askDetail', '');
      opts = codex ? optBtn('YES', 'yes', '', 'primary') + optBtn('ALWAYS', 'always') + optBtn('NO', 'no', '', 'danger')
        : optBtn('PRESS ENTER (DEFAULT CHOICE)', 'enter', '', 'primary') + optBtn('PRESS ESC (CANCEL)', 'esc', '', 'danger');
      hint = 'Not sure what the default is? Open BIG TERMINAL and check before pressing.';
    }
    document.getElementById('askOpts').innerHTML = opts;
    set('askHint', hint);
  }
  document.getElementById('askOpts').addEventListener('click', (e) => {
    const b = e.target.closest('button[data-choice]');
    if (!b || !ansId) return;
    const text = document.getElementById('ansReply').value.trim();
    send({ t: 'answer', id: ansId, choice: b.dataset.choice, index: b.dataset.index != null ? Number(b.dataset.index) : undefined, text });
    document.getElementById('ansReply').value = '';
    document.getElementById('askBox').hidden = true;
  });
  function renderAnswer() {
    const p = world.people.get(ansId);
    if (!p) return;
    const atDesk = p.status === 'idle', working = p.status === 'working', needs = p.status === 'needs';
    const watching = isWatching(p);
    document.getElementById('ansTag').textContent = needs ? 'NEEDS YOU' : watching ? 'WAITING CORNER' : working ? 'AT WORK' : atDesk ? 'DESK' : 'PODIUM';
    document.getElementById('ansWho').textContent = `${p.name} · ${officeName(p.officeId)} · ${roomName(p.roomId)}`;
    const [label, def] = STATE_LINE[p.status] || [String(p.status || '').toUpperCase(), ''];
    const detail = working ? p.activity || 'Working…' : needs ? p.needText || 'Check their terminal' : def;
    const st = document.getElementById('ansState');
    st.className = `ans-state ${watching ? 'watch' : p.status}`;
    st.innerHTML = watching ? `<b>WAITING</b> ${esc(p.watch.what)}${p.watch.since ? ` · since ${esc(new Date(p.watch.since).toLocaleTimeString([], { hour: 'numeric', minute: '2-digit' }))}` : ''}${p.watch.count > 1 ? ` · +${p.watch.count - 1} more` : ''}` : `<b>${esc(label)}</b> ${esc(detail)}`;
    document.getElementById('ansAsk').textContent = p.task ? p.task.slice(0, 160) : '';
    renderAsk(p);
    const mine = [];
    for (const [oid, items] of Object.entries(world.todos || {})) for (const it of items) if (!it.done && (it.assignees || []).includes(p.name)) mine.push(`<b>#${it.id}</b> ${esc(it.text.slice(0, 70))}${oid !== p.officeId ? ` <i>(${esc(officeName(oid))})</i>` : ''}`);
    const at = document.getElementById('ansTodos');
    at.hidden = !mine.length; at.innerHTML = mine.length ? `On their to-do: ${mine.join(' · ')}` : '';
    const lab = document.getElementById('ansLabel'), body = document.getElementById('ansBody');
    if (working) {
      const lv = live.get(p.id);
      lab.hidden = false; lab.textContent = 'LIVE: WHAT THEY\'RE DOING';
      body.innerHTML = (lv?.steps?.length ? `<ul class="steps">${lv.steps.map((x) => `<li>${esc(x)}</li>`).join('')}</ul>` : '') +
        (lv?.text ? `<div class="so-far">${mdToHtml(lv.text)}</div>` : '') || '<p class="muted">Getting the live view…</p>';
    } else {
      const said = String(p.summary || '').trim();
      lab.hidden = !said; lab.textContent = 'LAST THING THEY SAID';
      body.innerHTML = said ? mdToHtml(said) : `<p class="muted">Pulling the last thing they said…</p>`;
      if (!said && peeked !== p.id) { peeked = p.id; send({ t: 'peek', id: p.id }); }
    }
    document.getElementById('ansDesk').hidden = atDesk || needs || working;
    document.getElementById('ansStop').hidden = !working;
    document.getElementById('ansReply').placeholder = needs ? 'Optional: tell them what to do instead. Sent when you press NO.'
      : working ? 'New instructions. SEND queues them for after this step; STOP interrupts first.' : 'Write new instructions here, or a /command like /clear. Cmd+Enter sends it to their terminal.';
    document.getElementById('ansSend').hidden = needs;
    document.getElementById('ansClear').hidden = working || p.brain === 'none';
    document.getElementById('ansCmds').hidden = p.brain === 'none';
    document.getElementById('ansRemote').hidden = p.brain !== 'claude';
  }
  let peeked = null;
  const cmdCache = new Map(); // person id -> [{ name, desc }] their CLI's /commands
  function openAnswer(id) {
    peeked = null;
    ansId = id; state.selected = id; renderRoster(); renderDetail();
    const p = world.people.get(id);
    if (p?.status === 'working' || p?.status === 'needs') send({ t: 'peek', id });
    if (p && p.brain !== 'none') send({ t: 'commands', id });
    closeCmds();
    renderAnswer();
    document.getElementById('ansReply').value = '';
    if (!ansDlg.open) ansDlg.showModal();
    document.getElementById('ansBody').scrollTop = 0;
  }
  // Keep the live view fresh while the box is open on someone working.
  setInterval(() => { const p = ansDlg.open && world.people.get(ansId); if (p?.status === 'working') send({ t: 'peek', id: p.id }); }, 3000);
  function sendReply() {
    const box = document.getElementById('ansReply');
    const text = box.value.trim();
    if ((!text && !ansShots.has()) || !ansId) return;
    if (world.people.get(ansId)?.status === 'needs' && !text.startsWith('/')) return; // answer with the YES / NO buttons, never type into their menu
    const id = ansId;
    ansShots.ready(() => {
      send({ t: 'reply', id, text, images: ansShots.paths() });
      box.value = ''; ansShots.clear();
      ansDlg.close();
    });
  }
  document.getElementById('ansStop').addEventListener('click', () => {
    if (!ansId) return;
    const box = document.getElementById('ansReply');
    send({ t: 'stop', id: ansId, text: box.value.trim() });
    box.value = '';
  });
  document.getElementById('ansSend').addEventListener('click', sendReply);

  // ---------- slash commands: autocomplete while typing "/…", plus a COMMANDS picker ----------
  // Enter or click runs the highlighted command, Tab just fills it in (to add arguments), Esc closes.
  const cmdMenu = document.getElementById('cmdMenu');
  const cmdState = { open: false, items: [], sel: 0, all: false };
  const ALIASES = { claude: { '/remote': '/remote-control', '/rc': '/remote-control', '/new': '/clear', '/reset': '/clear' }, codex: { '/clear': '/new', '/reset': '/new' } };
  function cmdQuery() { const v = document.getElementById('ansReply').value; return /^\/\S*$/.test(v) ? v.toLowerCase() : null; }
  function filterCmds(q) {
    const p = world.people.get(ansId);
    const list = cmdCache.get(ansId) || [];
    if (!q || q === '/') return list;
    const a = ALIASES[p?.brain === 'codex' ? 'codex' : 'claude'][q];
    const bare = q.slice(1);
    const rank = (c) => { const n = c.name.toLowerCase(); return n === a ? -1 : n.startsWith(q) ? 0 : n.includes(bare) ? 1 : c.desc.toLowerCase().includes(bare) ? 2 : 9; };
    return list.map((c) => [rank(c), c]).filter(([r]) => r < 9).sort((x, y) => x[0] - y[0]).map(([, c]) => c);
  }
  function renderCmds() {
    const q = cmdQuery();
    cmdState.items = filterCmds(cmdState.all && q === null ? null : q);
    if (cmdState.sel >= cmdState.items.length) cmdState.sel = 0;
    const loading = !cmdCache.has(ansId);
    cmdMenu.innerHTML = (cmdState.items.length ? cmdState.items.map((c, i) => `<div class="cmd-item${i === cmdState.sel ? ' sel' : ''}" data-i="${i}"><b>${esc(c.name)}</b><span>${esc(c.desc)}</span></div>`).join('')
      : `<div class="cmd-hint">${loading ? 'Loading commands…' : 'No matching command. SEND still types it into their terminal.'}</div>`)
      + `<div class="cmd-hint">↑↓ pick · Enter runs · Tab fills in · Esc closes</div>`;
    cmdMenu.hidden = false; cmdState.open = true;
    cmdMenu.querySelector('.sel')?.scrollIntoView({ block: 'nearest' });
  }
  function closeCmds() { cmdMenu.hidden = true; cmdState.open = false; cmdState.all = false; cmdState.sel = 0; }
  function runCmd(c) {
    if (!c || !ansId) return;
    send({ t: 'slash', id: ansId, text: c.name });
    document.getElementById('ansReply').value = '';
    closeCmds(); ansDlg.close();
  }
  cmdMenu.addEventListener('mousedown', (e) => { const el = e.target.closest('.cmd-item'); if (!el) return; e.preventDefault(); runCmd(cmdState.items[Number(el.dataset.i)]); });
  document.getElementById('ansCmds').addEventListener('click', () => {
    if (cmdState.open && cmdState.all) { closeCmds(); return; }
    if (!cmdCache.has(ansId)) send({ t: 'commands', id: ansId });
    cmdState.all = true; cmdState.sel = 0; renderCmds();
    document.getElementById('ansReply').focus();
  });
  document.getElementById('ansReply').addEventListener('input', () => {
    const q = cmdQuery();
    if (q !== null) { cmdState.sel = 0; renderCmds(); }
    else if (cmdState.open) { if (cmdState.all && !document.getElementById('ansReply').value) renderCmds(); else closeCmds(); }
  });
  document.getElementById('ansReply').addEventListener('keydown', (e) => {
    if (!cmdState.open || e.metaKey || e.ctrlKey) return;
    const n = cmdState.items.length;
    if (e.key === 'ArrowDown' && n) { e.preventDefault(); cmdState.sel = (cmdState.sel + 1) % n; renderCmds(); }
    else if (e.key === 'ArrowUp' && n) { e.preventDefault(); cmdState.sel = (cmdState.sel - 1 + n) % n; renderCmds(); }
    else if (e.key === 'Tab' && n) { e.preventDefault(); const box = document.getElementById('ansReply'); box.value = cmdState.items[cmdState.sel].name + ' '; closeCmds(); }
    else if (e.key === 'Enter' && !e.shiftKey && n) { e.preventDefault(); runCmd(cmdState.items[cmdState.sel]); }
    else if (e.key === 'Escape') { e.preventDefault(); e.stopPropagation(); closeCmds(); }
  });
  ansDlg.addEventListener('close', closeCmds);

  // ---------- pasted screenshots ----------
  // Paste (or drop) an image into a text box: it's saved in the office's screenshots/ folder and its
  // path goes along with the message, so the bot can open it.
  var pendingImg = new Map(), imgReq = 0; // var: render functions can run before this block does
  function attachShots(textarea, tray, officeFn, shots = []) {
    const draw = () => {
      tray.hidden = !shots.length;
      tray.innerHTML = shots.map((x, i) => `<span class="shot${x.path ? '' : ' saving'}${x.error ? ' err' : ''}" title="${esc(x.error || x.path || 'Saving…')}"><img src="${x.data}" alt="screenshot"><button type="button" data-i="${i}" title="Remove">✕</button></span>`).join('');
    };
    const add = (files) => {
      for (const f of files) {
        const r = new FileReader();
        r.onload = () => {
          const reqId = ++imgReq, shot = { data: r.result, path: null, error: '', redraw: draw };
          shots.push(shot); pendingImg.set(reqId, shot); draw();
          send({ t: 'saveImage', reqId, officeId: officeFn(), data: r.result });
        };
        r.readAsDataURL(f);
      }
    };
    const images = (list) => [...(list || [])].filter((i) => (i.kind ? i.kind === 'file' : true) && /^image\//.test(i.type)).map((i) => (i.getAsFile ? i.getAsFile() : i)).filter(Boolean);
    textarea.addEventListener('paste', (e) => { const f = images(e.clipboardData?.items); if (f.length) { e.preventDefault(); add(f); } });
    textarea.addEventListener('dragover', (e) => { if ([...(e.dataTransfer?.items || [])].some((i) => /^image\//.test(i.type))) e.preventDefault(); });
    textarea.addEventListener('drop', (e) => { const f = images(e.dataTransfer?.files); if (f.length) { e.preventDefault(); add(f); } });
    tray.addEventListener('click', (e) => { const b = e.target.closest('button[data-i]'); if (!b) return; shots.splice(Number(b.dataset.i), 1); draw(); });
    draw();
    return {
      has: () => shots.length > 0,
      paths: () => shots.filter((x) => x.path).map((x) => x.path),
      clear: () => { shots.length = 0; draw(); },
      // Wait (up to ~3s) for screenshots still being saved, then send.
      ready: (cb) => { let n = 0; const wait = () => (shots.some((x) => !x.path && !x.error) && n++ < 20 ? setTimeout(wait, 150) : cb()); wait(); },
    };
  }
  const ansShots = attachShots(document.getElementById('ansReply'), document.getElementById('ansShots'), () => world.people.get(ansId)?.officeId || state.officeId);
  const hireShots = attachShots(document.getElementById('hireTask'), document.getElementById('hireShots'), () => document.getElementById('hireOffice').value || state.officeId);

  // ---------- closing an agent: two clicks, then a happy little pop ----------
  function armClose(btn, idFn) {
    const label = btn.textContent; let timer = 0;
    btn.addEventListener('click', () => {
      const id = idFn(); if (!id) return;
      if (!btn.classList.contains('sure')) {
        btn.classList.add('sure'); btn.textContent = 'SURE? ✕';
        clearTimeout(timer); timer = setTimeout(() => { btn.classList.remove('sure'); btn.textContent = label; }, 3000);
        return;
      }
      clearTimeout(timer); btn.classList.remove('sure'); btn.textContent = label;
      send({ t: 'closeAgent', id });
      if (ansDlg.open) ansDlg.close();
    });
  }
  armClose(document.getElementById('ansClose'), () => ansId);
  var confetti = [];
  function poofPerson(id) {
    const v = view.get(id);
    if (v && state.mode !== 'city') {
      const x = v.x, y = v.y - 9;
      const cols = ['#ff8fbf', '#ffd27a', '#8be3b0', '#6c9cff', '#b39dff', '#fff6e9'];
      for (let i = 0; i < 52; i++) {
        const a = -Math.PI / 2 + (Math.random() - 0.5) * Math.PI * 1.6, sp = 30 + Math.random() * 70;
        confetti.push({ kind: 'bit', x, y, vx: Math.cos(a) * sp, vy: Math.sin(a) * sp, c: cols[i % cols.length], life: 1.1 + Math.random() * 0.8, max: 1.9, s: Math.random() < 0.5 ? 2 : 1 });
      }
      for (let i = 0; i < 6; i++) confetti.push({ kind: 'star', x: x + (Math.random() - 0.5) * 18, y: y + (Math.random() - 0.5) * 12, life: 0.5 + Math.random() * 0.5, max: 1, c: '#fff1a8' });
      confetti.push({ kind: 'puff', x, y, life: 0.45, max: 0.45 });
      confetti.push({ kind: 'bye', x, y: y - 10, life: 1.6, max: 1.6 });
      for (let i = 0; i < 4; i++) hearts.push({ x: x - 6 + Math.random() * 12, y: y - 4, vy: 12 + Math.random() * 10, life: 1.6 + Math.random() * 0.6, c: ['#ff6f9c', '#ffb3c4', '#ffd27a'][i % 3] });
    }
    view.delete(id); leaving.delete(id); state.people.delete(id); world.people.delete(id);
    goneIds.add(id); // ignore status updates that race the terminal closing
    if (state.selected === id) state.selected = null;
    renderRoster(); renderDetail();
  }
  var goneIds = new Set();
  function drawConfetti(dt) {
    if (!confetti) return;
    for (let i = confetti.length - 1; i >= 0; i--) {
      const c = confetti[i];
      c.life -= dt;
      if (c.life <= 0) { confetti.splice(i, 1); continue; }
      const k = c.life / c.max;
      if (c.kind === 'puff') {
        // A soft ring that grows and fades: a "pop", not a blast.
        const r = 5 + (1 - k) * 20;
        ctx.globalAlpha = k * 0.8;
        for (let a = 0; a < 16; a++) { const t = (a / 16) * Math.PI * 2; px(c.x + Math.cos(t) * r, c.y + Math.sin(t) * r * 0.8, 2, 2, '#fff6e9'); }
      } else if (c.kind === 'bye') {
        c.y -= 10 * dt; ctx.globalAlpha = Math.min(1, c.life);
        text('BYE ♥', c.x, c.y, '#ffd27a', 6, 'center', OUT);
      } else if (c.kind === 'star') {
        ctx.globalAlpha = Math.min(1, k * 2);
        px(c.x, c.y - 1, 1, 3, c.c); px(c.x - 1, c.y, 3, 1, c.c);
      } else {
        c.vy += 70 * dt; c.vx *= 1 - 1.5 * dt; c.x += c.vx * dt; c.y += c.vy * dt;
        ctx.globalAlpha = Math.min(1, k * 1.8);
        px(c.x, c.y, c.s + (Math.sin(c.life * 18) > 0 ? 1 : 0), c.s, c.c);
      }
      ctx.globalAlpha = 1;
    }
  }

  // ---------- the to-do list (right of the office, one per office) ----------
  world.todos = world.todos || {};
  var td = { open: null, editing: null, sure: null, drafts: new Map(), shots: new Map() };
  var tdList = document.getElementById('tdList'), tdNew = document.getElementById('tdNew');
  const tdNewApi = attachShots(tdNew, document.getElementById('tdNewShots'), () => state.officeId);
  const todoOp = (op, extra = {}) => send({ t: 'todo', op, officeId: state.officeId, ...extra });
  const ago = (t) => { const m = Math.round((Date.now() - t) / 60000); return m < 1 ? 'now' : m < 60 ? `${m}m` : m < 1440 ? `${Math.round(m / 60)}h` : new Date(t).toLocaleDateString([], { month: 'short', day: 'numeric' }); };
  const noteHtml = (t) => esc(t).replace(/\[(?:screenshot|Screenshot attached): ([^\]\s]+)[^\]]*\]/g, (_, f) => `<a data-path="${f}">🖼 screenshot</a>`);
  function addTodo() {
    const text = tdNew.value.trim();
    if (!text && !tdNewApi.has()) return;
    tdNewApi.ready(() => { todoOp('add', { text, images: tdNewApi.paths() }); tdNew.value = ''; tdNewApi.clear(); });
  }
  tdNew.addEventListener('keydown', (e) => { if (e.key === 'Enter' && !e.shiftKey) { e.preventDefault(); addTodo(); } });
  document.getElementById('tdClearDone').addEventListener('click', () => todoOp('clearDone'));
  function renderTodo() {
    const panel = document.getElementById('todo');
    if (!panel || !tdList || !td) return;
    panel.hidden = state.mode === 'city';
    if (panel.hidden) return;
    const o = curOffice();
    const items = (world.todos[state.officeId] || []).slice().sort((a, b) => (a.done - b.done) || (a.done ? (b.doneAt || 0) - (a.doneAt || 0) : a.id - b.id));
    const openN = items.filter((x) => !x.done).length;
    document.getElementById('tdCount').textContent = items.length ? `${openN} open` : '';
    document.getElementById('tdOffice').textContent = o ? `${o.name} office` : '';
    document.getElementById('tdClearDone').hidden = !items.some((x) => x.done);
    // Keep whatever you were typing in a note box through re-renders (bots writing notes cause them).
    const ae = document.activeElement;
    const focused = ae && ae.closest && ae.closest('.td-note') ? [ae.selectionStart, ae.selectionEnd] : null;
    const brainOf = (n) => [...world.people.values()].find((p) => p.name === n)?.brain || 'claude';
    const people = [...world.people.values()].filter((p) => p.brain !== 'none').sort((a, b) => (b.officeId === state.officeId) - (a.officeId === state.officeId) || a.name.localeCompare(b.name));
    tdList.innerHTML = items.length ? items.map((it) => {
      const open = td.open === it.id, who = it.assignees || [];
      return `<div class="td-item${it.done ? ' done' : ''}${open ? ' open' : ''}${who.length ? ' has-who' : ''}" data-id="${it.id}">
        <div class="td-row">
          <button class="td-check" data-act="toggle" title="${it.done ? 'Reopen' : 'Check off'}">${it.done ? '☑' : '☐'}</button>
          <div class="td-text" data-act="open" title="Click for notes and assigning · double-click to edit">${td.editing === it.id ? `<input class="td-edit" value="${esc(it.text)}">` : esc(it.text)}</div>
          ${it.notes?.length && !open ? `<span class="td-meta">✎${it.notes.length}</span>` : ''}
          <button class="td-del${td.sure === it.id ? ' sure' : ''}" data-act="delete" title="Delete">${td.sure === it.id ? 'SURE?' : '✕'}</button>
        </div>
        ${who.length ? `<div class="td-who">${who.map((n) => `<span class="who ${brainOf(n)}">${esc(n)}<button data-act="unassign" data-name="${esc(n)}" title="Take ${esc(n)} off this">✕</button></span>`).join('')}</div>` : ''}
        ${open ? `<div class="td-notes">${(it.notes || []).map((n, i) => `<div class="td-n${[...world.people.values()].some((x) => x.name === n.by) || /^[A-Z][a-z]+ \(/.test(n.by) ? ' bot' : ''}"><b>${esc(n.by)}</b><time>${ago(n.at)}</time><br>${noteHtml(n.text)}${!n.bot ? `<button class="x" data-act="delNote" data-i="${i}" title="Delete note">✕</button>` : ''}</div>`).join('') || '<div class="td-empty">No notes yet.</div>'}</div>
        <div class="td-note">
          <textarea rows="2" placeholder="Add a note or comment… (Enter saves, paste screenshots)">${esc(td.drafts.get(it.id) || '')}</textarea>
          <div class="shots" hidden></div>
          <div class="row2">
            <select data-act="assign"><option value="">+ Assign a bot…</option>${people.filter((p) => !who.includes(p.name)).map((p) => `<option value="${p.id}">${esc(p.name)} · ${esc(p.brainLabel)}${p.officeId !== state.officeId ? ` (${esc(officeName(p.officeId))})` : ''}</option>`).join('')}</select>
            <button class="btn small primary" data-act="note">NOTE</button>
          </div>
        </div>` : ''}
      </div>`;
    }).join('') : '<div class="td-empty">Nothing written down yet. Add things above, then assign a bot to give them an item as context.</div>';
    // Wire the open item's note box (paste screenshots, keep drafts).
    const openEl = tdList.querySelector('.td-item.open');
    if (openEl) {
      const id = Number(openEl.dataset.id), ta = openEl.querySelector('.td-note textarea');
      if (!td.shots.has(id)) td.shots.set(id, []);
      openEl._shots = attachShots(ta, openEl.querySelector('.td-note .shots'), () => state.officeId, td.shots.get(id));
      ta.addEventListener('input', () => td.drafts.set(id, ta.value));
      ta.addEventListener('keydown', (e) => { if (e.key === 'Enter' && !e.shiftKey) { e.preventDefault(); saveNote(openEl, id); } });
      if (focused) { ta.focus(); try { ta.setSelectionRange(focused[0], focused[1]); } catch {} }
    }
    const ed = tdList.querySelector('.td-edit');
    if (ed) {
      ed.focus(); ed.select();
      const finish = (save) => { const v = ed.value.trim(); const id = td.editing; td.editing = null; if (save && v) todoOp('edit', { itemId: id, text: v }); renderTodo(); };
      ed.addEventListener('keydown', (e) => { if (e.key === 'Enter') { e.preventDefault(); finish(true); } else if (e.key === 'Escape') { e.preventDefault(); finish(false); } });
      ed.addEventListener('blur', () => td.editing && finish(true));
    }
  }
  function saveNote(el, id) {
    const ta = el.querySelector('.td-note textarea'), text = ta.value.trim(), shots = el._shots;
    if (!text && !shots.has()) return;
    shots.ready(() => { todoOp('note', { itemId: id, text, images: shots.paths() }); td.drafts.delete(id); shots.clear(); ta.value = ''; });
  }
  tdList.addEventListener('click', (e) => {
    const a = e.target.closest('[data-path]');
    if (a) { send({ t: 'openPath', path: a.dataset.path }); return; }
    const el = e.target.closest('.td-item'); if (!el) return;
    const id = Number(el.dataset.id), act = e.target.closest('[data-act]')?.dataset.act;
    if (act === 'toggle') todoOp('toggle', { itemId: id });
    else if (act === 'delete') {
      if (td.sure === id) { td.sure = null; todoOp('delete', { itemId: id }); }
      else { td.sure = id; renderTodo(); setTimeout(() => { if (td.sure === id) { td.sure = null; renderTodo(); } }, 3000); }
    } else if (act === 'unassign') todoOp('unassign', { itemId: id, name: e.target.closest('[data-name]').dataset.name });
    else if (act === 'delNote') todoOp('deleteNote', { itemId: id, index: Number(e.target.dataset.i) });
    else if (act === 'note') saveNote(el, id);
    else if (act === 'open' && td.editing !== id) { td.open = td.open === id ? null : id; renderTodo(); }
  });
  tdList.addEventListener('dblclick', (e) => {
    const el = e.target.closest('.td-text'); if (!el) return;
    td.open = null; td.editing = Number(el.closest('.td-item').dataset.id); renderTodo();
  });
  tdList.addEventListener('change', (e) => {
    if (e.target.dataset.act !== 'assign' || !e.target.value) return;
    todoOp('assign', { itemId: Number(e.target.closest('.td-item').dataset.id), personId: e.target.value });
  });

  const slash = (cmd) => { if (!ansId) return; send({ t: 'slash', id: ansId, text: cmd }); ansDlg.close(); };
  document.getElementById('ansClear').addEventListener('click', () => slash('/clear'));
  document.getElementById('ansRemote').addEventListener('click', () => slash('/remote-control'));
  document.getElementById('ansReply').addEventListener('keydown', (e) => { if (e.key === 'Enter' && (e.metaKey || e.ctrlKey)) { e.preventDefault(); sendReply(); } });
  document.getElementById('ansTerm').addEventListener('click', () => ansId && send({ t: 'bigTerm', id: ansId }));
  document.getElementById('ansDesk').addEventListener('click', () => { if (ansId) send({ t: 'backToWork', id: ansId }); ansDlg.close(); });
  document.getElementById('ansCopy').addEventListener('click', () => { const p = world.people.get(ansId); if (p) navigator.clipboard?.writeText(p.summary || '').catch(() => {}); });
  armClose(document.getElementById('homeBtn'), () => state.selected);

  // ---------- directory: everyone in every office, what they're doing, and a jump to them ----------
  const dirDlg = document.getElementById('dirDlg');
  const DIR_ORDER = { needs: 0, done: 1, working: 2, watch: 3, idle: 4 };
  const dirKey = (p) => (isWatching(p) ? 'watch' : p.status);
  function brief(p) {
    if (p.status === 'needs') return p.ask?.title ? `${p.ask.title}${p.ask.kind === 'permission' && p.ask.detail ? ': ' + p.ask.detail.split('\n')[0] : ''}` : p.needText || 'Waiting on you';
    if (isWatching(p)) return `Waiting for: ${p.watch.what}`;
    if (p.status === 'working') return p.activity || 'Working…';
    const first = String(p.summary || '').replace(/[#*`>|]/g, '').split('\n').map((x) => x.trim()).find(Boolean);
    if (first) return first;
    return p.brain === 'none' ? 'Empty terminal' : p.task || 'At their desk';
  }
  function renderDirectory() {
    const all = [...world.people.values()].sort((a, b) => (DIR_ORDER[dirKey(a)] ?? 9) - (DIR_ORDER[dirKey(b)] ?? 9) || a.createdAt - b.createdAt);
    const n = (s) => all.filter((p) => dirKey(p) === s).length;
    document.getElementById('dirSum').textContent = all.length ? `${all.length} agents · ${n('needs')} need you · ${n('working')} working · ${n('watch')} waiting · ${n('done')} done · ${n('idle')} at desk` : 'Nobody is hired yet.';
    document.getElementById('dirList').innerHTML = all.map((p) => {
      const k = dirKey(p), lab = k === 'watch' ? 'WAITING' : p.status === 'done' && isAnswer(p) ? 'PODIUM' : STATUS_LABEL[p.status] || p.status;
      return `<button type="button" class="dir-row ${k}" data-id="${p.id}">
        <span class="dir-top"><b>${esc(p.name)}</b> <span class="chip ${k}">${esc(lab)}</span> <span class="chip brain-${p.brain}">${esc(p.brainLabel.toUpperCase())}</span> <span class="dir-where">${esc(officeName(p.officeId))} · ${esc(roomName(p.roomId))}</span></span>
        <span class="dir-brief">${esc(brief(p).slice(0, 220))}</span>
        ${p.task ? `<span class="dir-task">Task: ${esc(p.task.slice(0, 140))}</span>` : ''}</button>`;
    }).join('');
  }
  function openDirectory() { renderDirectory(); if (!dirDlg.open) dirDlg.showModal(); }
  document.getElementById('dirBtn').addEventListener('click', openDirectory);
  document.getElementById('dirList').addEventListener('click', (e) => { const r = e.target.closest('.dir-row'); if (!r) return; dirDlg.close(); jumpTo(r.dataset.id); });
  // Walk over to someone: switch to their office (from the city or another office), then open their box.
  function jumpTo(id) {
    const p = world.people.get(id);
    if (!p) return;
    if (state.mode === 'city' || p.officeId !== state.officeId) {
      state.mode = 'office'; state.officeId = p.officeId; remember({ mode: 'office', officeId: p.officeId });
      anim = null; applyOffice(); relayout(); renderAll(); anim = { kind: 'enter', t0: performance.now() };
    }
    openPerson(id);
  }
  // Keep it live while open.
  setInterval(() => { if (dirDlg.open) renderDirectory(); }, 2000);

  // ---------- dialogs ----------
  function fillRooms() {
    const hoSel = document.getElementById('hireOffice');
    const keepO = hoSel.value || state.officeId;
    hoSel.innerHTML = world.offices.map((o) => `<option value="${o.id}">${esc(o.name)}</option>`).join('');
    hoSel.value = world.offices.some((o) => o.id === keepO) ? keepO : state.officeId;
    const sel = document.getElementById('roomSelect');
    const keep = sel.value;
    const rooms = world.offices.find((o) => o.id === hoSel.value)?.rooms || state.rooms;
    sel.innerHTML = rooms.map((r) => `<option value="${r.id}">${esc(r.name)}</option>`).join('');
    if (keep && rooms.some((r) => r.id === keep)) sel.value = keep;
  }
  document.getElementById('hireOffice').addEventListener('change', () => { document.getElementById('roomSelect').value = ''; fillRooms(); });
  const hireDlg = document.getElementById('hireDlg');
  function openHire() { hireShots.clear(); document.getElementById('hireForm').reset(); document.getElementById('hireOffice').value = state.officeId; fillRooms(); document.getElementById('hireOffice').value = state.officeId; fillRooms(); hireDlg.showModal(); }
  document.getElementById('hireBtn').addEventListener('click', openHire);
  hireDlg.addEventListener('close', () => {
    if (hireDlg.returnValue !== 'ok') return;
    const f = new FormData(document.getElementById('hireForm'));
    const msg = { t: 'hire', officeId: f.get('officeId'), roomId: f.get('roomId'), name: f.get('name'), task: f.get('task'), brain: f.get('brain') };
    hireShots.ready(() => { send({ ...msg, images: hireShots.paths() }); hireShots.clear(); });
  });
  const roomDlg = document.getElementById('roomDlg');
  document.getElementById('roomBtn').addEventListener('click', () => { document.getElementById('roomForm').reset(); roomDlg.showModal(); });
  let folderTarget = 'cwdInput';
  document.getElementById('pickFolder').addEventListener('click', () => { folderTarget = 'cwdInput'; send({ t: 'pickFolder' }); });
  roomDlg.addEventListener('close', () => {
    if (roomDlg.returnValue !== 'ok') return;
    const f = new FormData(document.getElementById('roomForm'));
    send({ t: 'addRoom', officeId: state.officeId, name: f.get('name'), color: f.get('color'), cwd: f.get('cwd'), prompt: f.get('prompt') });
  });
  const officeDlg = document.getElementById('officeDlg');
  document.getElementById('officeBtn').addEventListener('click', () => { document.getElementById('officeForm').reset(); officeDlg.showModal(); });
  document.getElementById('pickOfficeFolder').addEventListener('click', () => { folderTarget = 'officeFolderInput'; send({ t: 'pickFolder' }); });
  officeDlg.addEventListener('close', () => {
    if (officeDlg.returnValue !== 'ok') return;
    const f = new FormData(document.getElementById('officeForm'));
    send({ t: 'addOffice', name: f.get('name'), style: f.get('style'), folder: f.get('folder'), keywords: f.get('keywords') });
  });
  // ---------- EDIT ROOMS: everything about this office's rooms in one place ----------
  const BG_NAMES = { '': 'Office default', sherwood: 'Sherwood lodge', home: 'Cozy home', toybox: 'Toy box', cafe: 'Cafe', neon: 'Neon studio', lab: 'Lab', terminal: 'Terminal', blueprint: 'Blueprint workshop', monument: 'Monument marble' };
  const bgOptions = (cur, withDefault) => Object.entries(BG_NAMES).filter(([k]) => withDefault || k).map(([k, v]) => `<option value="${k}" ${k === (cur || '') ? 'selected' : ''}>${esc(v)}</option>`).join('');
  const editDlg = document.getElementById('editDlg');
  let edOffice = null, edRooms = [];
  function openEdit() {
    const o = curOffice();
    if (!o) return;
    edOffice = o.id;
    edRooms = (o.rooms || []).map((r) => ({ id: r.id, name: r.name, color: r.color || '#b39dff', background: r.background || '', cwd: r.cwd || '', keywords: r.keywords || '', prompt: r.prompt || '' }));
    document.getElementById('edTitle').textContent = `EDIT ${o.name.toUpperCase()}`;
    document.getElementById('edName').value = o.name;
    document.getElementById('edStyle').innerHTML = bgOptions(o.style, false);
    document.getElementById('edFolders').value = (o.allFolders || o.folders || []).join('\n');
    document.getElementById('edKeywords').value = o.keywords || '';
    document.getElementById('edTell').checked = false;
    renderEditRooms();
    editDlg.showModal();
  }
  function renderEditRooms() {
    const box = document.getElementById('edRooms');
    box.innerHTML = edRooms.map((r, i) => `
      <div class="ed-room" data-i="${i}" style="--rc:${esc(r.color)}">
        <div class="ed-top">
          <label>Color <input type="color" data-k="color" value="${esc(r.color)}" /></label>
          <label>Room name <input data-k="name" maxlength="24" value="${esc(r.name)}" placeholder="Room name" /></label>
          <label>Background <select data-k="background">${bgOptions(r.background, true)}</select></label>
          <div class="ed-btns">
            <button type="button" class="btn" data-act="up" title="Move left/up" ${i ? '' : 'disabled'}>▲</button>
            <button type="button" class="btn" data-act="down" title="Move right/down" ${i < edRooms.length - 1 ? '' : 'disabled'}>▼</button>
            <button type="button" class="btn danger" data-act="del" title="Remove this room (people in it move to the first room)" ${edRooms.length > 1 ? '' : 'disabled'}>✕</button>
          </div>
        </div>
        <div class="ed-two">
          <label>Folder they start in <span class="folder"><input id="edCwd-${i}" data-k="cwd" value="${esc(r.cwd)}" placeholder="Office's project folder" /><button type="button" class="btn small" data-act="pick">PICK</button></span></label>
          <label>Words that mean this room <input data-k="keywords" value="${esc(r.keywords)}" placeholder="invoice bill payment" /></label>
        </div>
        <label>Instructions <span class="hint">(added to everyone hired into this room)</span> <textarea data-k="prompt" rows="3">${esc(r.prompt)}</textarea></label>
      </div>`).join('');
  }
  const edBox = document.getElementById('edRooms');
  edBox.addEventListener('input', (e) => {
    const el = e.target, card = el.closest('.ed-room');
    if (!card || !el.dataset.k) return;
    const r = edRooms[+card.dataset.i];
    r[el.dataset.k] = el.value;
    if (el.dataset.k === 'color') card.style.setProperty('--rc', el.value);
  });
  edBox.addEventListener('change', (e) => { const el = e.target, card = el.closest('.ed-room'); if (card && el.dataset.k) edRooms[+card.dataset.i][el.dataset.k] = el.value; });
  edBox.addEventListener('click', (e) => {
    const b = e.target.closest('button[data-act]');
    if (!b) return;
    const i = +b.closest('.ed-room').dataset.i;
    if (b.dataset.act === 'up' && i > 0) [edRooms[i - 1], edRooms[i]] = [edRooms[i], edRooms[i - 1]];
    else if (b.dataset.act === 'down' && i < edRooms.length - 1) [edRooms[i + 1], edRooms[i]] = [edRooms[i], edRooms[i + 1]];
    else if (b.dataset.act === 'del' && edRooms.length > 1) {
      const n = [...world.people.values()].filter((p) => p.officeId === edOffice && p.roomId === edRooms[i].id).length;
      if (n && b.textContent !== 'SURE?') { b.textContent = 'SURE?'; b.title = `${n} agent${n === 1 ? ' is' : 's are'} in here. They'll move to the first room.`; return; }
      edRooms.splice(i, 1);
    } else if (b.dataset.act === 'pick') { folderTarget = `edCwd-${i}`; send({ t: 'pickFolder' }); return; }
    renderEditRooms();
  });
  document.getElementById('edAddRoom').addEventListener('click', () => {
    edRooms.push({ id: '', name: 'New Room', color: ['#6c9cff', '#ff8fbf', '#ffcc66', '#7fd6a0', '#b39dff', '#ff9a6e'][edRooms.length % 6], background: '', cwd: '', keywords: '', prompt: '' });
    renderEditRooms();
    const cards = edBox.querySelectorAll('.ed-room');
    const last = cards[cards.length - 1];
    last?.scrollIntoView({ block: 'nearest' });
    last?.querySelector('input[data-k=name]')?.select();
  });
  editDlg.addEventListener('keydown', (e) => { if (e.key === 'Enter' && e.target.tagName === 'INPUT') e.preventDefault(); });
  document.getElementById('editBtn').addEventListener('click', openEdit);
  document.getElementById('edFile').addEventListener('click', () => { send({ t: 'openOfficeFile', officeId: edOffice }); editDlg.close('cancel'); });
  document.getElementById('edSave').addEventListener('click', () => {
    const rooms = edRooms.filter((r) => r.name.trim()).map((r) => ({ id: r.id, name: r.name.trim(), color: r.color, background: r.background, folder: r.cwd.trim(), keywords: r.keywords, instructions: r.prompt }));
    if (!rooms.length) return;
    send({
      t: 'saveOffice', officeId: edOffice, tellAgents: document.getElementById('edTell').checked,
      office: {
        name: document.getElementById('edName').value.trim() || curOffice()?.name, style: document.getElementById('edStyle').value,
        keywords: document.getElementById('edKeywords').value, folders: document.getElementById('edFolders').value.split('\n').map((x) => x.trim()).filter(Boolean), rooms,
      },
    });
    editDlg.close('ok');
  });

  // ---------- ANNOUNCE: one prompt to a room, the office, or every office ----------
  const annDlg = document.getElementById('annDlg');
  const annText = document.getElementById('annText');
  const annScope = () => document.querySelector('input[name=annScope]:checked')?.value || 'office';
  function annTargets() {
    const scope = annScope(), roomId = document.getElementById('annRoom').value;
    return [...world.people.values()].filter((p) => p.brain !== 'none' &&
      (scope === 'all' || (p.officeId === state.officeId && (scope === 'office' || p.roomId === roomId))));
  }
  function renderAnnounce() {
    const o = curOffice();
    document.getElementById('annOfficeLbl').textContent = state.mode === 'city' ? 'This office' : `All of ${o?.name || 'this office'}`;
    const list = annTargets();
    const waiting = list.filter((p) => p.status === 'needs');
    document.getElementById('annWho').innerHTML = list.length
      ? `Goes to <b>${list.length}</b>: ${list.map((p) => `${esc(p.name)}${p.status === 'needs' ? ' <span class="wait">(after you answer them)</span>' : ''}`).join(', ')}`
      : 'Nobody there right now.';
    document.getElementById('annSend').disabled = !list.length;
    document.getElementById('annSend').textContent = waiting.length === list.length && list.length ? 'QUEUE 📣' : 'SEND 📣';
    const presets = state.presets || [];
    document.getElementById('annPresets').innerHTML = presets.map((x, i) => `<span class="preset"><button type="button" data-use="${i}" title="${esc(x.text)}">${esc(x.name)}</button><button type="button" class="del" data-del="${i}" title="Delete this saved prompt">✕</button></span>`).join('') || '<span class="hint">Saved prompts show up here.</span>';
  }
  function openAnnounce() {
    const o = curOffice();
    const sel = document.getElementById('annRoom');
    sel.innerHTML = (o?.rooms || []).map((r) => `<option value="${r.id}">${esc(r.name)}</option>`).join('');
    const selRoom = world.people.get(state.selected)?.roomId;
    if (selRoom && o?.rooms.some((r) => r.id === selRoom)) sel.value = selRoom;
    const scope = state.mode === 'city' || o?.id === 'hq' ? 'all' : selRoom ? 'room' : 'office';
    document.querySelector(`input[name=annScope][value=${scope}]`).checked = true;
    document.getElementById('annPresetName').value = '';
    renderAnnounce();
    annDlg.showModal();
    annText.focus();
  }
  document.getElementById('annBtn').addEventListener('click', openAnnounce);
  document.querySelector('.ann-scope').addEventListener('change', renderAnnounce);
  document.getElementById('annRoom').addEventListener('change', () => { document.querySelector('input[name=annScope][value=room]').checked = true; renderAnnounce(); });
  document.getElementById('annPresets').addEventListener('click', (e) => {
    const use = e.target.closest('[data-use]'), del = e.target.closest('[data-del]');
    const presets = state.presets || [];
    if (use) { const x = presets[+use.dataset.use]; annText.value = x.text; document.getElementById('annPresetName').value = x.name; annText.focus(); }
    else if (del) {
      if (!del.classList.contains('sure')) { del.classList.add('sure'); del.textContent = 'DELETE?'; return; }
      send({ t: 'deletePreset', name: presets[+del.dataset.del].name });
    }
  });
  function sendAnnounce() {
    const text = annText.value.trim();
    if (!text || !annTargets().length) { annText.focus(); return; }
    send({ t: 'announce', text, scope: annScope(), officeId: state.officeId, roomId: document.getElementById('annRoom').value });
    annText.value = '';
    annDlg.close('ok');
  }
  document.getElementById('annSend').addEventListener('click', sendAnnounce);
  annText.addEventListener('keydown', (e) => { if (e.key === 'Enter' && (e.metaKey || e.ctrlKey)) { e.preventDefault(); sendAnnounce(); } });
  annDlg.addEventListener('keydown', (e) => { if (e.key === 'Enter' && e.target.tagName === 'INPUT') e.preventDefault(); });
  document.getElementById('annSave').addEventListener('click', () => {
    const name = document.getElementById('annPresetName').value.trim(), text = annText.value.trim();
    if (!text) { annText.focus(); return; }
    if (!name) { document.getElementById('annPresetName').focus(); return; }
    send({ t: 'savePreset', name, text });
  });
  document.getElementById('annFile').addEventListener('click', () => send({ t: 'openPresets' }));

  // ---------- library shelves + book dialog ----------
  const bookDlg = document.getElementById('bookDlg');
  const bookBody = document.getElementById('bookBody');
  const revealBtn = document.getElementById('bookReveal');
  const openBtn = document.getElementById('bookOpen');
  const searchInput = document.getElementById('libSearch');
  let dlgItem = null; // { type: 'md' | 'env' | 'mcp', item, values }

  function showDlg({ kind, color, title, path, html, canOpen, canReveal }) {
    const tag = document.getElementById('bookKind');
    tag.textContent = kind; tag.style.setProperty('--bc', color);
    document.getElementById('bookTitle').textContent = title;
    document.getElementById('bookPath').textContent = path || '';
    bookBody.innerHTML = html;
    openBtn.hidden = !canOpen; revealBtn.hidden = !canReveal; revealBtn.textContent = 'REVEAL VALUES';
    if (!bookDlg.open) bookDlg.showModal();
  }
  function openMd(b) {
    dlgItem = { type: 'md', item: b };
    showDlg({ kind: b.kind, color: kindColor(b.kind), title: b.title, path: b.rel, canOpen: true,
      html: `<p class="book-desc">${esc(b.desc)}</p><pre class="book-text">Opening the book…</pre>` });
    send({ t: 'readBook', bookId: b.id });
  }
  function openEnv(sct) {
    dlgItem = { type: 'env', item: sct, values: null };
    showDlg({ kind: sct.template ? 'TEMPLATE' : 'SECRET', color: sct.template ? '#b4a8cf' : '#ffd27a', title: sct.name, path: sct.rel, canOpen: true, canReveal: sct.keys.length > 0, html: '' });
    renderEnvTable();
  }
  function renderEnvTable() {
    const { item, values } = dlgItem;
    if (!item.keys.length) { bookBody.innerHTML = '<p>No keys in this file yet.</p>'; return; }
    const rows = values ? values.map((e) => [e.k, e.v]) : item.keys.map((k) => [k, null]);
    bookBody.innerHTML = `<table class="env-table">${rows.map(([k, v]) =>
      `<tr><td>${esc(k)}</td><td>${v === null ? '<span class="hid">••••••••</span>' : v === '' ? '<span class="hid">(empty)</span>' : esc(v)}</td></tr>`).join('')}</table>`;
    revealBtn.textContent = values ? 'HIDE VALUES' : 'REVEAL VALUES';
  }
  function openMcp() {
    dlgItem = { type: 'mcp' };
    const list = state.mcps.slice().sort((a, b) => (a.state === 'connected' ? 0 : 1) - (b.state === 'connected' ? 0 : 1) || a.name.localeCompare(b.name));
    showDlg({ kind: 'MCP', color: '#8be3b0', title: 'MCP CONNECTIONS', path: 'To log in to one, hire someone and type /mcp in their terminal.',
      html: state.mcpStatus === 'loading' ? '<p>Checking connections…</p>' : list.length
        ? `<ul class="mcp-list">${list.map((m) => `<li><span>${esc(m.name)} <span style="color:#c9bde6">· ${m.brain === 'codex' ? 'ChatGPT' : 'Claude'} · ${esc(m.source)}</span></span><span class="st ${m.state === 'connected' ? 'on' : 'off'}">${m.state === 'connected' ? 'connected' : esc(m.label || 'off')}</span></li>`).join('')}</ul>`
        : '<p>No MCP servers found.</p>' });
  }
  revealBtn.addEventListener('click', () => {
    if (dlgItem?.type !== 'env') return;
    if (dlgItem.values) { dlgItem.values = null; renderEnvTable(); }
    else send({ t: 'revealSecret', bookId: dlgItem.item.id });
  });
  openBtn.addEventListener('click', () => { if (dlgItem?.item) { send({ t: 'openFile', bookId: dlgItem.item.id }); bookDlg.close(); } });
  bookDlg.addEventListener('close', () => { dlgItem = null; bookBody.innerHTML = ''; }); // forget revealed values
  document.getElementById('mcpPill').addEventListener('click', openMcp);
  document.getElementById('libRefresh').addEventListener('click', () => { send({ t: 'refreshLibrary' }); send({ t: 'refreshMcps' }); });
  searchInput.addEventListener('input', renderLibrary);

  const bookShelf = document.getElementById('bookShelf');
  const secretShelf = document.getElementById('secretShelf');
  const journalShelf = document.getElementById('journalShelf');
  for (const shelf of [bookShelf, secretShelf, journalShelf]) {
    // A normal mouse wheel scrolls the shelf sideways.
    shelf.addEventListener('wheel', (e) => {
      if (Math.abs(e.deltaY) <= Math.abs(e.deltaX) || shelf.scrollWidth <= shelf.clientWidth) return;
      const atEnd = e.deltaY > 0 ? shelf.scrollLeft + shelf.clientWidth >= shelf.scrollWidth - 1 : shelf.scrollLeft <= 0;
      if (atEnd) return; // let the page scroll once the shelf runs out
      e.preventDefault();
      shelf.scrollBy({ left: e.deltaY, behavior: 'auto' });
    }, { passive: false });
    shelf.addEventListener('click', (e) => {
      const el = e.target.closest('.book[data-id]');
      if (!el) return;
      if (shelf === bookShelf || shelf === journalShelf) { const b = world.books.find((x) => x.id === el.dataset.id); if (b) openMd(b); }
      else { const sct = state.secrets.find((x) => x.id === el.dataset.id); if (sct) openEnv(sct); }
    });
  }

  const fmtWords = (n) => (n >= 1000 ? `${(n / 1000).toFixed(n >= 10000 ? 0 : 1)}k` : String(n)) + ' words';
  function renderLibrary() {
    const q = searchInput.value.trim().toLowerCase();
    const match = (str) => !q || str.toLowerCase().includes(q);
    const bks = state.books.filter((b) => match(`${b.title} ${b.desc} ${b.rel} ${b.kind} ${b.project || ''} ${(b.copyPaths || []).join(' ')}`));
    const scs = state.secrets.filter((x) => match(`${x.name} ${x.rel} ${x.keys.join(' ')}`));
    const loading = state.libStatus === 'loading' && !state.books.length && !state.secrets.length;
    const count = (shown, all) => (q ? `${shown}/${all}` : String(all));
    document.getElementById('bookCount').textContent = loading ? '' : count(bks.length, state.books.length);
    document.getElementById('secretCount').textContent = loading ? '' : count(scs.length, state.secrets.length);
    const on = state.mcps.filter((m) => m.state === 'connected').length;
    document.getElementById('mcpCount').textContent = state.mcpStatus === 'loading' ? '…' : `${on}/${state.mcps.length}`;

    const keep = [bookShelf.scrollLeft, secretShelf.scrollLeft];
    // Shelves grouped by project, with a label where each project starts.
    const perProject = new Map();
    for (const b of bks) perProject.set(b.project, (perProject.get(b.project) || 0) + 1);
    let lastProject = null;
    bookShelf.innerHTML = bks.length ? bks.map((b) => {
      const label = b.project !== lastProject ? `<div class="shelf-label"><span>${esc(b.project || 'Books')}</span><b>${perProject.get(b.project)}</b></div>` : '';
      lastProject = b.project;
      const copies = b.copies > 1 ? ` · <b class="copies">×${b.copies} copies</b>` : '';
      const tip = b.copies > 1 ? `Same file in ${b.copies} places:\n${b.copyPaths.join('\n')}` : b.rel;
      return `${label}
      <button class="book" data-id="${b.id}" style="--bc:${kindColor(b.kind)}" title="${esc(tip)}">
        <span class="tag">${esc(b.kind)}</span>
        <span class="ttl">${esc(b.title)}</span>
        <span class="desc">${esc(b.desc)}</span>
        <span class="foot">${esc(b.folder)}/${esc(b.name)} · ${fmtWords(b.words)}${copies}</span>
      </button>`;
    }).join('')
      : `<div class="empty">${loading ? 'Dusting off the shelves…' : q ? 'No books match that.' : 'No .md files found in your rooms or workspace.'}</div>`;
    secretShelf.innerHTML = scs.length ? scs.map((x) => `
      <button class="book env ${x.template ? 'template' : ''}" data-id="${x.id}" title="${esc(x.rel)}">
        <span class="lock">⚿</span>
        <span class="tag">${x.template ? 'TEMPLATE' : 'SECRET'}</span>
        <span class="ttl">${esc(x.name)}</span>
        <span class="keys">${x.keys.slice(0, 6).map((k) => `<span>${esc(k)}</span>`).join('')}${x.keys.length > 6 ? `<span class="more">+${x.keys.length - 6} more</span>` : ''}</span>
        <span class="foot">${esc(x.folder)} · ${x.keys.length} key${x.keys.length === 1 ? '' : 's'}</span>
      </button>`).join('')
      : `<div class="empty">${loading ? 'Unlocking the cabinet…' : q ? 'No secrets match that.' : 'No .env files found.'}</div>`;
    [bookShelf.scrollLeft, secretShelf.scrollLeft] = keep;
    const jn = state.journal.filter((b) => match(`${b.title} ${b.desc} ${b.rel}`));
    document.getElementById('journalCount').textContent = String(jn.length);
    const today = new Date(); const tk = `${today.getFullYear()}-${String(today.getMonth() + 1).padStart(2, '0')}-${String(today.getDate()).padStart(2, '0')}`;
    journalShelf.innerHTML = jn.length ? jn.map((b) => {
      const day = b.name.replace(/\.md$/, '');
      const from = state.officeId === 'hq' ? officeName((b.offices || [])[0]) : '';
      return `<button class="book jbook ${day === tk ? 'today' : ''}" data-id="${b.id}" title="${esc(b.rel)}">
        <span class="tag">${day === tk ? 'TODAY' : 'JOURNAL'}</span>
        <span class="ttl">${esc(day)}</span>
        <span class="desc">${esc(from ? from + ' · ' : '')}${esc(b.desc)}</span>
        <span class="foot">${fmtWords(b.words)}</span>
      </button>`;
    }).join('') : `<div class="empty">No journal yet. It fills in as people in this office finish tasks.</div>`;
  }

  // ---------- sizing ----------
  // Fill the visible height (minus the top bar) and the stage's width, whichever
  // runs out first, so a short panel still shows the whole office.
  function sizeCanvas() {
    const stageEl = document.getElementById('stage');
    const availW = stageEl.clientWidth - 8;
    const availH = window.innerHeight - stageEl.offsetTop - 22;
    const wantWide = availW / Math.max(1, availH) > 2.3;
    if (wantWide !== wide) {
      wide = wantWide; W = wide ? 760 : 512; H = wide ? 200 : 300;
      canvas.width = W; canvas.height = H; ctx.imageSmoothingEnabled = false;
      relayout();
    }
    const scale = Math.max(0.4, Math.min(availW / W, availH / H));
    const h = Math.floor(H * scale);
    canvas.style.width = Math.floor(W * scale) + 'px';
    canvas.style.height = h + 'px';
    document.documentElement.style.setProperty('--stage-h', h + 'px');
  }
  window.addEventListener('resize', sizeCanvas);
  try { new ResizeObserver(sizeCanvas).observe(document.getElementById('stage')); } catch {}
  sizeCanvas();

  const start = () => { send({ t: 'ready' }); requestAnimationFrame(frame); };
  document.fonts.load('8px "Press Start 2P"').then(start, start);
})();
