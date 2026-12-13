// Agent Office for VS Code: every Claude or ChatGPT terminal is a little person in
// a cute pixel office. People are real VS Code terminals running the `claude` or
// `codex` CLI: ones you hire here, plus any sessions you already have open.
//
// How we know what each person is doing (polled every 2 seconds):
//  - Claude publishes its live status in ~/.claude/sessions/<pid>.json
//    (busy / waiting + why / idle). Hired people also send hooks for activity text.
//  - ChatGPT (Codex) writes every step to a session log in ~/.codex/sessions.
//    "task_complete" = done; still mid-task but gone quiet = probably needs you.

const vscode = require('vscode');
const http = require('http');
const fs = require('fs');
const fsp = fs.promises;
const path = require('path');
const os = require('os');
const crypto = require('crypto');
const { execFile } = require('child_process');

const HOME = os.homedir();
const CODEX_QUIET_MS = 25_000; // mid-task silence before a ChatGPT person probably needs you
const STARTUP_QUIET_MS = 20_000; // a hired person with no session yet (trust/login prompts)
const NAMES = ['Pip', 'Juno', 'Ollie', 'Bea', 'Kit', 'Milo', 'Nova', 'Remy', 'Tula', 'Ziggy', 'Bo', 'Wren', 'Iggy', 'Lumi', 'Poppy', 'Sunny', 'Moss', 'Dot', 'Fig', 'Hazel'];
const HAIR = ['#5b3a29', '#2b2233', '#e0893a', '#f2d06b', '#a0522d', '#f4b6c2', '#8e7cc3', '#6fb3d2'];

let ctx, panel, server, port, statusItem, tick, log;
const LOG_FILE = require('path').join(require('os').homedir(), '.agent-office.log');
const say = (...a) => {
  const line = `[${new Date().toLocaleTimeString()}] ${a.join(' ')}`;
  try { log?.appendLine(line); } catch {}
  try { require('fs').appendFileSync(LOG_FILE, line + '\n'); } catch {}
};
let rooms = []; // legacy (pre-offices); offices[].rooms is the source now
let mcps = [];
let mcpStatus = 'loading';
let books = []; // .md files
let secrets = []; // .env files
let libStatus = 'loading';
const people = new Map(); // id -> person (with .terminal)
const scanning = new Set(); // terminals being checked right now

// ---------- small helpers ----------

function findBin(name) {
  for (const dir of [path.join(HOME, '.local', 'bin'), '/opt/homebrew/bin', '/usr/local/bin', '/usr/bin']) {
    const p = path.join(dir, name);
    if (fs.existsSync(p)) return p;
  }
  return name;
}
const BRAINS = {
  claude: { label: 'Claude', bin: () => findBin('claude') },
  codex: { label: 'ChatGPT', bin: () => findBin('codex') },
  // Gemini and Grok report their own status by running one curl command (see selfReportBrief).
  // Point AGENT_OFFICE_GEMINI_BIN / AGENT_OFFICE_GROK_BIN at a different CLI if yours lives elsewhere.
  gemini: { label: 'Gemini', bin: () => process.env.AGENT_OFFICE_GEMINI_BIN || findBin('gemini'), selfReport: true },
  grok: { label: 'Grok', bin: () => process.env.AGENT_OFFICE_GROK_BIN || findBin('grok'), selfReport: true },
  none: { label: 'Terminal', bin: () => process.env.SHELL || '/bin/zsh' },
};
const run = (cmd, args, opts = {}) => new Promise((res) => execFile(cmd, args, { timeout: 5000, maxBuffer: 8e6, ...opts }, (e, out) => res(String(out || ''))));
const readJson = (f) => { try { return JSON.parse(fs.readFileSync(f, 'utf8')); } catch { return null; } };
const mtime = (f) => { try { return fs.statSync(f).mtimeMs; } catch { return 0; } };
const slug = (dir) => dir.replace(/[^A-Za-z0-9]/g, '-');
const cleanTitle = (s) => String(s || '').replace(/^[^A-Za-z0-9]+/, '').trim();

function workspaceDir() {
  const f = vscode.workspace.workspaceFolders?.[0];
  return f ? f.uri.fsPath : fs.existsSync(path.join(HOME, 'dev')) ? path.join(HOME, 'dev') : HOME;
}
function roomCwd(room, office) {
  const c = (room.cwd || '').replace(/^~(?=$|\/)/, HOME);
  if (c && fs.existsSync(c)) return c;
  const own = (office?.folders || []).find((f) => fs.existsSync(f));
  return own || workspaceDir();
}
function defaultRooms() {
  return [
    { id: 'coding', name: 'Coding', color: '#6c9cff', cwd: '', prompt: 'You are working in the Coding room. Focus on writing, fixing and shipping code.' },
    { id: 'design', name: 'Design', color: '#ff8fbf', cwd: '', prompt: 'You are working in the Design room. Focus on UI, visuals, copy and polish.' },
    { id: 'research', name: 'Research', color: '#ffcc66', cwd: '', prompt: 'You are working in the Research room. Focus on finding, reading and summarizing information. Cite sources.' },
    { id: 'social', name: 'Social Media', color: '#7fd6a0', cwd: '', prompt: 'You are working in the Social Media room. Draft and schedule posts. Never publish anything without asking first.' },
  ];
}
const roomFor = (key) => (ctx.globalState.get('roomByKey') || {})[key];
function rememberRoom(key, roomId) {
  const map = { ...(ctx.globalState.get('roomByKey') || {}), [key]: roomId };
  ctx.globalState.update('roomByKey', map);
}

// ---------- offices ----------
// An office = a set of project folders + its own context folder
// ~/agent-offices/<id>/ (OFFICE.md front door, notes/, journal/YYYY-MM-DD.md).
// People in an office get its context; the journal is written for them when they
// finish. The Monument (hq) holds your global context and sees every library.
const OFFICE_HOME = path.join(HOME, 'agent-offices');
// Your name in prompts and to-do notes. Set AGENT_OFFICE_OWNER to change it.
const OWNER = process.env.AGENT_OFFICE_OWNER || ((n) => n.charAt(0).toUpperCase() + n.slice(1))(os.userInfo().username || 'Owner');
const devDirs = (...n) => n.map((x) => path.join(HOME, 'dev', x));
const docDirs = (...n) => n.map((x) => path.join(HOME, 'Documents', x));
const OFFICE_SEED = [
  { id: 'hq', name: 'The Monument', style: 'monument', folders: [], keywords: '' },
  { id: 'business', name: 'My Business', style: 'sherwood', folders: [],
    keywords: 'customer customers client clients invoice invoices sales lead leads crew crews job jobs payroll quote quotes' },
  { id: 'personal', name: 'Personal Life', style: 'home', folders: [],
    keywords: 'family taxes tax doctor dentist dinner birthday gift gifts personal home house car vacation trip resume job interview' },
  { id: 'workshop', name: 'Workshop', style: 'blueprint', folders: [],
    keywords: 'extension mcp tooling workshop vscode script scripts' },
];
const OFFICE_STYLES = ['sherwood', 'home', 'toybox', 'cafe', 'neon', 'lab', 'terminal', 'blueprint'];
let offices = [];
const officeById = (id) => offices.find((o) => o.id === id) || offices.find((o) => o.id === 'hq') || offices[0];
const contextDir = (o) => path.join(OFFICE_HOME, o.id);
// Save to VS Code state and to each office's editable ~/agent-offices/<id>/office.json.
function saveOffices() {
  ctx.globalState.update('offices', offices);
  for (const o of offices) writeOfficeFile(o);
}

// ---------- office.json: the hand-editable source of truth for an office and its rooms ----------
// Edit ~/agent-offices/<id>/office.json in any editor (or use EDIT ROOMS in the office); the
// extension notices within ~2 seconds and redraws. A brand-new folder with an office.json
// becomes a new office.
const officeFile = (o) => path.join(contextDir(o), 'office.json');
const officeFileText = new Map(); // id -> what we last wrote or read (skip rewrites that change nothing)
const officeFileMtime = new Map(); // id -> mtime we last saw
const officeFileBad = new Map(); // id -> mtime of a file we already warned about
const BACKGROUNDS = ['sherwood', 'home', 'toybox', 'cafe', 'neon', 'lab', 'terminal', 'blueprint', 'monument'];
const FILE_HELP = [
  'Edit this file to change the office. Agent Office reloads it within ~2 seconds of saving.',
  `style = the office's look. background (per room) overrides it for that room. Choices: ${BACKGROUNDS.join(', ')}.`,
  'Rooms are drawn in the order listed. id: keep it the same to keep people in the room (new rooms can leave it out).',
  "folder = where people hired into the room start (blank = the office's first project folder).",
  'instructions = added to the system prompt of everyone hired into the room. keywords = words that walk people into this room.',
  'Changing instructions only affects people hired after the change (use ANNOUNCE to tell people already working).',
];
const isHex = (c) => /^#[0-9a-f]{6}$/i.test(String(c || ''));
const roomSlug = (name) => String(name).toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-|-$/g, '') || 'room';
function officeToFile(o) {
  return {
    _help: FILE_HELP,
    name: o.name,
    style: o.style || 'blueprint',
    keywords: o.keywords || '',
    folders: (o.folders || []).map(tilde),
    rooms: (o.rooms || []).map((r) => ({
      id: r.id, name: r.name, color: r.color, background: r.background || '',
      folder: r.cwd || '', keywords: r.keywords || '', instructions: r.prompt || '',
    })),
  };
}
const officeText = (o) => JSON.stringify(officeToFile(o), null, 2) + '\n';
function writeOfficeFile(o) {
  const text = officeText(o);
  if (officeFileText.get(o.id) === text && fs.existsSync(officeFile(o))) return;
  try {
    fs.mkdirSync(contextDir(o), { recursive: true });
    fs.writeFileSync(officeFile(o), text);
    officeFileText.set(o.id, text);
    officeFileMtime.set(o.id, mtime(officeFile(o)));
  } catch (e) { say('office.json write failed', o.id, e?.message || e); }
}
// Apply an edited config (from office.json or the EDIT ROOMS dialog) onto an office. Throws on bad input.
function applyOfficeConfig(o, cfg) {
  if (!cfg || typeof cfg !== 'object' || Array.isArray(cfg)) throw new Error('not a JSON object');
  const name = String(cfg.name ?? o.name).trim().slice(0, 40);
  if (!name) throw new Error('office name is empty');
  if (!Array.isArray(cfg.rooms) || !cfg.rooms.length) throw new Error('needs at least one room in "rooms"');
  const used = new Set();
  const rooms = cfg.rooms.map((r, i) => {
    if (!r || typeof r !== 'object') throw new Error(`room #${i + 1} is not an object`);
    const rname = String(r.name || '').trim().slice(0, 24);
    if (!rname) throw new Error(`room #${i + 1} has no name`);
    let id = String(r.id || '').trim() || roomSlug(rname);
    for (let n = 2; used.has(id); n++) id = `${roomSlug(rname)}-${n}`;
    used.add(id);
    const old = (o.rooms || []).find((x) => x.id === id);
    const bg = String(r.background ?? r.style ?? '').trim();
    return {
      id, name: rname,
      color: isHex(r.color) ? r.color : old?.color || '#b39dff',
      background: BACKGROUNDS.includes(bg) ? bg : '',
      cwd: String(r.folder ?? r.cwd ?? '').trim(),
      keywords: String(r.keywords || '').toLowerCase().trim(),
      prompt: String(r.instructions ?? r.prompt ?? '').trim() || `You are working in the ${rname} room.`,
    };
  });
  o.name = name;
  if (BACKGROUNDS.includes(cfg.style)) o.style = cfg.style;
  if (cfg.keywords != null) o.keywords = String(cfg.keywords).toLowerCase().trim();
  if (Array.isArray(cfg.folders)) o.folders = cfg.folders.map((f) => String(f).trim().replace(/^~(?=$|\/)/, HOME)).filter(Boolean);
  o.rooms = rooms;
  // Anyone standing in a room that no longer exists moves to the first room.
  for (const p of people.values()) if (p.officeId === o.id && !rooms.some((r) => r.id === p.roomId)) { p.roomId = rooms[0].id; post({ t: 'person', person: publicPerson(p) }); }
}
function readOfficeFile(o, quiet) {
  const f = officeFile(o);
  const m = mtime(f);
  if (!m) return false;
  officeFileMtime.set(o.id, m);
  try {
    applyOfficeConfig(o, JSON.parse(fs.readFileSync(f, 'utf8')));
    officeFileBad.delete(o.id);
    officeFileText.set(o.id, officeText(o));
    return true;
  } catch (e) {
    if (!quiet && officeFileBad.get(o.id) !== m) {
      vscode.window.showWarningMessage(`Agent Office: couldn't read ${tilde(f)} (${e?.message || e}). Keeping the last good version.`, 'Open file')
        .then((pick) => pick && vscode.window.showTextDocument(vscode.Uri.file(f)));
    }
    officeFileBad.set(o.id, m);
    say('office.json bad', o.id, e?.message || e);
    return false;
  }
}
// New offices: a folder ~/agent-offices/<id>/ with an office.json we don't know yet.
function discoverOffices() {
  let added = false;
  try {
    for (const d of fs.readdirSync(OFFICE_HOME, { withFileTypes: true })) {
      if (!d.isDirectory() || offices.some((o) => o.id === d.name) || !/^[a-z0-9][a-z0-9-]*$/i.test(d.name)) continue;
      if (!fs.existsSync(path.join(OFFICE_HOME, d.name, 'office.json'))) continue;
      const o = { id: d.name, name: d.name, style: 'blueprint', folders: [], keywords: '', rooms: [] };
      if (!readOfficeFile(o)) continue;
      offices.push(o); ensureOfficeFiles(o); added = true; say('office discovered', o.id);
    }
  } catch {}
  return added;
}
// Runs every couple of seconds: pick up hand edits to any office.json.
function checkOfficeFiles(scanNew) {
  let changed = false;
  for (const o of offices) {
    const m = mtime(officeFile(o));
    if (!m) { officeFileText.delete(o.id); writeOfficeFile(o); continue; } // deleted: put it back
    if (m === officeFileMtime.get(o.id)) continue;
    if (readOfficeFile(o)) { changed = true; say('office.json reloaded', o.id); }
  }
  if (scanNew && discoverOffices()) changed = true;
  if (changed) { ctx.globalState.update('offices', offices); installTodoCli(); pushState(); pushTodos(); reloadLibrarySoon(); }
}
const officeFor = (key) => (ctx.globalState.get('officeByKey') || {})[key];
function rememberOffice(key, id) { ctx.globalState.update('officeByKey', { ...(ctx.globalState.get('officeByKey') || {}), [key]: id }); }
const tilde = (f) => (f.startsWith(HOME) ? '~' + f.slice(HOME.length) : f);
const dayKey = (d = new Date()) => `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`;

