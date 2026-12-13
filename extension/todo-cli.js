#!/usr/bin/env node
// Agent Office to-do list, for the bots. Each office keeps its list in ~/agent-offices/<office>/todo.json
// (You edit it in the office's TO-DO panel; Agent Office keeps a readable TODO.md next to it).
//
//   todo list [--all]            open items (--all includes done ones)
//   todo mine                    items assigned to you
//   todo show <id>               one item with every note
//   todo note <id> "text"        add a note / comment to an item
//   todo add "text"              add an item
//   todo done <id> | undo <id>   check off / reopen
//
// Options: --office <id> (default: the office whose folders contain your current directory, or $AO_OFFICE)
//          --as <name>   (default: $AO_PERSON_NAME, else "bot")
const fs = require('fs');
const path = require('path');
const os = require('os');

const ROOT = path.join(os.homedir(), 'agent-offices');
const argv = process.argv.slice(2);
const opt = (k) => { const i = argv.indexOf(k); if (i < 0) return ''; const v = argv[i + 1] || ''; argv.splice(i, 2); return v; };
const officeArg = opt('--office');
const as = opt('--as') || process.env.AO_PERSON_NAME || 'bot';
const all = argv.includes('--all'); if (all) argv.splice(argv.indexOf('--all'), 1);
const [cmd = 'list', ...rest] = argv;

function readJson(f, d) { try { return JSON.parse(fs.readFileSync(f, 'utf8')); } catch { return d; } }
function pickOffice() {
  const map = readJson(path.join(ROOT, 'offices.json'), []);
  if (officeArg) return officeArg;
  const cwd = process.cwd();
  let best = '', len = -1;
  for (const o of map) for (const d of [...(o.folders || []), path.join(ROOT, o.id)]) {
    if ((cwd === d || cwd.startsWith(d + path.sep)) && d.length > len) { best = o.id; len = d.length; }
  }
  return best || process.env.AO_OFFICE || '';
}
const office = pickOffice();
if (!office || !fs.existsSync(path.join(ROOT, office))) {
  const ids = readJson(path.join(ROOT, 'offices.json'), []).map((o) => o.id).join(', ');
  console.error(`Which office? Pass --office <id> (${ids || 'see ~/agent-offices'}).`);
  process.exit(2);
}
const FILE = path.join(ROOT, office, 'todo.json');
const load = () => { const d = readJson(FILE, null) || {}; return { items: Array.isArray(d.items) ? d.items : [], nextId: d.nextId || 1 }; };
function save(d) { const tmp = `${FILE}.${process.pid}.tmp`; fs.writeFileSync(tmp, JSON.stringify(d, null, 2)); fs.renameSync(tmp, FILE); }
const fmtTime = (t) => new Date(t).toLocaleString('en-US', { month: 'short', day: 'numeric', hour: 'numeric', minute: '2-digit' });
const line = (it) => `#${it.id} [${it.done ? 'x' : ' '}] ${it.text}${it.assignees?.length ? `  (→ ${it.assignees.join(', ')})` : ''}${it.notes?.length ? `  · ${it.notes.length} note${it.notes.length > 1 ? 's' : ''}` : ''}`;
function find(d, id) { const it = d.items.find((x) => String(x.id) === String(id).replace(/^#/, '')); if (!it) { console.error(`No item #${id} in ${office}.`); process.exit(1); } return it; }

const d = load();
switch (cmd) {
  case 'list': case 'ls': {
    const items = d.items.filter((x) => all || !x.done);
    console.log(items.length ? items.map(line).join('\n') : `(${office} to-do list is empty)`);
    break;
  }
  case 'mine': {
    const items = d.items.filter((x) => !x.done && (x.assignees || []).some((a) => a.toLowerCase() === as.toLowerCase()));
    console.log(items.length ? items.map(line).join('\n') : `(nothing assigned to ${as} in ${office})`);
    break;
  }
  case 'show': {
    const it = find(d, rest[0]);
    console.log(line(it));
    for (const n of it.notes || []) console.log(`  - ${n.by}, ${fmtTime(n.at)}: ${n.text}`);
    break;
  }
  case 'note': case 'comment': {
    const it = find(d, rest[0]); const text = rest.slice(1).join(' ').trim();
    if (!text) { console.error('todo note <id> "text"'); process.exit(1); }
    (it.notes = it.notes || []).push({ by: as, at: Date.now(), text }); save(d);
    console.log(`Noted on #${it.id}.`);
    break;
  }
  case 'add': {
    const text = rest.join(' ').trim();
    if (!text) { console.error('todo add "text"'); process.exit(1); }
    const it = { id: d.nextId++, text, done: false, createdAt: Date.now(), by: as, assignees: [], notes: [] };
    d.items.push(it); save(d);
    console.log(`Added #${it.id}.`);
    break;
  }
  case 'done': case 'undo': {
    const it = find(d, rest[0]); it.done = cmd === 'done'; it.doneAt = it.done ? Date.now() : null;
    (it.notes = it.notes || []).push({ by: as, at: Date.now(), text: it.done ? 'Marked done.' : 'Reopened.' }); save(d);
    console.log(`#${it.id} ${it.done ? 'done' : 'reopened'}.`);
    break;
  }
  default:
    console.log('todo list [--all] | mine | show <id> | note <id> "text" | add "text" | done <id> | undo <id>   [--office <id>] [--as <name>]');
}