function personalRooms() {
  return [
    { id: 'family', name: 'Family', color: '#ff8fbf', cwd: '', prompt: 'You are in the Family room: family, friends, messages, gifts, dates. Never send a message without showing ${OWNER} the draft first.' },
    { id: 'money', name: 'Money & Taxes', color: '#7fd6a0', cwd: '', prompt: 'You are in the Money & Taxes room: taxes, bills, budgets, reimbursements. You are not a licensed financial advisor.' },
    { id: 'career', name: 'Career', color: '#6c9cff', cwd: '', prompt: 'You are in the Career room: resumes, job applications, school, interviews.' },
    { id: 'errands', name: 'Errands', color: '#ffcc66', cwd: '', prompt: 'You are in the Errands room: printing, appointments, logins, everyday tasks.' },
  ];
}
function lobbyRoom() { return { id: 'lobby', name: 'Plaza', color: '#ffd27a', cwd: '', prompt: `You are at the Monument, home of ${OWNER}'s global context.` }; }
function initOffices() {
  const saved = ctx.globalState.get('offices');
  const oldRooms = ctx.globalState.get('rooms');
  const list = saved && saved.length ? saved : OFFICE_SEED.map((o) => ({ ...o, folders: [...o.folders] }));
  for (const seed of OFFICE_SEED) if (!list.some((o) => o.id === seed.id)) list.splice(seed.id === 'hq' ? 0 : list.length, 0, { ...seed, folders: [...seed.folders] });
  for (const o of list) {
    if (!o.rooms || !o.rooms.length) o.rooms = o.id === 'hq' ? [lobbyRoom()] : o.id === 'personal' ? personalRooms() : JSON.parse(JSON.stringify(oldRooms && oldRooms.length ? oldRooms : defaultRooms()));
  }
  offices = list;
  for (const o of offices) readOfficeFile(o); // hand edits made while VS Code was closed win
  discoverOffices();
  saveOffices();
  for (const o of offices) ensureOfficeFiles(o);
}
function ensureOfficeFiles(o) {
  const dir = contextDir(o);
  try {
    fs.mkdirSync(path.join(dir, 'notes'), { recursive: true });
    fs.mkdirSync(path.join(dir, 'journal'), { recursive: true });
    const front = path.join(dir, 'OFFICE.md');
    if (fs.existsSync(front)) return;
    const folders = (o.folders || []).filter((f) => fs.existsSync(f));
    const body = o.id === 'hq' ? [
      `# The Monument`, '',
      'The center of the Agent Office city. This is the ultimate context: it applies to every office.', '',
      '## Global context', '- `~/CLAUDE.md` and `~/.claude/CLAUDE.md`: rules for every agent',
      `- \`~/.claude/projects/${HOME.replace(/[^A-Za-z0-9]/g, '-')}/memory/\`: durable memory (\`MEMORY.md\` is the index)`, '',
      '## Offices', ...offices.filter((x) => x.id !== 'hq').map((x) => `- **${x.name}**: \`${tilde(contextDir(x))}/OFFICE.md\``), '',
      '## How to work here', '- Facts that are true across every office belong in memory, not in an office.',
      '- Agent Office writes `journal/` automatically when someone at the Monument finishes a task.', '',
    ] : [
      `# ${o.name} office`, '',
      `Front door for every agent working in the ${o.name} office of ${OWNER}'s Agent Office.`, '',
      '## Project folders', ...(folders.length ? folders.map((f) => `- \`${tilde(f)}\``) : ['- (none yet)']), '',
      '## How to work here',
      "- Read this file, then today's journal in `journal/`, before starting.",
      '- Durable knowledge for this office goes in `notes/`, one topic per .md file. Update an existing note instead of making a near-duplicate, and add new notes to the index below.',
      '- Agent Office writes the daily journal (`journal/YYYY-MM-DD.md`) automatically when someone finishes a task.',
      "- Secrets are the `.env` files in the project folders. Read only the keys you need and never print values.",
      `- ${OWNER}'s global rules (\`~/CLAUDE.md\`, memory) still apply here.`, '',
      '## Notes index', '- (none yet)', '',
    ];
    fs.writeFileSync(front, body.join('\n'));
  } catch (e) { say('office files', o.id, e?.message || e); }
}
// Which office a file or folder belongs to (deepest matching folder wins).
function officeForPath(f) {
  let best = null, len = -1;
  for (const o of offices) for (const d of [...(o.folders || []), contextDir(o)]) {
    if ((f === d || f.startsWith(d + path.sep)) && d.length > len) { best = o; len = d.length; }
  }
  return best;
}
function officeWords(o) {
  return new Set([...String(o.keywords || '').toLowerCase().split(/\s+/), ...String(o.name).toLowerCase().split(/\W+/).filter((w) => w.length > 3)].filter(Boolean));
}
function pickOffice(text) {
  const words = String(text || '').toLowerCase().match(/[a-z]+/g) || [];
  if (!words.length) return null;
  let best = null, bestScore = 0, tie = false;
  for (const o of offices) {
    if (o.id === 'hq') continue;
    const set = officeWords(o);
    const score = words.reduce((n, w) => n + (set.has(w) ? 1 : 0), 0);
    if (score > bestScore) { best = o; bestScore = score; tie = false; } else if (score && score === bestScore) tie = true;
  }
  return bestScore && !tie ? best : null;
}
// What a hired agent is told on day one.
function officeBrief(o) {
  const dir = tilde(contextDir(o));
  const folders = (o.folders || []).filter((f) => fs.existsSync(f)).map(tilde);
  return [
    `You work in the ${o.name} office of ${OWNER}'s Agent Office.`,
    `Office context lives in ${dir}. Before starting, read ${dir}/OFFICE.md and today's journal ${dir}/journal/${dayKey()}.md (yesterday's too if today's is empty).`,
    folders.length ? `This office's project folders: ${folders.join(', ')}.` : '',
    `When you learn something durable about this office (decisions, how-tos, gotchas), add or update a .md file in ${dir}/notes/ and keep the notes index in OFFICE.md current. Don't make near-duplicates of existing notes.`,
    'The daily journal is written for you automatically when you finish a task.',
    `This office has a to-do list ${OWNER} keeps: \`${TODO_CMD} list --office ${o.id}\` (also mine / show <id> / note <id> "text" / done <id>; add --as "<your name>"). Read it when he mentions an item, and log useful findings on the item with note.`,
    "Secrets are the .env files in this office's project folders: read only the keys you need and never print values.",
  ].filter(Boolean).join('\n');
}
// One line typed into an already-running agent's terminal (BRIEF button).
function briefLine(o) {
  const dir = tilde(contextDir(o));
  return `You're now working in the ${o.name} office. Read ${dir}/OFFICE.md and today's journal ${dir}/journal/${dayKey()}.md for context, and save durable notes about this office as .md files in ${dir}/notes/ (update existing notes instead of duplicating).`;
}
// The office journal: one entry each time someone in the office finishes.
function writeJournal(p) {
  const summary = String(p.summary || '').trim();
  if (!summary || p.brain === 'none') return;
  const h = crypto.createHash('sha1').update(summary).digest('hex').slice(0, 12);
  if (p.journaled === h) return;
  p.journaled = h;
  const o = officeById(p.officeId);
  const now = new Date();
  const file = path.join(contextDir(o), 'journal', `${dayKey(now)}.md`);
  const ask = p.brain === 'claude' ? lastClaudePrompt(p.transcript) : p.rollout ? lastCodexPrompt(p.rollout) : '';
  const room = o.rooms.find((r) => r.id === p.roomId)?.name || '';
  const time = now.toLocaleTimeString('en-US', { hour: 'numeric', minute: '2-digit' });
  try {
    fs.mkdirSync(path.dirname(file), { recursive: true });
    if (!fs.existsSync(file)) fs.writeFileSync(file, `# ${o.name} journal · ${now.toLocaleDateString('en-US', { weekday: 'long', month: 'long', day: 'numeric', year: 'numeric' })}\n\nWritten by Agent Office each time someone in this office finishes a task.\n`);
    const asked = ask ? `**Asked:** ${ask.replace(/\s+/g, ' ').slice(0, 400)}\n\n` : '';
    fs.appendFileSync(file, `\n## ${time} · ${p.name} (${p.brainLabel})${room ? ` · ${room}` : ''}\n${asked}${summary.slice(0, 2500)}\n`);
    say('journal', o.id, p.name);
    reloadLibrarySoon();
  } catch (e) { say('journal failed', e?.message || e); }
}

function publicOffice(o) {
  return { id: o.id, name: o.name, style: o.style, keywords: o.keywords || '', rooms: o.rooms, contextDir: tilde(contextDir(o)), folders: (o.folders || []).filter((f) => fs.existsSync(f)).map(tilde), allFolders: (o.folders || []).map(tilde) };
}
function publicPerson(p) {
  const { terminal, transcript, rollout, teamSig, roomBasis, askSig, watchSig, pending, ...rest } = p;
  rest.pendingCount = (pending || []).length;
  if (rest.status !== 'needs') rest.ask = null; // only meaningful while they wait on you
  else rest.watch = null;
  return rest;
}
const post = (msg) => panel?.webview.postMessage(msg);
function pushState() {
  post({ t: 'state', offices: offices.map(publicOffice), people: [...people.values()].map(publicPerson), mcps, mcpStatus, books, secrets: secrets.map(publicSecret), libStatus, presets: loadPresets() });
  updateStatusBar();
}

function update(id, patch, quiet) {
  const p = people.get(id);
  if (!p) return;
  const before = p.status;
  Object.assign(p, patch);
  if (patch.status && patch.status !== before) {
    p.statusAt = Date.now();
    if (!quiet && patch.status === 'needs') notifyNeeds(p);
    if (!quiet && patch.status === 'done' && before === 'working') notifyDone(p);
    if (patch.status === 'done' && before === 'working') setTimeout(() => writeJournal(p), 1500); // let the Stop hook's summary land
    if (before === 'needs' && p.pending?.length) setTimeout(() => flushPending(p), 1200); // announcements held while they waited on you
  }
  post({ t: 'person', person: publicPerson(p) });
  updateStatusBar();
}

function notifyNeeds(p) {
  vscode.window.showInformationMessage(`${p.name} needs you: ${p.needText || 'check their terminal'}`, 'Answer in office', 'Open terminal').then((pick) => {
    if (pick === 'Open terminal') p.terminal?.show();
    else if (pick) { openOffice(); setTimeout(() => post({ t: 'openPerson', id: p.id }), 400); }
  });
}
function notifyDone(p) {
  vscode.window.showInformationMessage(`${p.name} is done!`, 'See what they did').then((pick) => {
    if (pick) { openOffice(); setTimeout(() => post({ t: 'openPerson', id: p.id }), 400); }
  });
}

function updateStatusBar() {
  if (!statusItem) return;
  const all = [...people.values()];
  const count = (s) => all.filter((p) => p.status === s).length;
  const needs = count('needs'), working = count('working'), done = count('done');
  const parts = [];
  if (working) parts.push(`${working} working`);
  if (needs) parts.push(`${needs} need${needs === 1 ? 's' : ''} you`);
  if (done) parts.push(`${done} done`);
  statusItem.text = `$(organization) ${parts.length ? parts.join(' · ') : 'Agent Office'}`;
  statusItem.backgroundColor = needs ? new vscode.ThemeColor('statusBarItem.warningBackground') : undefined;
  statusItem.tooltip = 'Open the Agent Office';
}

// ---------- hook server (hired Claude people report tool activity) ----------

function startServer() {
  return new Promise((resolve) => {
    server = http.createServer((req, res) => {
      const url = new URL(req.url, 'http://x');
      if (req.method !== 'POST' || url.pathname !== '/hook') { res.writeHead(404); return res.end(); }
      let body = '';
      req.on('data', (c) => { body += c; if (body.length > 4e6) req.destroy(); });
      req.on('end', () => {
        let payload = {};
        try { payload = JSON.parse(body || '{}'); } catch { payload = { text: body }; }
        if (url.searchParams.get('s')) payload.s = url.searchParams.get('s');
        handleHook(url.searchParams.get('event'), payload, url.searchParams.get('id'));
        res.end('ok');
      });
    });
    server.listen(0, '127.0.0.1', () => { port = server.address().port; resolve(); });
  });
}
function hookCmd(event) {
  return `curl -s -m 2 -X POST --data-binary @- "http://127.0.0.1:${port}/hook?event=${event}&id=$AO_PERSON_ID" >/dev/null 2>&1 || true`;
}
// For CLIs without hooks: the agent reports its own status with one shell command.
function selfReportBrief(id) {
  const cmd = (s, what) => `curl -s -m 2 -X POST --data-binary "${what}" "http://127.0.0.1:${port}/hook?event=status&s=${s}&id=${id}"`;
  return [
    'Agent Office shows the user what you are doing. Report your status by running these shell commands yourself:',
    `- When you start a task: ${cmd('working', '<what you are doing, a few words>')}`,
    `- When you need the user (a question, a login, a permission): ${cmd('needs', '<what you need>')}`,
    `- When you finish: ${cmd('done', '<one short paragraph: what you did and anything they must do>')}`,
  ].join('\n');
}
function claudeSettings() {
  return JSON.stringify({
    hooks: {
      PreToolUse: [{ matcher: '*', hooks: [{ type: 'command', command: hookCmd('tool') }] }],
      Stop: [{ hooks: [{ type: 'command', command: hookCmd('stop') }] }],
    },
  });
}
const TOOL_LABELS = {
  Bash: 'Running a command', Read: 'Reading a file', Edit: 'Editing code', Write: 'Writing a file',
  Grep: 'Searching code', Glob: 'Looking for files', WebSearch: 'Searching the web', WebFetch: 'Reading a web page',
  Task: 'Briefing a helper', Agent: 'Briefing a helper', TodoWrite: 'Making a to-do list',
};
function handleHook(event, payload, id) {
  const p = people.get(id);
  if (!p) return;
  if (event === 'tool') {
    const tool = String(payload.tool_name || '');
    const label = tool.startsWith('mcp__') ? `Using ${tool.split('__')[1]}` : TOOL_LABELS[tool] || `Using ${tool}`;
    const ti = payload.tool_input || {};
    // Remember the call: PreToolUse fires before the permission prompt, and the transcript doesn't
    // get the tool_use until the call finishes, so this is how we can show what they're asking.
    p.lastTool = { id: String(payload.tool_use_id || ''), tool, input: ti, at: Date.now(), helper: !!payload.agent_id };
    const detail = ti.file_path || ti.command || ti.query || ti.url || '';
    update(id, { activity: detail ? `${label}: ${String(detail).slice(0, 80)}` : label });
  } else if (event === 'stop' && payload.last_assistant_message) {
    update(id, { summary: String(payload.last_assistant_message).trim() });
  } else if (event === 'status') {
    // Self-reported by Gemini / Grok people: ?event=status&s=working|needs|done, body = plain text.
    const st = String(payload.s || '').toLowerCase(), text = String(payload.text || '').trim().slice(0, 4000);
    if (st === 'working') update(id, { status: 'working', activity: text || 'Working…', needText: '', summary: '' });
    else if (st === 'needs') update(id, { status: 'needs', needText: text || 'Needs you. Check the terminal.' });
    else if (st === 'done') update(id, { status: 'done', activity: '', needText: '', summary: text || p.summary });
  } else if (event === 'codex-done') {
    update(id, { summary: String(payload['last-assistant-message'] || '').trim() || p.summary });
  }
}

// ---------- finding the agent behind a terminal ----------

async function processTable() {
  const out = await run('/bin/ps', ['-Ao', 'pid=,ppid=,lstart=,command=']);
  const rows = out.split('\n').map((l) => {
    const m = l.trim().match(/^(\d+)\s+(\d+)\s+(\w{3}\s+\w{3}\s+\d+\s+[\d:]+\s+\d{4})\s+(.*)$/);
    return m && { pid: +m[1], ppid: +m[2], start: Date.parse(m[3]) || 0, cmd: m[4] };
  }).filter(Boolean);
  const kids = new Map();
  for (const r of rows) { if (!kids.has(r.ppid)) kids.set(r.ppid, []); kids.get(r.ppid).push(r); }
  return { rows, kids, byPid: new Map(rows.map((r) => [r.pid, r])) };
}
function agentUnder(rootPid, table) {
  const queue = [rootPid];
  for (let depth = 0; queue.length && depth < 400; depth++) {
    const pid = queue.shift();
    const r = table.byPid.get(pid);
    if (r) {
      const exe = r.cmd.split(' ')[0];
      if (/(^|\/)claude$/.test(exe) && !/--chrome-native-host|mcp serve/.test(r.cmd)) return { brain: 'claude', pid: r.pid, start: r.start };
      if (/(^|\/)codex$/.test(exe) && !/app-server|mcp-server/.test(r.cmd)) return { brain: 'codex', pid: r.pid, start: r.start };
      if (/(^|\/)gemini(\s|$)/.test(r.cmd)) return { brain: 'gemini', pid: r.pid, start: r.start };
      if (/(^|\/)grok(\s|$)/.test(r.cmd)) return { brain: 'grok', pid: r.pid, start: r.start };
    }
    for (const k of table.kids.get(pid) || []) queue.push(k.pid);
  }
  return null;
}
async function processCwd(pid) {
  const out = await run('/usr/sbin/lsof', ['-a', '-d', 'cwd', '-Fn', '-p', String(pid)]);
  const line = out.split('\n').find((l) => l.startsWith('n'));
  return line ? line.slice(1) : '';
}

// Every terminal in VS Code is a person. Plain shells have no hat; when `claude`
// or `codex` starts inside one, they put on that AI's hat.
async function scanTerminals() {
  try { await scanTerminalsInner(); } catch (e) { say('scan failed:', e?.stack || e); }
}
async function scanTerminalsInner() {
  const tracked = new Set([...people.values()].map((p) => p.terminal));
  for (const term of vscode.window.terminals) {
    if (tracked.has(term) || scanning.has(term)) continue;
    scanning.add(term);
    try { await adopt(term); } finally { scanning.delete(term); }
  }
}

async function adopt(term) {
  const id = crypto.randomUUID().slice(0, 8);
  const shellPid = await term.processId;
  const key = `term:${shellPid || id}`;
  const taken = new Set([...people.values()].map((p) => p.name));
  const seed = Math.abs([...key].reduce((h, c) => (h * 31 + c.charCodeAt(0)) | 0, 7));
  const name = NAMES.slice(seed % NAMES.length).concat(NAMES).find((n) => !taken.has(n)) || `Agent ${people.size + 1}`;
  const now = Date.now();
  say('adopt terminal', JSON.stringify(term.name), 'shell pid', shellPid);
  people.set(id, {
    id, name, officeId: officeFor(key) || 'hq', roomId: roomFor(key) || officeById(officeFor(key) || 'hq').rooms[0]?.id, brain: 'none', brainLabel: 'Terminal', cwd: HOME, key, adopted: true,
    shellPid, pid: null, procStart: now, hair: HAIR[seed % HAIR.length],
    task: cleanTitle(term.name), status: 'idle', statusAt: now, activity: '', needText: '', summary: '',
    createdAt: now, terminal: term, transcript: null, rollout: null,
  });
  post({ t: 'person', person: publicPerson(people.get(id)) });
  updateStatusBar();
  await detectAgent(people.get(id), await processTable(), true);
}

// Is claude/codex running inside this person's terminal? Swap their hat if it changed.
async function detectAgent(p, table, first = false) {
  if (!p || !p.shellPid) return;
  const agent = agentUnder(p.shellPid, table);
  const brain = agent ? agent.brain : 'none';
  if (brain === p.brain && (!agent || agent.pid === p.pid)) return;
  const patch = { brain, brainLabel: BRAINS[brain].label, pid: agent?.pid || null, procStart: agent?.start || Date.now(), transcript: null, rollout: null, summary: '', sticky: false };
  if (agent) {
    patch.cwd = (await processCwd(agent.pid)) || HOME;
    const office = !officeFor(p.key) && officeForPath(patch.cwd);
    if (office && office.id !== p.officeId) { patch.officeId = office.id; patch.roomId = office.rooms[0]?.id; }
  }
  Object.assign(p, patch);
  say(p.name, 'is now', brain, agent ? `pid ${agent.pid} cwd ${patch.cwd}` : '');
  update(p.id, { status: agent ? 'working' : 'idle', activity: agent ? 'Getting started…' : '', needText: '' }, true);
  if (agent) await refresh(p, first);
}

// ---------- reading each person's real state ----------

function lastClaudeText(file) {
  try {
    const buf = fs.readFileSync(file, 'utf8');
    const lines = buf.slice(-400_000).trim().split('\n').reverse();
    for (const line of lines) {
      let e; try { e = JSON.parse(line); } catch { continue; }
      if (e.type !== 'assistant') continue;
      const t = (e.message?.content || []).filter((c) => c.type === 'text').map((c) => c.text).join('\n').trim();
      if (t) return t;
    }
  } catch {}
  return '';
}

// ---------- what a waiting person is asking for (read from their transcript) ----------
// The tool call Claude is blocked on is the last tool_use with no tool_result yet. Checked in the
// main transcript first, then the freshest sub-agent (helpers' permission prompts surface in the
// boss's terminal too).
function pendingTool(file) {
  try {
    const lines = fs.readFileSync(file, 'utf8').slice(-600_000).trim().split('\n');
    const done = new Set();
    let last = null;
    for (const line of lines) {
      let e; try { e = JSON.parse(line); } catch { continue; }
      for (const c of Array.isArray(e.message?.content) ? e.message.content : []) {
        if (c.type === 'tool_result' && c.tool_use_id) done.add(c.tool_use_id);
        else if (c.type === 'tool_use' && c.id) last = { id: c.id, tool: String(c.name || ''), input: c.input || {} };
      }
    }
    return last && !done.has(last.id) ? last : null;
  } catch { return null; }
}
// ---------- the Waiting Corner: agents monitoring for something (a text, a deploy, a file) ----------
// A watcher is a background script / Monitor / timed wakeup they started and are waiting to hear back from,
// or a sleep/poll loop running right now. They stand in the corner instead of at their desk.
const WATCH_CMD = /(\bsleep\s+\d|\buntil\b|\bwhile\s+(true|:|\[|!)|\bwatch\s|\btail\s+-[fF]|\bfswatch\b|\binotifywait\b|\bpoll)/i;
const isWatchBash = (ti) => WATCH_CMD.test(String(ti?.command || ''));
function watchLabel(tool, ti = {}) {
  const pick = (...xs) => String(xs.find((x) => x && String(x).trim()) || '').trim().slice(0, 140);
  if (tool === 'Monitor') return pick(ti.description, ti.prompt, 'Watching a background script');
  if (tool === 'ScheduleWakeup') return pick(ti.reason, 'Checking back on a timer');
  if (tool === 'CronCreate') return pick(ti.description, ti.prompt, 'Checking back on a schedule');
  return pick(ti.description, ti.command, 'Waiting for something');
}
const watchCache = new Map(); // file -> { key, watch }
function watchFromTranscript(file) {
  if (!file) return null;
  let st; try { st = fs.statSync(file); } catch { return null; }
  const key = `${st.size}:${st.mtimeMs}`, now = Date.now();
  const hit = watchCache.get(file);
  const fresh = (w) => (w && (!w.until || w.until > now) ? w : null);
  if (hit && hit.key === key) return fresh(hit.watch);
  const pending = new Map(); // tool_use_id -> { what, since, until, taskId, tool }
  let lines = [];
  try { lines = fs.readFileSync(file, 'utf8').slice(-800_000).split('\n'); } catch {}
  const closeTask = (taskId, useId) => { for (const [k, w] of pending) if ((useId && k === useId) || (taskId && w.taskId === taskId)) pending.delete(k); };
  for (const l of lines) {
    if (!/"tool_use"|"tool_result"|task-notification/.test(l)) continue;
    let e; try { e = JSON.parse(l); } catch { continue; }
    const at = Date.parse(e.timestamp) || now, c = e.message?.content;
    const blocks = Array.isArray(c) ? c : typeof c === 'string' ? [{ type: 'text', text: c }] : [];
    for (const b of blocks) {
      if (b.type === 'tool_use') {
        const ti = b.input || {};
        if (b.name === 'Monitor') pending.set(b.id, { tool: 'Monitor', what: watchLabel('Monitor', ti), since: at });
        else if (b.name === 'Bash' && ti.run_in_background && isWatchBash(ti)) pending.set(b.id, { tool: 'Bash', what: watchLabel('Bash', ti), since: at });
        else if (b.name === 'ScheduleWakeup') {
          for (const [k, w] of pending) if (w.tool === 'ScheduleWakeup') pending.delete(k);
          if (!ti.stop) pending.set(b.id, { tool: 'ScheduleWakeup', what: watchLabel('ScheduleWakeup', ti), since: at, until: at + (Number(ti.delaySeconds) || 300) * 1000 + 120_000 });
        } else if (b.name === 'TaskStop' || b.name === 'KillShell') closeTask(String(ti.task_id || ti.shell_id || ti.id || ''), null);
      } else if (b.type === 'tool_result' && pending.has(b.tool_use_id)) {
        const txt = typeof b.content === 'string' ? b.content : JSON.stringify(b.content || '');
        if (b.is_error) { pending.delete(b.tool_use_id); continue; }
        const m = txt.match(/\bID:?\s*([a-z0-9_-]{5,})/i);
        if (m) pending.get(b.tool_use_id).taskId = m[1];
      } else if (b.type === 'text' && String(b.text).includes('<task-notification>')) {
        const t = String(b.text), g = (tag) => (t.match(new RegExp(`<${tag}>([^<]*)</${tag}>`)) || [])[1] || '';
        if (/^(completed|failed|killed|stopped|error|cancell?ed|timed?_?out)/i.test(g('status'))) closeTask(g('task-id'), g('tool-use-id'));
      }
    }
  }
  // Anything older than 12 hours is stale (the shell is long gone).
  const live = [...pending.values()].filter((w) => now - w.since < 12 * 3600_000).sort((a, b) => b.since - a.since);
  const watch = live[0] ? { what: live[0].what, since: live[0].since, until: live[0].until || 0, count: live.length } : null;
  watchCache.set(file, { key, watch });
  return fresh(watch);
}
function watchOf(p) {
  if (p.status === 'needs') return null;
  // Right now: a sleep/poll loop in the foreground.
  const lt = p.lastTool;
  if (p.status === 'working' && lt && lt.tool === 'Bash' && !lt.input?.run_in_background && isWatchBash(lt.input) && !finishedInTranscript(p.transcript, lt.id))
    return { what: watchLabel('Bash', lt.input), since: lt.at, until: 0, count: 1 };
  // Busy on something else (e.g. handling what the watcher found): they're at their desk.
  if (p.status === 'working') return null;
  return watchFromTranscript(p.transcript);
}

function finishedInTranscript(file, toolUseId) {
  if (!toolUseId) return false;
  try { return fs.readFileSync(file, 'utf8').slice(-600_000).includes(`"tool_use_id":"${toolUseId}"`); } catch { return false; }
}
function pendingAsk(p) {
  if (p.brain !== 'claude') return null;
  // Hired people: the last PreToolUse hook is the call they're blocked on, unless it already finished.
  const lt = p.lastTool;
  if (lt && Date.now() - lt.at < 30 * 60_000 && !['Task', 'Agent'].includes(lt.tool) && !(p.transcript && finishedInTranscript(p.transcript, lt.id))) return describeAsk(lt, lt.helper);
  if (!p.transcript) return null;
  const main = pendingTool(p.transcript);
  if (main && !['Task', 'Agent'].includes(main.tool)) return describeAsk(main, false);
  const dir = path.join(p.transcript.replace(/\.jsonl$/, ''), 'subagents');
  let newest = null;
  try {
    for (const f of fs.readdirSync(dir).filter((x) => x.endsWith('.jsonl'))) {
      const full = path.join(dir, f), mt = mtime(full);
      if (!newest || mt > newest.mt) newest = { full, mt };
    }
  } catch {}
  const sub = newest && Date.now() - newest.mt < 10 * 60_000 ? pendingTool(newest.full) : null;
  return sub ? describeAsk(sub, true) : main ? describeAsk(main, false) : null;
}
const clip = (s, n) => { s = String(s ?? ''); return s.length > n ? s.slice(0, n) + '\n…' : s; };
function describeAsk(t, helper) {
  const i = t.input || {};
  const who = helper ? 'A helper wants to ' : 'Wants to ';
  if (t.tool === 'AskUserQuestion') {
    const q = (i.questions || [])[0] || {};
    return { kind: 'question', title: q.question || 'Has a question for you', detail: q.header || '', options: (q.options || []).map((o) => ({ label: String(o.label || ''), description: String(o.description || '') })).slice(0, 8), multi: !!q.multiSelect, more: (i.questions || []).length > 1 };
  }
  if (t.tool === 'ExitPlanMode') return { kind: 'plan', title: 'Has a plan ready for your OK', detail: clip(i.plan || '', 6000) };
  if (t.tool === 'Bash') return { kind: 'permission', title: who + 'run a command', note: i.description || '', detail: clip(i.command, 3000) };
  if (t.tool === 'Edit' || t.tool === 'MultiEdit') return { kind: 'permission', title: `${who}edit ${path.basename(i.file_path || 'a file')}`, note: i.file_path || '', detail: clip(i.edits ? i.edits.map((e) => `- ${e.old_string}\n+ ${e.new_string}`).join('\n\n') : `- ${i.old_string ?? ''}\n+ ${i.new_string ?? ''}`, 3000) };
  if (t.tool === 'Write') return { kind: 'permission', title: `${who}write ${path.basename(i.file_path || 'a file')}`, note: i.file_path || '', detail: clip(i.content, 3000) };
  if (t.tool === 'WebFetch') return { kind: 'permission', title: who + 'read a web page', note: i.url || '', detail: clip(i.prompt || '', 1000) };
  if (t.tool === 'WebSearch') return { kind: 'permission', title: who + 'search the web', detail: clip(i.query || '', 500) };
  if (t.tool.startsWith('mcp__')) { const [, server, tool] = t.tool.split('__'); return { kind: 'permission', title: `${who}use ${server}: ${tool}`, detail: clip(JSON.stringify(i, null, 2), 3000) }; }
  return { kind: 'permission', title: `${who}use ${t.tool}`, detail: clip(JSON.stringify(i, null, 2), 3000) };
}
// Last few things they did this turn, for the live view while they work.
function recentSteps(file, n = 6) {
  try {
    const lines = fs.readFileSync(file, 'utf8').slice(-300_000).trim().split('\n').reverse();
    const out = [];
    for (const line of lines) {
      let e; try { e = JSON.parse(line); } catch { continue; }
      if (e.type === 'user' && (e.message?.content || []).some?.((c) => c.type === 'text')) break; // start of this turn
      for (const c of [...(Array.isArray(e.message?.content) ? e.message.content : [])].reverse()) {
        if (c.type !== 'tool_use') continue;
        const i = c.input || {};
        const what = i.command || i.file_path || i.pattern || i.url || i.query || i.description || '';
        out.push(`${TOOL_LABELS[c.name] || c.name}${what ? ': ' + String(what).split('\n')[0].slice(0, 110) : ''}`);
        if (out.length >= n) return out.reverse();
      }
    }
    return out.reverse();
  } catch { return []; }
}

function findRollout(p) {
  const claimed = new Set([...people.values()].filter((x) => x !== p).map((x) => x.rollout).filter(Boolean));
  const since = (p.procStart || p.createdAt) - 120_000;
  let best = null;
  for (let back = 0; back < 10; back++) {
    const d = new Date(Date.now() - back * 86_400_000);
    const dir = path.join(HOME, '.codex', 'sessions', String(d.getFullYear()), String(d.getMonth() + 1).padStart(2, '0'), String(d.getDate()).padStart(2, '0'));
    let files = [];
    try { files = fs.readdirSync(dir).filter((f) => f.endsWith('.jsonl')).map((f) => path.join(dir, f)); } catch { continue; }
    for (const f of files) {
      if (claimed.has(f)) continue;
      let st; try { st = fs.statSync(f); } catch { continue; }
      if (st.birthtimeMs < since) continue;
      try {
        const fd = fs.openSync(f, 'r'); const buf = Buffer.alloc(8192); fs.readSync(fd, buf, 0, 8192, 0); fs.closeSync(fd);
        const m = buf.toString('utf8').match(/"cwd":"((?:[^"\\]|\\.)*)"/);
        if (!m || JSON.parse(`"${m[1]}"`) !== p.cwd) continue;
      } catch { continue; }
      // The session file born closest to when this codex started is this person's
      // (newest-modified picked up other codex runs in the same folder).
      const gap = Math.abs(st.birthtimeMs - (p.procStart || p.createdAt));
      if (!best || gap < best.gap) best = { f, gap };
    }
  }
  return best?.f || null;
}

function codexTail(file) {
  try {
    const size = fs.statSync(file).size;
    const len = Math.min(size, 256_000);
    const fd = fs.openSync(file, 'r'); const buf = Buffer.alloc(len); fs.readSync(fd, buf, 0, len, size - len); fs.closeSync(fd);
    const lines = buf.toString('utf8').split('\n').reverse();
    for (const line of lines) {
      if (!line.includes('task_')) continue;
      let e; try { e = JSON.parse(line); } catch { continue; }
      const t = e?.payload?.type;
      if (t === 'task_complete') return { phase: 'done', summary: e.payload.last_agent_message || '' };
      if (t === 'task_started') return { phase: 'working' };
    }
  } catch {}
  return { phase: 'none' };
}

// ---------- moving people to the room that fits what they're doing ----------

const ROOM_WORDS = {
  coding: 'code coding bug bugs fix fixing deploy build commit push repo api script function error errors test tests app extension swift typescript javascript database migration endpoint server refactor feature compile install crash vercel supabase git npm',
  design: 'design ui ux art sprite sprites color colors colour font fonts layout logo icon icons css style styling look looks pretty cute animation pixel mockup figma image images visual visuals lighting theme sound sounds',
  research: 'research find search lookup look check compare summarize summary read investigate figure kpi kpis report how what who why which when weather price prices',
  social: 'post posts instagram facebook tiktok linkedin tweet twitter social caption captions reel reels story stories youtube followers',
};
function roomWords(r) {
  const base = ROOM_WORDS[r.id] || '';
  const own = `${r.name} ${r.prompt || ''}`.toLowerCase().match(/[a-z]{4,}/g) || [];
  const kw = String(r.keywords || '').toLowerCase().match(/[a-z0-9]+/g) || [];
  return new Set([...base.split(' ').filter(Boolean), ...String(r.name).toLowerCase().split(/\W+/).filter((w) => w.length > 2), ...(ROOM_WORDS[r.id] ? [] : own), ...kw]);
}
function pickRoom(text, roomList = rooms) {
  const words = String(text || '').toLowerCase().match(/[a-z]+/g) || [];
  if (!words.length) return null;
  let best = null, bestScore = 0, tie = false;
  for (const r of roomList) {
    const set = roomWords(r);
    const score = words.reduce((n, w) => n + (set.has(w) ? 1 : 0), 0);
    if (score > bestScore) { best = r; bestScore = score; tie = false; } else if (score && score === bestScore) tie = true;
  }
  return bestScore && !tie ? best : null;
}
const isPrompt = (t) => t && !/^\s*</.test(t) && !/^\[Request interrupted/.test(t);
function lastClaudePrompt(file) {
  try {
    const lines = fs.readFileSync(file, 'utf8').slice(-600_000).trim().split('\n').reverse();
    for (const line of lines) {
      let e; try { e = JSON.parse(line); } catch { continue; }
      if (e.type !== 'user' || e.isMeta || e.isSidechain) continue;
      const c = e.message?.content;
      const t = typeof c === 'string' ? c : (Array.isArray(c) ? c.filter((x) => x.type === 'text').map((x) => x.text).join('\n') : '');
      if (isPrompt(t)) return t.trim();
    }
  } catch {}
  return '';
}
function lastCodexPrompt(file) {
  try {
    const size = fs.statSync(file).size, len = Math.min(size, 600_000);
    const fd = fs.openSync(file, 'r'); const buf = Buffer.alloc(len); fs.readSync(fd, buf, 0, len, size - len); fs.closeSync(fd);
    for (const line of buf.toString('utf8').split('\n').reverse()) {
      if (!line.includes('"role":"user"')) continue;
      let e; try { e = JSON.parse(line); } catch { continue; }
      const t = (e.payload?.content || []).filter((x) => x.type === 'input_text').map((x) => x.text).join('\n');
      if (isPrompt(t)) return t.trim();
    }
  } catch {}
  return '';
}
// While someone is working, walk them to the room that matches their latest ask.
// A manual drag pins them (rememberRoom), and hired people stay where they were hired.
function followWork(p) {
  if (!p.adopted || p.status !== 'working') return;
  const prompt = p.brain === 'claude' ? lastClaudePrompt(p.transcript) : p.brain === 'codex' && p.rollout ? lastCodexPrompt(p.rollout) : '';
  const basis = `${prompt} ${prompt} ${cleanTitle(p.terminal?.name)}`;
  if (basis === p.roomBasis) return;
  p.roomBasis = basis;
  const patch = {};
  // Office first ("text my wife" walks them to Personal Life), then the room inside it.
  if (!officeFor(p.key)) {
    const o = pickOffice(basis);
    if (o && o.id !== p.officeId) { patch.officeId = o.id; patch.roomId = o.rooms[0]?.id; say(p.name, 'walks over to', o.name); }
  }
  if (!roomFor(p.key)) {
    const r = pickRoom(basis, officeById(patch.officeId || p.officeId).rooms);
    if (r && r.id !== (patch.roomId || p.roomId)) patch.roomId = r.id;
  }
  if (Object.keys(patch).length) update(p.id, patch);
}

// ---------- the boss's team: sub-agents a Claude session spawns ----------
// Claude Code writes each sub-agent to <session>/subagents/agent-<id>.jsonl with a
// .meta.json (description, type, finished). Running = not finished and still
// writing; finished = it reports back to the boss, then heads out.
const REPORT_MS = 45_000, STALE_MS = 5 * 60_000;
const actCache = new Map(); // jsonl path -> { m, text }
function subActivity(file) {
  const m = mtime(file);
  const hit = actCache.get(file);
  if (hit && hit.m === m) return hit.text;
  let text = 'Getting started…';
  try {
    const size = fs.statSync(file).size, len = Math.min(size, 96_000);
    const fd = fs.openSync(file, 'r'); const buf = Buffer.alloc(len); fs.readSync(fd, buf, 0, len, size - len); fs.closeSync(fd);
    for (const line of buf.toString('utf8').split('\n').reverse()) {
      if (!line.includes('"assistant"')) continue;
      let e; try { e = JSON.parse(line); } catch { continue; }
      if (e.type !== 'assistant') continue;
      const parts = e.message?.content || [];
      const tool = [...parts].reverse().find((c) => c.type === 'tool_use');
      if (tool) {
        const name = String(tool.name || '');
        const label = name.startsWith('mcp__') ? `Using ${name.split('__')[1]}` : TOOL_LABELS[name] || `Using ${name}`;
        const ti = tool.input || {};
        const detail = ti.description || ti.file_path || ti.command || ti.query || ti.url || ti.pattern || '';
        text = detail ? `${label}: ${String(detail).replace(/\s+/g, ' ').slice(0, 90)}` : label;
        break;
      }
      const t = parts.filter((c) => c.type === 'text').map((c) => c.text).join(' ').trim();
      if (t) { text = `Thinking: ${t.replace(/\s+/g, ' ').slice(0, 90)}`; break; }
    }
  } catch {}
  actCache.set(file, { m, text });
  return text;
}
function readTeam(p) {
  if (p.brain !== 'claude' || !p.transcript) return [];
  const dir = path.join(p.transcript.replace(/\.jsonl$/, ''), 'subagents');
  let files;
  try { files = fs.readdirSync(dir).filter((f) => f.endsWith('.meta.json')); } catch { return []; }
  const now = Date.now(), out = [];
  for (const f of files) {
    const jl = path.join(dir, f.replace(/\.meta\.json$/, '.jsonl'));
    const mt = Math.max(mtime(jl), mtime(path.join(dir, f)));
    if (now - mt > STALE_MS + REPORT_MS) continue;
    const meta = readJson(path.join(dir, f)) || {};
    const finished = !!meta.finished || now - mt > STALE_MS;
    if (finished && now - mt > REPORT_MS) continue;
    let born = mt; try { born = fs.statSync(jl).birthtimeMs || mt; } catch {}
    out.push({
      id: f.replace(/^agent-/, '').replace(/\.meta\.json$/, ''),
      desc: String(meta.description || meta.agentType || 'Helper').slice(0, 120),
      type: String(meta.agentType || ''),
      status: finished ? 'reporting' : 'working',
      activity: finished ? 'Reporting back to the boss' : subActivity(jl),
      born,
    });
  }
  return out.sort((a, b) => a.born - b.born).slice(0, 24);
}

async function refresh(p, first = false) {
  const now = Date.now();
  const title = cleanTitle(p.terminal?.name);
  if (p.adopted && title && title !== p.task) update(p.id, { task: title }, true);
  if (p.brain === 'none') return;
  if (p.brain === 'claude') {
    if (!p.pid && p.terminal) p.pid = await p.terminal.processId; // hired: the terminal IS claude
    const s = p.pid ? readJson(path.join(HOME, '.claude', 'sessions', `${p.pid}.json`)) : null;
    if (!s) {
      if (p.status === 'working' && !p.adopted && now - p.createdAt > STARTUP_QUIET_MS) update(p.id, { status: 'needs', needText: 'Waiting on something before starting. Check the terminal.' }, first);
      return;
    }
    if (s.sessionId) p.transcript = path.join(HOME, '.claude', 'projects', slug(s.cwd || p.cwd), `${s.sessionId}.jsonl`);
    const team = readTeam(p), sig = JSON.stringify(team.map((w) => [w.id, w.status, w.activity]));
    if (sig !== p.teamSig) { p.teamSig = sig; update(p.id, { team }, true); }
    const st = String(s.status || '').toLowerCase();
    if (st === 'busy' || st === 'running') {
      p.sticky = false;
      // New turn: drop last turn's reply so the next one is read fresh.
      if (p.status !== 'working') update(p.id, { status: 'working', activity: p.activity || 'Working…', needText: '', summary: '' }, first);
    } else if (st === 'waiting' || st === 'blocked') {
      const why = s.waitingFor ? String(s.waitingFor) : 'Waiting on you';
      const ask = pendingAsk(p), askSig = JSON.stringify(ask);
      if (p.status !== 'needs' || p.needText !== why.charAt(0).toUpperCase() + why.slice(1) || askSig !== p.askSig) {
        p.askSig = askSig;
        update(p.id, { status: 'needs', needText: why.charAt(0).toUpperCase() + why.slice(1), ask }, first);
      }
    } else if (st === 'idle' || st === 'shell') {
      if (p.sticky) return;
      if (p.status !== 'done' && p.status !== 'idle') {
        // Terminals we adopted get no Stop hook, so the transcript is the truth for this turn's reply.
        const summary = (p.adopted ? lastClaudeText(p.transcript) : '') || p.summary || lastClaudeText(p.transcript);
        update(p.id, { status: summary ? 'done' : 'idle', activity: '', summary, needText: '' }, first);
      } else if (first) {
        const summary = lastClaudeText(p.transcript);
        if (summary) update(p.id, { status: 'done', summary }, true);
      }
    }
    const watch = watchOf(p), wsig = JSON.stringify(watch && [watch.what, watch.count]);
    if (wsig !== p.watchSig) { p.watchSig = wsig; update(p.id, { watch }, true); }
    return;
  }

  // Gemini / Grok report their own status through the hook (see selfReportBrief).
  if (BRAINS[p.brain]?.selfReport) return;

  // ChatGPT (Codex)
  if (!p.rollout || (p.status !== 'working' && now - mtime(p.rollout) > 5_000 && Math.random() < 0.1)) p.rollout = findRollout(p) || p.rollout;
  if (!p.rollout) {
    if (p.status === 'working' && now - p.createdAt > STARTUP_QUIET_MS) update(p.id, { status: 'needs', needText: 'Waiting on something before starting. Check the terminal.' }, first);
    return;
  }
  const tail = codexTail(p.rollout);
  const quiet = now - mtime(p.rollout);
  if (tail.phase === 'done') {
    if (p.sticky) return;
    if (p.status !== 'done') update(p.id, { status: 'done', activity: '', needText: '', summary: tail.summary || p.summary }, first);
  } else if (tail.phase === 'working') {
    p.sticky = false;
    if (quiet > CODEX_QUIET_MS) {
      if (p.status !== 'needs') update(p.id, { status: 'needs', needText: 'Gone quiet mid-task. Probably needs you, check the terminal.' }, first);
    } else if (p.status !== 'working') update(p.id, { status: 'working', activity: 'Working…', needText: '' }, first);
  }
}

let detecting = false;
async function pollAll() {
  for (const p of people.values()) refresh(p).then(() => followWork(p)).catch(() => {});
  if (detecting) return;
  detecting = true;
  try {
    const table = await processTable();
    for (const p of people.values()) if (p.adopted) await detectAgent(p, table).catch(() => {});
  } finally { detecting = false; }
}

// ---------- hiring ----------

function hire({ officeId, roomId, task, name, brain, images }) {
  brain = BRAINS[brain] ? brain : 'claude';
  const office = officeById(officeId);
  const room = office.rooms.find((r) => r.id === roomId) || office.rooms[0];
  const id = crypto.randomUUID().slice(0, 8);
  const taken = new Set([...people.values()].map((p) => p.name));
  const pick = (name || '').trim().slice(0, 16) || NAMES.find((n) => !taken.has(n)) || `Agent ${people.size + 1}`;
  const cwd = roomCwd(room, office);
  task = attachShots((task || '').trim(), images);
  const brief = [officeBrief(office), room.prompt].filter(Boolean).join('\n\n');

  let args;
  if (brain === 'claude') {
    args = ['--settings', claudeSettings(), '--append-system-prompt', brief, '-n', `${pick} (${office.name} · ${room.name})`];
    if (task) args.push(task);
  } else if (BRAINS[brain].selfReport) {
    const first = [brief, selfReportBrief(id), task || 'Read your office context and tell me you are ready.'].join('\n\n');
    args = brain === 'gemini' ? ['-i', first] : [];
    if (brain !== 'gemini') setTimeout(() => people.get(id)?.terminal?.sendText(first.replace(/\n+/g, ' '), true), 4000);
  } else {
    const notify = ['sh', '-c', `curl -s -m 2 -X POST --data-binary "$1" "http://127.0.0.1:${port}/hook?event=codex-done&id=$AO_PERSON_ID" >/dev/null 2>&1 || true`, 'sh'];
    args = ['-c', `notify=${JSON.stringify(notify)}`];
    args.push([brief, task || 'Read your office context and tell me you are ready.'].join('\n\n'));
  }
  // Start fresh: drop markers from any Claude session that launched VS Code.
  const env = { AO_PERSON_ID: id, AO_PERSON_NAME: pick, AO_OFFICE: office.id };
  for (const k of Object.keys(process.env)) if (k === 'CLAUDECODE' || k.startsWith('CLAUDE_CODE_')) env[k] = null;

  const terminal = vscode.window.createTerminal({
    name: `${pick} · ${office.name}`, shellPath: BRAINS[brain].bin(), shellArgs: args, cwd, env,
    iconPath: new vscode.ThemeIcon(brain === 'claude' ? 'sparkle' : 'hubot'),
    color: new vscode.ThemeColor({ claude: 'terminal.ansiYellow', codex: 'terminal.ansiGreen', gemini: 'terminal.ansiBlue', grok: 'terminal.ansiWhite' }[brain]),
    isTransient: true,
  });
  const now = Date.now();
  const person = {
    id, name: pick, officeId: office.id, roomId: room.id, brain, brainLabel: BRAINS[brain].label, cwd, key: `hired:${id}`,
    hair: HAIR[Math.floor(Math.random() * HAIR.length)], task,
    status: task ? 'working' : 'idle', statusAt: now, activity: task ? 'Getting settled…' : '', needText: '',
    summary: '', createdAt: now, procStart: now, terminal, transcript: null, rollout: null,
  };
  people.set(id, person);
  rememberOffice(person.key, office.id); // hired people stay in the office they were hired into
  terminal.processId.then((pid) => { person.pid = pid; });
  terminal.show(true);
  post({ t: 'person', person: publicPerson(person), justHired: true });
  updateStatusBar();
}

// ---------- the Library: every .md file, plus the Secret Library of .env files ----------

const SKIP_DIRS = new Set(['node_modules', '.git', 'dist', 'build', 'out', '.next', '.nuxt', 'vendor', 'venv', '.venv', 'env', '__pycache__', 'coverage', '.cache', 'target', 'Pods', 'DerivedData', 'Library', '.Trash', 'bower_components', '.turbo', '.vercel']);
const SHOW_DOT_DIRS = new Set(['.claude', '.github', '.cursor', '.codex']);
const MAX_BOOKS = 1500, MAX_SECRETS = 150, MAX_DEPTH = 6;
const KIND_ORDER = ['OFFICE', 'AGENT RULES', 'README', 'MEMORY', 'SKILL', 'PLAN', 'DOCS', 'NOTES', 'CHANGELOG', 'LICENSE'];
let libTimer = null;

const isMd = (n) => /\.(md|mdx|markdown)$/i.test(n);
const isEnv = (n) => /^\.env(\..+)?$/i.test(n) || /\.env$/i.test(n);

function libraryRoots() {
  const roots = new Set((vscode.workspace.workspaceFolders || []).map((f) => f.uri.fsPath));
  if (fs.existsSync(path.join(HOME, 'dev'))) roots.add(path.join(HOME, 'dev'));
  for (const o of offices) for (const f of o.folders || []) if (fs.existsSync(f)) roots.add(f);
  roots.add(OFFICE_HOME);
  if (!roots.size) roots.add(workspaceDir());
  const list = [...roots].sort((a, b) => a.length - b.length);
  // Skip folders already covered by a parent folder.
  return list.filter((r, i) => !list.slice(0, i).some((o) => r.startsWith(o + path.sep)));
}

async function walk(dir, depth, out) {
  let ents;
  try { ents = await fsp.readdir(dir, { withFileTypes: true }); } catch { return; }
  for (const e of ents) {
    if (out.md.length >= MAX_BOOKS && out.env.length >= MAX_SECRETS) return;
    const full = path.join(dir, e.name);
    if (e.isDirectory()) {
      if (depth >= MAX_DEPTH || SKIP_DIRS.has(e.name)) continue;
      if (e.name.startsWith('.') && !SHOW_DOT_DIRS.has(e.name)) continue;
      await walk(full, depth + 1, out);
    } else if (e.isFile()) {
      if (isMd(e.name)) { if (out.md.length < MAX_BOOKS) out.md.push(full); }
      else if (isEnv(e.name)) { if (out.env.length < MAX_SECRETS) out.env.push(full); }
    }
  }
}

async function readHead(file, bytes) {
  let fh;
  try {
    fh = await fsp.open(file, 'r');
    const buf = Buffer.alloc(bytes);
    const { bytesRead } = await fh.read(buf, 0, bytes, 0);
    return buf.toString('utf8', 0, bytesRead);
  } catch { return ''; } finally { await fh?.close().catch(() => {}); }
}

function prettyPath(file, roots) {
  const root = roots.find((r) => file.startsWith(r + path.sep));
  if (root) return path.join(path.basename(root), path.relative(root, file));
  if (file.startsWith(HOME + path.sep)) return '~/' + path.relative(HOME, file);
  return file;
}

const cleanMd = (s) => String(s || '')
  .replace(/<!--[\s\S]*?-->/g, '').replace(/<[^>]+>/g, '')
  .replace(/!\[[^\]]*\]\([^)]*\)/g, '').replace(/\[([^\]]*)\]\([^)]*\)/g, '$1')
  .replace(/[*_`~]+/g, '').replace(/^\s*[-+>]\s+/, '').replace(/\s+/g, ' ').trim();

function mdKind(file) {
  const n = path.basename(file).toUpperCase();
  const dir = file.toLowerCase();
  if (file.startsWith(OFFICE_HOME + path.sep) && dir.includes('/journal/')) return 'JOURNAL';
  if (file.startsWith(OFFICE_HOME + path.sep) && n === 'OFFICE.MD') return 'OFFICE';
  if (/^(CLAUDE|AGENTS|GEMINI|COPILOT-INSTRUCTIONS)\.MD$/.test(n) || dir.includes('/.cursor/rules')) return 'AGENT RULES';
  if (n.startsWith('README')) return 'README';
  if (dir.includes('/memory/')) return 'MEMORY';
  if (n === 'SKILL.MD' || dir.includes('/skills/') || dir.includes('/agents/') || dir.includes('/commands/')) return 'SKILL';
  if (n.startsWith('CHANGELOG') || n.startsWith('HISTORY')) return 'CHANGELOG';
  if (n.startsWith('LICENSE') || n.startsWith('LICENCE')) return 'LICENSE';
  if (/PLAN|TODO|ROADMAP|SPEC|PRD/.test(n)) return 'PLAN';
  if (dir.includes('/docs/') || dir.includes('/doc/')) return 'DOCS';
  return 'NOTES';
}

async function describeMd(file, roots) {
  const txt = await readHead(file, 8000);
  let stat = null;
  try { stat = await fsp.stat(file); } catch {}
  let title = '', desc = '', body = txt;
  const fm = txt.match(/^---\r?\n([\s\S]*?)\r?\n---/);
  if (fm) {
    body = txt.slice(fm[0].length);
    const field = (k) => (fm[1].match(new RegExp(`^${k}:\\s*(.+)$`, 'mi'))?.[1] || '').trim().replace(/^["']|["']$/g, '');
    title = field('title') || field('name');
    desc = field('description') || field('summary');
  }
  const lines = body.split(/\r?\n/);
  if (!title) title = lines.find((l) => /^#{1,3}\s+\S/.test(l))?.replace(/^#+\s+/, '') || '';
  if (!desc) {
    const para = [];
    let fence = false;
    for (const raw of lines) {
      const l = raw.trim();
      if (/^(```|~~~)/.test(l)) { fence = !fence; continue; }
      if (fence) continue;
      if (!l) { if (para.length) break; continue; }
      if (/^#/.test(l) || /^(\||---|===|\[!\[|!\[|<)/.test(l)) { if (para.length) break; continue; }
      para.push(l);
      if (para.join(' ').length > 220) break;
    }
    desc = para.join(' ');
    if (/^@\S+$/.test(desc)) desc = `Points to ${desc.slice(1)} for its instructions.`;
  }
  const words = (txt.match(/\S+/g) || []).length;
  if (mdKind(file) === 'JOURNAL') {
    const heads = [...txt.matchAll(/^## (.+)$/gm)].map((m) => m[1]);
    desc = heads.length ? `${heads.length}+ entr${heads.length === 1 ? 'y' : 'ies'} · latest: ${heads[heads.length - 1]}` : 'Nothing yet today.';
  }
  return {
    id: crypto.createHash('sha1').update(file).digest('hex').slice(0, 12),
    path: file,
    name: path.basename(file),
    rel: prettyPath(file, roots),
    folder: path.basename(path.dirname(file)),
    kind: mdKind(file),
    title: cleanMd(title).slice(0, 80) || path.basename(file).replace(/\.\w+$/, ''),
    desc: cleanMd(desc).slice(0, 200) || 'No summary yet. Open it to read.',
    size: stat?.size || 0,
    mtime: stat?.mtimeMs || 0,
    words: stat && stat.size > 8000 ? Math.round((words * stat.size) / 8000) : words,
  };
}

function parseEnv(txt) {
  const out = [];
  for (const raw of txt.split(/\r?\n/)) {
    const m = raw.match(/^\s*(?:export\s+)?([A-Za-z_][A-Za-z0-9_.-]*)\s*=\s*(.*)$/);
    if (!m) continue;
    let v = m[2].trim();
    if (/^(['"]).*\1$/.test(v)) v = v.slice(1, -1);
    else v = v.replace(/\s+#.*$/, '');
    out.push({ k: m[1], v });
  }
  return out;
}

async function describeEnv(file, roots) {
  const txt = await readHead(file, 64_000);
  const entries = parseEnv(txt);
  const n = path.basename(file);
  return {
    id: crypto.createHash('sha1').update(file).digest('hex').slice(0, 12),
    path: file, name: n, rel: prettyPath(file, roots), folder: path.basename(path.dirname(file)),
    template: /example|sample|template|dist/i.test(n),
    keys: entries.map((e) => e.k),
    empty: entries.filter((e) => !e.v).map((e) => e.k),
  };
}
function publicSecret(s) { return s; } // never includes values; those are sent only on REVEAL

async function loadLibrary() {
  libStatus = 'loading';
  pushState();
  const roots = libraryRoots();
  const out = { md: [], env: [] };
  for (const r of roots) await walk(r, 0, out);
  // Your global agent rules and each folder's Claude memory are books too.
  const extra = [path.join(HOME, 'CLAUDE.md'), path.join(HOME, '.claude', 'CLAUDE.md')];
  for (const r of [...roots, HOME]) {
    const mem = path.join(HOME, '.claude', 'projects', r.replace(/[^A-Za-z0-9]/g, '-'), 'memory');
    try { for (const f of await fsp.readdir(mem)) if (isMd(f)) extra.push(path.join(mem, f)); } catch {}
  }
  for (const f of extra) if (fs.existsSync(f) && !out.md.includes(f)) out.md.push(f);

  books = dedupeBooks(await Promise.all(out.md.map((f) => describeMd(f, roots))), roots);
  secrets = await Promise.all(out.env.map((f) => describeEnv(f, roots)));
  for (const sc of secrets) sc.officeId = officeForPath(sc.path)?.id || 'hq';
  secrets.sort((a, b) => a.template - b.template || a.rel.localeCompare(b.rel));
  libStatus = 'ready';
  pushState();
}
// Same file content in several places (skill packs copied into each project,
// worktrees, Next.js boilerplate) = ONE book with "N copies". Nothing on disk is
// touched; each copy stays where its project expects it.
const isWorktree = (f) => {
  for (let d = path.dirname(f); d !== path.dirname(d); d = path.dirname(d)) {
    try { const st = fs.statSync(path.join(d, '.git')); return st.isFile(); } catch {}
  }
  return false;
};
function projectOf(file, roots) {
  const memDir = path.join(HOME, '.claude', 'projects');
  if (file.startsWith(memDir) || file === path.join(HOME, 'CLAUDE.md') || file === path.join(HOME, '.claude', 'CLAUDE.md')) return 'Claude setup + memory';
  if (file.startsWith(OFFICE_HOME + path.sep)) return 'Office context';
  const root = roots.filter((r) => file.startsWith(r + path.sep)).sort((a, b) => b.length - a.length)[0];
  if (!root) return 'Other';
  const rest = file.slice(root.length + 1).split(path.sep);
  return rest.length > 1 ? rest[0] : path.basename(root);
}
function dedupeBooks(list, roots) {
  const groups = new Map();
  for (const b of list) {
    let key = b.path;
    try { key = crypto.createHash('sha1').update(fs.readFileSync(b.path)).digest('hex'); } catch {}
    b.project = projectOf(b.path, roots);
    b.officeId = officeForPath(b.path)?.id || 'hq';
    b.worktree = isWorktree(b.path);
    if (!groups.has(key)) groups.set(key, []);
    groups.get(key).push(b);
  }
  const out = [];
  for (const g of groups.values()) {
    // Keep the copy in a real checkout (not a worktree) with the shortest path.
    // Live Claude memory/setup wins over backup copies (e.g. a context snapshot repo).
    const live = (x) => (x.project === 'Claude setup + memory' ? 0 : 1);
    g.sort((a, b) => live(a) - live(b) || a.worktree - b.worktree || a.path.length - b.path.length);
    const keep = g[0];
    keep.copies = g.length;
    keep.copyPaths = g.map((x) => x.rel);
    keep.projects = [...new Set(g.map((x) => x.project))];
    keep.offices = [...new Set(g.map((x) => x.officeId))];
    out.push(keep);
  }
  const size = new Map();
  for (const b of out) size.set(b.project, (size.get(b.project) || 0) + 1);
  const rank = (p) => (p === 'Office context' ? -2 : p === 'Claude setup + memory' ? -1 : 0);
  out.sort((a, b) => rank(a.project) - rank(b.project) || size.get(b.project) - size.get(a.project) || a.project.localeCompare(b.project)
    || KIND_ORDER.indexOf(a.kind) - KIND_ORDER.indexOf(b.kind) || a.rel.localeCompare(b.rel));
  say('library:', list.length, 'md files ->', out.length, 'books after merging identical copies');
  return out;
}
function reloadLibrarySoon() {
  clearTimeout(libTimer);
  libTimer = setTimeout(loadLibrary, 1500);
}

async function readBook(id) {
  const b = books.find((x) => x.id === id);
  if (!b) return;
  const txt = await readHead(b.path, 24_000);
  post({ t: 'bookText', id, text: txt, truncated: b.size > 24_000 });
}
async function revealSecret(id) {
  const s = secrets.find((x) => x.id === id);
  if (!s) return;
  post({ t: 'secretValues', id, entries: parseEnv(await readHead(s.path, 64_000)) });
}
function openLibraryFile(id) {
  const f = books.find((x) => x.id === id) || secrets.find((x) => x.id === id);
  if (f) vscode.window.showTextDocument(vscode.Uri.file(f.path), { preview: false });
}

// ---------- MCP library ----------

function loadMcps() {
  mcpStatus = 'loading';
  pushState();
  Promise.all([
    run(BRAINS.claude.bin(), ['mcp', 'list'], { cwd: HOME, timeout: 120_000 }),
    run(BRAINS.codex.bin(), ['mcp', 'list'], { cwd: HOME, timeout: 60_000 }),
  ]).then(([c, x]) => {
    const claude = c.split('\n').map(parseClaudeMcp).filter(Boolean);
    const codex = x.split('\n').slice(1).map((l) => l.trim()).filter(Boolean).map((l) => {
      const cols = l.split(/\s{2,}/);
      return { name: cols[0], source: 'codex', target: cols[1] || '', state: /enabled/i.test(l) ? 'connected' : 'off', label: cols[5] || '', brain: 'codex' };
    }).filter((m) => m.name);
    mcps = [...claude, ...codex];
    mcpStatus = 'ready';
    pushState();
  });
}
function parseClaudeMcp(line) {
  const m = line.match(/^(.+?):\s(.*)\s-\s(✔|✓|✗|!|-)\s(.+)$/);
  if (!m || /not configured/i.test(m[4])) return null;
  let name = m[1].trim();
  let source = 'local';
  if (name.startsWith('claude.ai ')) { source = 'claude.ai'; name = name.slice(10); }
  else if (name.startsWith('plugin:')) { const parts = name.split(':'); source = `plugin ${parts[1]}`; name = parts.slice(2).join(':'); }
  const state = m[3] === '✔' || m[3] === '✓' ? 'connected' : m[3] === '!' ? 'needs-auth' : 'off';
  return { name, source, target: m[2].replace(/\s*\((HTTP|SSE|stdio)\)\s*$/i, '').trim(), state, label: m[4].trim(), brain: 'claude' };
}

// ---------- webview ----------

function openOffice() {
  if (panel) { panel.reveal(); return; }
  panel = vscode.window.createWebviewPanel('agentOffice', 'Agent Office', vscode.ViewColumn.Active, {
    enableScripts: true, retainContextWhenHidden: true,
    localResourceRoots: [vscode.Uri.joinPath(ctx.extensionUri, 'media')],
  });
  panel.iconPath = vscode.Uri.joinPath(ctx.extensionUri, 'media', 'icon.png');
  panel.webview.html = officeHtml(panel.webview);
  panel.onDidDispose(() => { panel = null; });
  panel.webview.onDidReceiveMessage(onWebviewMessage);
  scanTerminals();
}
function officeHtml(webview) {
  const nonce = crypto.randomBytes(16).toString('base64');
  const media = (f) => webview.asWebviewUri(vscode.Uri.joinPath(ctx.extensionUri, 'media', f));
  const csp = [
    "default-src 'none'", `img-src ${webview.cspSource} data:`,
    `style-src ${webview.cspSource} 'unsafe-inline' https://fonts.googleapis.com`,
    'font-src https://fonts.gstatic.com', `script-src 'nonce-${nonce}'`,
  ].join('; ');
  return fs.readFileSync(path.join(ctx.extensionPath, 'media', 'office.html'), 'utf8')
    .replace(/{{csp}}/g, csp).replace(/{{nonce}}/g, nonce)
    .replace(/{{css}}/g, String(media('office.css'))).replace(/{{js}}/g, String(media('office.js')));
}

// ---------- to-do lists (one per office) ----------
// ~/agent-offices/<office>/todo.json is the truth. you edit it from the TO-DO panel, the bots
// through ~/agent-offices/bin/todo (todo-cli.js). A readable TODO.md mirror is kept next to it.
const todoFile = (o) => path.join(contextDir(o), 'todo.json');
const todoMtimes = new Map();
function loadTodo(o) {
  const d = readJson(todoFile(o)) || {};
  return { items: Array.isArray(d.items) ? d.items : [], nextId: d.nextId || 1 };
}
function todoMd(o, d) {
  const fmt = (t) => new Date(t).toLocaleString('en-US', { month: 'short', day: 'numeric', hour: 'numeric', minute: '2-digit' });
  const block = (it) => [`- [${it.done ? 'x' : ' '}] **#${it.id}** ${it.text}${it.assignees?.length ? ` _(→ ${it.assignees.join(', ')})_` : ''}`,
    ...(it.notes || []).map((n) => `  - ${n.by}, ${fmt(n.at)}: ${n.text}`)].join('\n');
  const open = d.items.filter((x) => !x.done), done = d.items.filter((x) => x.done);
  return [`# ${o.name} to-do`, '', `${OWNER}'s list for this office. Edited in Agent Office's TO-DO panel; bots use \`~/agent-offices/bin/todo\` (don't edit this file, it's regenerated).`, '',
    '## Open', open.length ? open.map(block).join('\n') : '- (nothing)', '', '## Done', done.length ? done.map(block).join('\n') : '- (nothing)', ''].join('\n');
}
function saveTodo(o, d) {
  const f = todoFile(o);
  try {
    fs.mkdirSync(path.dirname(f), { recursive: true });
    const tmp = `${f}.${process.pid}.tmp`;
    fs.writeFileSync(tmp, JSON.stringify(d, null, 2)); fs.renameSync(tmp, f);
    fs.writeFileSync(path.join(contextDir(o), 'TODO.md'), todoMd(o, d));
    todoMtimes.set(o.id, mtime(f));
  } catch (e) { say('todo save failed', o.id, e?.message || e); }
  pushTodos();
}
function pushTodos() {
  const all = {};
  for (const o of offices) all[o.id] = loadTodo(o).items;
  post({ t: 'todos', all });
}
// The bots' CLI writes todo.json directly: notice and refresh (and rewrite TODO.md).
function checkTodos() {
  let changed = false;
  for (const o of offices) {
    const m = mtime(todoFile(o));
    if (m && m !== todoMtimes.get(o.id)) {
      const first = !todoMtimes.has(o.id);
      todoMtimes.set(o.id, m);
      if (!first) { changed = true; try { fs.writeFileSync(path.join(contextDir(o), 'TODO.md'), todoMd(o, loadTodo(o))); } catch {} }
    }
  }
  if (changed) pushTodos();
}
// Install the bots' `todo` command and the office map it uses to tell which office it's in.
function installTodoCli() {
  try {
    const bin = path.join(HOME, 'agent-offices', 'bin');
    fs.mkdirSync(bin, { recursive: true });
    const dst = path.join(bin, 'todo');
    fs.copyFileSync(path.join(__dirname, 'todo-cli.js'), dst); fs.chmodSync(dst, 0o755);
    fs.writeFileSync(path.join(HOME, 'agent-offices', 'offices.json'), JSON.stringify(offices.map((o) => ({ id: o.id, name: o.name, folders: (o.folders || []).filter((f) => fs.existsSync(f)) })), null, 2));
  } catch (e) { say('todo cli install failed', e?.message || e); }
}
const TODO_CMD = '~/agent-offices/bin/todo';
// Paste text into someone's terminal as one message, then Enter.
function pasteTo(p, text) {
  if (!p?.terminal) return;
  p.terminal.sendText(`\x1b[200~${text}\x1b[201~`, false);
  setTimeout(() => p.terminal.sendText('\r', false), 150);
}
// ---------- ANNOUNCE: one prompt to everyone in a room, an office, or every office ----------
// Saved prompts live in ~/agent-offices/prompts.json ([{ name, text }]) so they can be edited by hand.
const PRESETS_FILE = path.join(OFFICE_HOME, 'prompts.json');
const DEFAULT_PRESETS = [
  { name: 'Save context to .md', text: "Save everything durable you've learned in this session (decisions, how-tos, gotchas, where things live, what's still open) into .md notes in {notes}. One topic per file, and update an existing note instead of making a near-duplicate. Keep the notes index in {officeMd} current. Then tell me which files you wrote or changed." },
  { name: 'Status check', text: 'Quick status check: in 2-3 lines, what are you working on, what is left, and do you need anything from me?' },
  { name: 'Wrap up', text: 'Wrap up: get to a safe stopping point, save anything durable to {notes}, and give me a short summary of what is done and what is left.' },
];
let presetCache = { m: -1, list: DEFAULT_PRESETS };
function loadPresets() {
  const m = mtime(PRESETS_FILE);
  if (m === presetCache.m) return presetCache.list;
  if (!m) { savePresets(DEFAULT_PRESETS); return DEFAULT_PRESETS; }
  const d = readJson(PRESETS_FILE);
  const list = Array.isArray(d) ? d.filter((x) => x && String(x.name || '').trim() && String(x.text || '').trim()).map((x) => ({ name: String(x.name).trim(), text: String(x.text).trim() })) : presetCache.list;
  presetCache = { m, list };
  return list;
}
function savePresets(list) {
  try {
    fs.mkdirSync(OFFICE_HOME, { recursive: true });
    fs.writeFileSync(PRESETS_FILE, JSON.stringify(list, null, 2) + '\n');
    presetCache = { m: mtime(PRESETS_FILE), list };
  } catch (e) { say('prompts.json write failed', e?.message || e); }
}
// {name} {office} {room} {notes} {officeMd} {journal} {today} are filled in per person.
function fillPrompt(text, p) {
  const o = officeById(p.officeId);
  const dir = tilde(contextDir(o));
  const vars = { name: p.name, office: o.name, room: o.rooms.find((r) => r.id === p.roomId)?.name || '', notes: `${dir}/notes/`, officeMd: `${dir}/OFFICE.md`, journal: `${dir}/journal/${dayKey()}.md`, today: dayKey() };
  return String(text).replace(/\{(name|office|room|notes|officeMd|journal|today)\}/g, (_, k) => vars[k]);
}
function deliver(p, text) {
  if (!p?.terminal) return;
  pasteTo(p, text);
  p.sticky = true;
  update(p.id, { status: 'working', activity: 'Reading an announcement…', summary: '', needText: '' }, true);
}
function flushPending(p) {
  if (!people.has(p.id) || p.status === 'needs' || !p.pending?.length) return;
  const text = p.pending.join('\n\n');
  p.pending = [];
  say('announce (held)', p.name);
  deliver(p, text);
}
function announceTargets(scope, officeId, roomId) {
  return [...people.values()].filter((p) => p.brain !== 'none' && p.terminal &&
    (scope === 'all' || (p.officeId === officeId && (scope === 'office' || p.roomId === roomId))));
}
async function announce(m) {
  const raw = String(m.text || '').trim();
  if (!raw) return;
  const targets = announceTargets(m.scope, m.officeId, m.roomId);
  if (!targets.length) { vscode.window.showInformationMessage('Nobody there to announce to.'); return; }
  let now = 0, held = 0;
  for (const p of targets) {
    const text = fillPrompt(raw, p);
    if (p.status === 'needs') { (p.pending ||= []).push(text); held++; post({ t: 'person', person: publicPerson(p) }); continue; }
    deliver(p, text); now++;
    await new Promise((r) => setTimeout(r, 250));
  }
  say('announce', m.scope, `${now} now, ${held} held`);
  vscode.window.showInformationMessage(`📣 Sent to ${now} agent${now === 1 ? '' : 's'}${held ? `. ${held} waiting on you will get it after you answer them.` : '.'}`);
}

function onTodo(m) {
  const o = offices.find((x) => x.id === m.officeId);
  if (!o) return;
  const d = loadTodo(o);
  const it = d.items.find((x) => x.id === m.itemId);
  const now = Date.now();
  const withShots = (text, imgs) => [String(text || '').trim(), ...(imgs || []).map((f) => `[screenshot: ${tilde(f)}]`)].filter(Boolean).join(' ');
  switch (m.op) {
    case 'add': {
      const text = String(m.text || '').trim();
      if (!text && !(m.images || []).length) return;
      const item = { id: d.nextId++, text: text || 'Screenshot', done: false, createdAt: now, by: OWNER, assignees: [], notes: [] };
      if ((m.images || []).length) item.notes.push({ by: OWNER, at: now, text: withShots('', m.images) });
      d.items.push(item); break;
    }
    case 'toggle': if (!it) return; it.done = !it.done; it.doneAt = it.done ? now : null; break;
    case 'delete': d.items = d.items.filter((x) => x.id !== m.itemId); break;
    case 'edit': if (!it || !String(m.text || '').trim()) return; it.text = String(m.text).trim(); break;
    case 'note': {
      const text = withShots(m.text, m.images);
      if (!it || !text) return;
      (it.notes = it.notes || []).push({ by: OWNER, at: now, text });
      // Tell whoever's on it, so your comment reaches them.
      for (const n of it.assignees || []) {
        const p = [...people.values()].find((x) => x.name === n && x.brain !== 'none');
        if (p) pasteTo(p, `[${OWNER} commented on to-do #${it.id} "${it.text}" (${o.name} office)] ${text}`);
      }
      break;
    }
    case 'deleteNote': if (!it) return; it.notes = (it.notes || []).filter((_, i) => i !== m.index); break;
    case 'clearDone': d.items = d.items.filter((x) => !x.done); break;
    case 'assign': {
      const p = people.get(m.personId);
      if (!it || !p || (it.assignees || []).includes(p.name)) return;
      (it.assignees = it.assignees || []).push(p.name);
      if (p.brain !== 'none') {
        const notes = (it.notes || []).map((n) => `\n- ${n.by}: ${n.text}`).join('');
        pasteTo(p, [
          `[${OWNER} put you on to-do #${it.id} in the ${o.name} office. This is context for what he asks you next, not a new task: don't start on it until he asks.]`,
          `Item: ${it.text}${notes ? `\nNotes so far:${notes}` : ''}`,
          `Your name on the list is "${p.name}". Use \`${TODO_CMD} show ${it.id} --office ${o.id}\` to re-read it, \`${TODO_CMD} note ${it.id} "..." --office ${o.id} --as "${p.name}"\` to log progress or findings, and \`${TODO_CMD} done ${it.id} --office ${o.id} --as "${p.name}"\` when it's finished. Reply with one short line to acknowledge.`,
        ].join('\n'));
        p.sticky = true;
        update(p.id, { status: 'working', activity: `Reading to-do #${it.id}…`, summary: '' }, true);
      }
      break;
    }
    case 'unassign': if (!it) return; it.assignees = (it.assignees || []).filter((n) => n !== m.name); break;
    default: return;
  }
  saveTodo(o, d);
}
// Screenshots pasted into Agent Office are saved to the office's screenshots/ folder; the path goes in the message.
function saveImage(m) {
  const o = offices.find((x) => x.id === m.officeId) || offices[0];
  const match = String(m.data || '').match(/^data:image\/(png|jpe?g|gif|webp);base64,(.+)$/);
  if (!match) return post({ t: 'imageSaved', reqId: m.reqId, error: 'Not an image' });
  const d = new Date(), pad = (n) => String(n).padStart(2, '0');
  const name = `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}_${pad(d.getHours())}${pad(d.getMinutes())}${pad(d.getSeconds())}_${crypto.randomUUID().slice(0, 4)}.${match[1] === 'jpeg' ? 'jpg' : match[1]}`;
  const dir = path.join(contextDir(o), 'screenshots');
  try {
    fs.mkdirSync(dir, { recursive: true });
    const f = path.join(dir, name);
    fs.writeFileSync(f, Buffer.from(match[2], 'base64'));
    post({ t: 'imageSaved', reqId: m.reqId, path: f });
  } catch (e) { post({ t: 'imageSaved', reqId: m.reqId, error: String(e?.message || e) }); }
}
// Add pasted screenshots to a message so the bot opens them.
function attachShots(text, images) {
  const imgs = (images || []).filter((f) => typeof f === 'string' && fs.existsSync(f));
  if (!imgs.length) return String(text || '');
  return `${String(text || '').trim()}\n\n${imgs.map((f) => `[Screenshot attached: ${f} (open this image file to see it)]`).join('\n')}`.trim();
}

// ---------- slash commands (/clear, /remote-control, /model …) ----------
// Replies normally go in as a bracketed paste so multi-line text stays one message, but a paste
// is just text to the CLI: "/clear" would be sent to the model as a prompt instead of running.
// So a one-line "/command" is TYPED as keystrokes (the CLI's command menu sees it), then Enter.
const SLASH_RE = /^\/[a-z][\w:.-]*([ \t][^\n]*)?$/i;
const isSlash = (text) => SLASH_RE.test(String(text || '').trim());
// Built-in commands each CLI ships with (custom skills/commands get added from disk below).
const BUILTIN_CMDS = {
  claude: [
    ['/clear', 'Fresh conversation (forget this chat)'], ['/remote-control', 'Drive this session from your phone or claude.ai'],
    ['/compact', 'Summarize the chat to free up context'], ['/model', 'Switch model'], ['/fast', 'Toggle fast mode'],
    ['/resume', 'Pick up an older conversation'], ['/rewind', 'Go back to an earlier point'], ['/context', 'How full the context is'],
    ['/usage', 'Plan usage and limits'], ['/cost', 'Tokens and cost so far'], ['/status', 'Version, model, account'],
    ['/config', 'Settings'], ['/permissions', 'Allowed / denied tools'], ['/mcp', 'MCP servers'], ['/memory', 'Edit memory files'],
    ['/agents', 'Manage subagents'], ['/hooks', 'Manage hooks'], ['/add-dir', 'Give them another folder'], ['/init', 'Write a CLAUDE.md'],
    ['/code-review', 'Review the current changes'], ['/security-review', 'Security review of pending changes'], ['/simplify', 'Clean up changed code'],
    ['/loop', 'Run something on a repeat'], ['/schedule', 'Scheduled cloud agents'], ['/export', 'Export the conversation'],
    ['/doctor', 'Check the install'], ['/help', 'All commands'],
  ],
  codex: [
    ['/new', 'Fresh conversation'], ['/compact', 'Summarize the chat to free up context'], ['/model', 'Switch model / reasoning'],
    ['/approvals', 'What it can do without asking'], ['/status', 'Session, model, usage'], ['/diff', 'Show the git diff'],
    ['/review', 'Review the current changes'], ['/mention', 'Mention a file'], ['/init', 'Write an AGENTS.md'], ['/mcp', 'MCP servers'], ['/quit', 'Exit'],
  ],
};
// Shorthands you can type: "/remote" runs /remote-control, "/clear" on ChatGPT runs /new, and so on.
const CMD_ALIASES = {
  claude: { '/remote': '/remote-control', '/rc': '/remote-control', '/new': '/clear', '/reset': '/clear' },
  codex: { '/clear': '/new', '/reset': '/new' },
};
function frontmatter(file) {
  try {
    const m = fs.readFileSync(file, 'utf8').slice(0, 4000).match(/^---\n([\s\S]*?)\n---/);
    const o = {};
    if (m) for (const l of m[1].split('\n')) { const kv = l.match(/^([\w-]+):\s*(.*)$/); if (kv) o[kv[1]] = kv[2].replace(/^["']|["']$/g, ''); }
    return o;
  } catch { return {}; }
}
function diskCommands(base) {
  const out = [];
  try { for (const f of fs.readdirSync(path.join(base, 'commands'))) if (f.endsWith('.md')) out.push([`/${f.slice(0, -3)}`, frontmatter(path.join(base, 'commands', f)).description || 'Custom command']); } catch {}
  try {
    for (const d of fs.readdirSync(path.join(base, 'skills'))) {
      const fm = frontmatter(path.join(base, 'skills', d, 'SKILL.md'));
      if (!fm.name && !fm.description) continue;
      if (String(fm['user-invocable']) === 'false') continue;
      out.push([`/${fm.name || d}`, fm.description || 'Skill']);
    }
  } catch {}
  return out;
}
function commandsFor(p) {
  const brain = p?.brain === 'codex' ? 'codex' : 'claude';
  let list = [...BUILTIN_CMDS[brain]];
  if (brain === 'claude') list.push(...diskCommands(path.join(HOME, '.claude')), ...(p?.cwd ? diskCommands(path.join(p.cwd, '.claude')) : []));
  else { try { for (const f of fs.readdirSync(path.join(HOME, '.codex', 'prompts'))) if (f.endsWith('.md')) list.push([`/prompts:${f.slice(0, -3)}`, 'Custom prompt']); } catch {} }
  const seen = new Set();
  return list.filter(([n]) => !seen.has(n) && seen.add(n)).map(([name, desc]) => ({ name, desc: String(desc).replace(/\s+/g, ' ').slice(0, 110) }));
}
async function sendSlash(p, raw) {
  if (!p?.terminal) return;
  let text = String(raw || '').trim();
  const codex = p.brain === 'codex';
  const cmd = text.split(/\s/)[0].toLowerCase();
  const alias = CMD_ALIASES[codex ? 'codex' : 'claude'][cmd];
  if (alias) text = alias + text.slice(cmd.length);
  if (codex && text.split(/\s/)[0].toLowerCase() === '/remote-control') { vscode.window.showInformationMessage(`${p.name} is ChatGPT (Codex), which has no /remote-control. Only Claude people can do that.`); return; }
  const c = text.split(/\s/)[0].toLowerCase();
  say('slash', p.name, c);
  p.terminal.sendText(text, false);
  await new Promise((r) => setTimeout(r, 350)); // let the command menu catch up before Enter
  p.terminal.sendText('\r', false);
  p.sticky = false; // a local command fires no hooks; let their session status drive from here
  if (c === '/clear' || c === '/new' || c === '/reset') {
    // Fresh conversation: forget the old reply and re-find their new session file.
    p.transcript = null; p.askSig = '';
    if (codex) { p.rollout = null; p.procStart = Date.now(); }
    update(p.id, { status: 'idle', activity: '', summary: '', needText: '', ask: null, task: '' }, true);
  } else {
    // /remote-control prints its link/QR, pickers wait for a choice: show the terminal so you can see it.
    p.terminal.show(false);
    update(p.id, { activity: `Ran ${c}`, needText: '' }, true);
  }
}

async function onWebviewMessage(m) {
  const p = m.id && people.get(m.id);
  switch (m.t) {
    case 'ready': say('webview ready; people', people.size, 'terminals', vscode.window.terminals.length); pushState(); pushTodos(); scanTerminals(); break;
    case 'hire': hire(m); break;
    case 'show': if (p) p.terminal.show(false); break;
    case 'backToWork': if (p) { p.sticky = true; update(p.id, { status: 'idle', activity: '' }); } break;
    case 'peek': {
      // Read-and-reply box: while they work, send the live view (reply so far + recent steps);
      // otherwise pull their last message if we don't have it stored (e.g. after a reload).
      if (!p) break;
      const claude = p.brain === 'claude' && p.transcript;
      if (p.status === 'working') { post({ t: 'live', id: p.id, text: claude ? lastClaudeText(p.transcript) : '', steps: claude ? recentSteps(p.transcript) : [] }); break; }
      if (p.status === 'needs' && claude && !p.ask) { const ask = pendingAsk(p); if (ask) { p.askSig = JSON.stringify(ask); update(p.id, { ask }, true); } }
      const text = claude ? lastClaudeText(p.transcript) : '';
      if (text && !p.summary) update(p.id, { summary: text }, true);
      else if (!text && !p.summary) post({ t: 'peekEmpty', id: p.id });
      break;
    }
    case 'answer': {
      // Answer a "needs you" prompt from the office instead of the terminal, by sending the keys
      // the CLI's menu expects. Claude menus: Enter = highlighted (first) option, Down then Enter =
      // the second, Esc = no / cancel (then their text goes in as a normal message).
      // ChatGPT (Codex) approvals: y / a / Esc.
      if (!p?.terminal) break;
      const term = p.terminal, codex = p.brain === 'codex';
      const keys = (seq, gap = 90) => seq.reduce((pr, k) => pr.then(() => new Promise((r) => { term.sendText(k, false); setTimeout(r, gap); })), Promise.resolve());
      const text = String(m.text || '').trim();
      let seq;
      if (m.choice === 'yes') seq = [codex ? 'y' : '\r'];
      else if (m.choice === 'always') seq = codex ? ['a'] : ['\x1b[B', '\r'];
      else if (m.choice === 'option') seq = [...Array(Math.max(0, Math.min(9, Number(m.index) || 0))).fill('\x1b[B'), '\r'];
      else if (m.choice === 'no' || m.choice === 'esc') seq = ['\x1b'];
      else if (m.choice === 'enter') seq = ['\r'];
      else break;
      say('answer', p.name, m.choice, m.index ?? '');
      await keys(seq);
      if ((m.choice === 'no' || m.choice === 'esc') && text) {
        await new Promise((r) => setTimeout(r, 450));
        term.sendText(`\x1b[200~${text}\x1b[201~`, false);
        setTimeout(() => term.sendText('\r', false), 150);
        p.sticky = true;
      }
      p.askSig = '';
      update(p.id, { status: 'working', activity: m.choice === 'no' || m.choice === 'esc' ? (text ? 'Reading your instructions…' : 'Stopped. Waiting for you') : 'Got your answer, back at it…', needText: '', ask: null }, true);
      break;
    }
    case 'stop': {
      // Interrupt a working person (Esc), optionally followed by new instructions.
      if (!p?.terminal) break;
      p.terminal.sendText('\x1b', false);
      const text = String(m.text || '').trim();
      say('stop', p.name, text ? 'with instructions' : '');
      if (text) {
        await new Promise((r) => setTimeout(r, 600));
        p.terminal.sendText(`\x1b[200~${text}\x1b[201~`, false);
        setTimeout(() => p.terminal.sendText('\r', false), 150);
        p.sticky = true;
        update(p.id, { status: 'working', activity: 'Reading your new instructions…', summary: '' }, true);
      } else update(p.id, { activity: 'Stopping…' }, true);
      break;
    }
    case 'reply': {
      // Podium reply: paste into their terminal (bracketed paste keeps multi-line text as one message), then Enter.
      const typed = String(m.text || '').trim();
      if (!p || (!typed && !(m.images || []).length) || !p.terminal) break;
      if (isSlash(typed) && !(m.images || []).length) { await sendSlash(p, typed); break; }
      const text = attachShots(typed || 'Look at this screenshot.', m.images);
      p.terminal.sendText(`\x1b[200~${text}\x1b[201~`, false);
      setTimeout(() => p.terminal.sendText('\r', false), 150);
      p.sticky = true; // hold 'working' until their session reports busy (refresh clears this)
      update(p.id, { status: 'working', activity: 'Reading your reply…', summary: '', needText: '' }, true);
      break;
    }
    case 'slash': if (p) await sendSlash(p, m.text); break;
    case 'todo': onTodo(m); break;
    case 'saveImage': saveImage(m); break;
    case 'closeAgent': if (p) { say('close', p.name); post({ t: 'poof', id: p.id }); setTimeout(() => p.terminal?.dispose(), 900); } break;
    case 'commands': if (p) post({ t: 'commands', id: p.id, list: commandsFor(p) }); break;
    case 'bigTerm': {
      if (!p?.terminal) break;
      p.terminal.show(false);
      setTimeout(() => vscode.commands.executeCommand('workbench.action.terminal.moveToEditor').then(undefined, (e) => say('moveToEditor failed', e?.message || e)), 120);
      break;
    }
    case 'move': if (p && officeById(p.officeId).rooms.some((r) => r.id === m.roomId)) { rememberRoom(p.key, m.roomId); update(p.id, { roomId: m.roomId }); } break;
    case 'setOffice': {
      const o = offices.find((x) => x.id === m.officeId);
      if (!p || !o) break;
      rememberOffice(p.key, o.id);
      update(p.id, { officeId: o.id, roomId: o.rooms[0]?.id });
      break;
    }
    case 'brief': {
      if (!p || p.brain === 'none') { vscode.window.showInformationMessage('Start claude or codex in that terminal first.'); break; }
      p.terminal.sendText(briefLine(officeById(p.officeId)), true);
      p.terminal.show(false);
      break;
    }
    case 'addOffice': {
      const name = String(m.name || '').trim().slice(0, 28);
      if (!name) break;
      const id = `${name.toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-|-$/g, '') || 'office'}-${Date.now().toString(36).slice(-3)}`;
      const folder = String(m.folder || '').trim().replace(/^~(?=$|\/)/, HOME);
      const o = { id, name, style: OFFICE_STYLES.includes(m.style) ? m.style : 'blueprint', folders: folder ? [folder] : [], keywords: String(m.keywords || '').toLowerCase(), rooms: JSON.parse(JSON.stringify(defaultRooms())) };
      offices.push(o); saveOffices(); ensureOfficeFiles(o); installTodoCli(); pushState(); pushTodos(); reloadLibrarySoon();
      break;
    }
    case 'openContext': { const o = offices.find((x) => x.id === m.officeId); if (o) vscode.window.showTextDocument(vscode.Uri.file(path.join(contextDir(o), 'OFFICE.md')), { preview: false }); break; }
    case 'sendHome': {
      if (!p) break;
      const ok = await vscode.window.showWarningMessage(`Send ${p.name} home? This closes their terminal and ends the session.`, { modal: true }, 'Send home');
      if (ok) p.terminal.dispose();
      break;
    }
    case 'addRoom': {
      const name = String(m.name || '').trim().slice(0, 20);
      if (!name) break;
      const office = officeById(m.officeId);
      office.rooms.push({ id: `${name.toLowerCase().replace(/[^a-z0-9]+/g, '-')}-${Date.now().toString(36).slice(-4)}`, name, color: m.color || '#b39dff', cwd: (m.cwd || '').trim(), prompt: (m.prompt || '').trim() || `You are working in the ${name} room.` });
      saveOffices(); pushState();
      break;
    }
    case 'deleteRoom': {
      const office = officeById(m.officeId);
      const r = office.rooms.find((x) => x.id === m.roomId);
      if (!r || office.rooms.length < 2) break;
      if ([...people.values()].some((x) => x.officeId === office.id && x.roomId === r.id)) { vscode.window.showInformationMessage(`Someone is still working in ${r.name}. Move them first.`); break; }
      const ok = await vscode.window.showWarningMessage(`Tear down the ${r.name} room?`, { modal: true }, 'Remove room');
      if (ok) { office.rooms = office.rooms.filter((x) => x.id !== r.id); saveOffices(); pushState(); }
      break;
    }
    case 'saveOffice': {
      // EDIT ROOMS dialog: the whole office config at once.
      const office = offices.find((x) => x.id === m.officeId);
      if (!office) break;
      const before = new Map(office.rooms.map((r) => [r.id, r.prompt]));
      try { applyOfficeConfig(office, m.office); } catch (e) { vscode.window.showWarningMessage(`Couldn't save: ${e?.message || e}`); break; }
      saveOffices(); installTodoCli(); pushState(); reloadLibrarySoon();
      if (m.tellAgents) {
        // People already working keep their old system prompt; tell the ones whose room instructions changed.
        for (const r of office.rooms) {
          if (before.get(r.id) === r.prompt) continue;
          for (const p of announceTargets('room', office.id, r.id)) {
            const text = `Heads up: the instructions for your room (${r.name}) changed. From now on:\n${r.prompt}`;
            if (p.status === 'needs') (p.pending ||= []).push(text); else deliver(p, text);
          }
        }
      }
      break;
    }
    case 'openOfficeFile': {
      const o = offices.find((x) => x.id === m.officeId);
      if (o) { writeOfficeFile(o); vscode.window.showTextDocument(vscode.Uri.file(officeFile(o)), { preview: false }); }
      break;
    }
    case 'announce': await announce(m); break;
    case 'savePreset': {
      const name = String(m.name || '').trim().slice(0, 40), text = String(m.text || '').trim();
      if (!name || !text) break;
      const list = loadPresets().filter((x) => x.name.toLowerCase() !== name.toLowerCase());
      savePresets([...list, { name, text }]); pushState();
      break;
    }
    case 'deletePreset': savePresets(loadPresets().filter((x) => x.name !== m.name)); pushState(); break;
    case 'openPresets': loadPresets(); vscode.window.showTextDocument(vscode.Uri.file(PRESETS_FILE), { preview: false }); break;
    case 'pickFolder': {
      const pick = await vscode.window.showOpenDialog({ canSelectFolders: true, canSelectFiles: false, openLabel: 'Use this folder' });
      if (pick?.[0]) post({ t: 'folder', path: pick[0].fsPath });
      break;
    }
    case 'refreshMcps': loadMcps(); break;
    case 'refreshLibrary': loadLibrary(); break;
    case 'readBook': readBook(m.bookId); break;
    case 'revealSecret': revealSecret(m.bookId); break;
    case 'openFile': openLibraryFile(m.bookId); break;
    case 'openPath': {
      // Screenshots and other office files linked from the to-do list (only inside ~/agent-offices).
      const f = path.resolve(String(m.path || '').replace(/^~(?=\/)/, HOME));
      if (f.startsWith(path.join(HOME, 'agent-offices') + path.sep) && fs.existsSync(f)) vscode.commands.executeCommand('vscode.open', vscode.Uri.file(f));
      break;
    }
  }
}

// ---------- lifecycle ----------

async function activate(context) {
  try { await activateInner(context); } catch (e) { say('ACTIVATE FAILED:', e?.stack || e); throw e; }
}
async function activateInner(context) {
  ctx = context;
  log = vscode.window.createOutputChannel('Agent Office');
  context.subscriptions.push(log);
  say('Agent Office', context.extension?.packageJSON?.version || '', 'starting; terminals open:', vscode.window.terminals.length);
  rooms = context.globalState.get('rooms') || defaultRooms();
  initOffices();
  await startServer();

  statusItem = vscode.window.createStatusBarItem(vscode.StatusBarAlignment.Left, 50);
  statusItem.command = 'agentOffice.open';
  updateStatusBar();
  statusItem.show();

  context.subscriptions.push(
    statusItem,
    vscode.commands.registerCommand('agentOffice.open', openOffice),
    vscode.commands.registerCommand('agentOffice.hire', () => { openOffice(); post({ t: 'openHire' }); }),
    vscode.window.onDidOpenTerminal(() => scanTerminals()),
    vscode.window.onDidChangeTerminalState?.(() => {}) || { dispose() {} },
    vscode.window.onDidCloseTerminal((term) => {
      for (const p of people.values()) if (p.terminal === term) { people.delete(p.id); post({ t: 'left', id: p.id }); }
      updateStatusBar();
    }),
    { dispose: () => { clearInterval(tick); server?.close(); } },
  );
  const watcher = vscode.workspace.createFileSystemWatcher('**/{*.md,*.mdx,*.markdown,.env,.env.*,*.env}');
  watcher.onDidCreate(reloadLibrarySoon); watcher.onDidDelete(reloadLibrarySoon); watcher.onDidChange(reloadLibrarySoon);
  context.subscriptions.push(watcher, vscode.workspace.onDidChangeWorkspaceFolders(reloadLibrarySoon));
  let n = 0;
  tick = setInterval(() => { pollAll(); checkTodos(); checkOfficeFiles(n % 5 === 0); if (presetCache.m !== mtime(PRESETS_FILE)) pushState(); if (++n % 3 === 0) scanTerminals(); }, 2000);
  installTodoCli(); checkTodos();
  scanTerminals();
  loadMcps();
  loadLibrary();
}
function deactivate() { clearInterval(tick); server?.close(); }

module.exports = { activate, deactivate, _test: { readTeam, initOffices, setCtx: (c) => { ctx = c; }, getOffices: () => offices, dedupeBooks, describeMd, walk, pickRoom, lastClaudePrompt, lastCodexPrompt, setRooms: (r) => { rooms = r; }, pickOffice, officeForPath, setOffices: (o) => { offices = o; }, OFFICE_SEED, officeBrief, writeJournal, defaultRooms, processTable, agentUnder, detectAgent, codexTail, findRollout, lastClaudeText, processCwd, isSlash, commandsFor, onTodo, saveImage, attachShots, people, loadTodo, checkOfficeFiles, applyOfficeConfig, fillPrompt, announceTargets, loadPresets, officeFile } };
