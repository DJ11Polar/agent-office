// Agent Office: every Claude Code terminal is a little person in a pixel office.
//
// Each person is the real `claude` CLI running in its own pseudo-terminal, so it
// uses your normal login, settings, MCP servers and full computer access.
// Claude Code hooks (passed per person with --settings) report back what each
// person is doing, which decides where they stand in the office.

const http = require('http');
const fs = require('fs');
const path = require('path');
const os = require('os');
const crypto = require('crypto');
const { execFile } = require('child_process');
const pty = require('node-pty');
const { WebSocketServer } = require('ws');

const PORT = Number(process.env.PORT || 4777);
const ROOT = __dirname;
const DATA = path.join(ROOT, 'data');
const ROOMS_FILE = path.join(DATA, 'rooms.json');
const HOOK = path.join(ROOT, 'bin', 'hook.js');
const CLAUDE = process.env.CLAUDE_BIN || findBin('claude');
const CODEX = process.env.CODEX_BIN || findBin('codex');
const MAX_BUFFER = 400_000; // terminal scrollback kept per person (chars)

function findBin(name) {
  const local = path.join(os.homedir(), '.local', 'bin', name);
  return fs.existsSync(local) ? local : name;
}

// The AIs a person can be. Each brings its own CLI login, so you sign in once in
// the terminal exactly like in VS Code (`claude` or `codex login`).
const BRAINS = {
  claude: { label: 'Claude', bin: () => CLAUDE },
  codex: { label: 'ChatGPT', bin: () => CODEX },
};

// ---------- rooms ----------

const DEFAULT_ROOMS = [
  { id: 'coding', name: 'Coding', color: '#4f8cff', cwd: path.join(os.homedir(), 'dev'),
    prompt: 'You are working in the Coding room. Focus on writing, fixing and shipping code.' },
  { id: 'design', name: 'Design', color: '#ff7eb6', cwd: path.join(os.homedir(), 'dev'),
    prompt: 'You are working in the Design room. Focus on UI, visuals, copy and polish.' },
  { id: 'research', name: 'Research', color: '#ffd166', cwd: os.homedir(),
    prompt: 'You are working in the Research room. Focus on finding, reading and summarizing information. Cite sources.' },
  { id: 'social', name: 'Social Media', color: '#7bd389', cwd: os.homedir(),
    prompt: 'You are working in the Social Media room. Focus on drafting and scheduling posts. Never publish anything without asking first.' },
];

function loadRooms() {
  try { return JSON.parse(fs.readFileSync(ROOMS_FILE, 'utf8')); }
  catch { saveRooms(DEFAULT_ROOMS); return DEFAULT_ROOMS.slice(); }
}
function saveRooms(r) {
  fs.mkdirSync(DATA, { recursive: true });
  fs.writeFileSync(ROOMS_FILE, JSON.stringify(r, null, 2));
}
let rooms = loadRooms();

// ---------- MCP library ----------

let mcps = [];
let mcpStatus = 'loading';
function loadMcps() {
  mcpStatus = 'loading';
  broadcast({ t: 'mcps', mcps, status: mcpStatus });
  let pending = 2;
  const found = { claude: [], codex: [] };
  const finish = () => {
    if (--pending) return;
    mcps = [...found.claude, ...found.codex];
    mcpStatus = 'ready';
    broadcast({ t: 'mcps', mcps, status: mcpStatus });
  };
  execFile(CLAUDE, ['mcp', 'list'], { cwd: os.homedir(), timeout: 120_000, maxBuffer: 4_000_000 }, (err, stdout) => {
    found.claude = String(stdout || '').split('\n').map(parseMcpLine).filter(Boolean).map((m) => ({ ...m, brain: 'claude' }));
    finish();
  });
  execFile(CODEX, ['mcp', 'list'], { cwd: os.homedir(), timeout: 60_000, maxBuffer: 2_000_000 }, (err, stdout) => {
    found.codex = parseCodexMcps(String(stdout || ''));
    finish();
  });
}
function parseCodexMcps(out) {
  // Table: Name  Command  Args  Env  Cwd  Status  Auth
  return out.split('\n').slice(1).map((l) => l.trim()).filter(Boolean).map((l) => {
    const cols = l.split(/\s{2,}/);
    return { name: cols[0], source: 'codex', target: cols[1] || '', state: /enabled/i.test(l) ? 'connected' : 'failed', label: cols[5] || '', brain: 'codex' };
  }).filter((m) => m.name && !/^name$/i.test(m.name));
}
function parseMcpLine(line) {
  // e.g. "claude.ai Slack: https://mcp.slack.com/mcp - ✔ Connected"
  const m = line.match(/^(.+?):\s(.*)\s-\s(✔|✓|✗|!|-)\s(.+)$/);
  if (!m) return null;
  const [, rawName, target, mark, label] = m;
  if (/not configured/i.test(label)) return null;
  let source = 'local';
  let name = rawName.trim();
  if (name.startsWith('claude.ai ')) { source = 'claude.ai'; name = name.slice(10); }
  else if (name.startsWith('plugin:')) { const p = name.split(':'); source = 'plugin ' + p[1]; name = p.slice(2).join(':'); }
  const state = mark === '✔' || mark === '✓' ? 'connected' : mark === '!' ? 'needs-auth' : 'failed';
  return { name, source, target: target.replace(/\s*\((HTTP|SSE|stdio)\)\s*$/i, '').trim(), state, label: label.trim() };
}

// ---------- people ----------

const people = new Map(); // id -> person (includes the pty, which is never sent)
const HAIR = ['#3b2416', '#1d1d1d', '#c9772b', '#e8c46b', '#7a3b1e', '#d9d9d9', '#5a2d82'];
const NAMES = ['Pip', 'Juno', 'Ollie', 'Bea', 'Kit', 'Milo', 'Nova', 'Remy', 'Tula', 'Ziggy', 'Bo', 'Wren', 'Iggy', 'Lumi'];

function publicPerson(p) {
  const { term, buffer, recent, ...rest } = p;
  return rest;
}

function hookSettings() {
  const cmd = (ev) => ({ type: 'command', command: `node ${JSON.stringify(HOOK)} ${ev}` });
  return JSON.stringify({
    hooks: {
      UserPromptSubmit: [{ hooks: [cmd('working')] }],
      PreToolUse: [{ matcher: '*', hooks: [cmd('tool')] }],
      Notification: [{ hooks: [cmd('needs')] }],
      Stop: [{ hooks: [cmd('done')] }],
    },
  });
}

// Start each person fresh: drop markers from any Claude session that launched this
// server, otherwise the CLI thinks it is a sub-session (and stops saving transcripts).
function cleanEnv() {
  const env = { ...process.env };
  for (const k of Object.keys(env)) if (k === 'CLAUDECODE' || k.startsWith('CLAUDE_CODE_') || k === 'CLAUDE_PROJECT_DIR') delete env[k];
  return env;
}

function spawnPerson({ roomId, task, name, brain }) {
  const room = rooms.find((r) => r.id === roomId) || rooms[0];
  brain = BRAINS[brain] ? brain : 'claude';
  const id = crypto.randomUUID().slice(0, 8);
  const taken = new Set([...people.values()].map((p) => p.name));
  const pick = name?.trim() || NAMES.find((n) => !taken.has(n)) || `Agent ${people.size + 1}`;
  let args;
  if (brain === 'claude') {
    args = ['--settings', hookSettings(), '--append-system-prompt', room.prompt || '', '-n', `${pick} (${room.name})`];
    if (task?.trim()) args.push(task.trim());
  } else {
    // Codex: no hooks, but `notify` runs our script when a turn finishes.
    args = ['-c', `notify=${JSON.stringify(['node', HOOK, 'codex-done'])}`];
    const first = [room.prompt, task?.trim()].filter(Boolean).join('\n\n');
    if (task?.trim()) args.push(first);
  }

  let cwd = room.cwd || os.homedir();
  if (!fs.existsSync(cwd)) cwd = os.homedir();

  let term;
  try {
    term = pty.spawn(BRAINS[brain].bin(), args, {
      name: 'xterm-256color', cols: 110, rows: 32, cwd,
      env: { ...cleanEnv(), AO_PERSON_ID: id, AO_PORT: String(PORT), FORCE_COLOR: '1' },
    });
  } catch (err) {
    console.error('Could not start', brain, err.message);
    broadcast({ t: 'error', message: `Could not start ${BRAINS[brain].label}: ${err.message}` });
    return null;
  }

  const person = {
    id, name: pick, roomId: room.id, brain, brainLabel: BRAINS[brain].label,
    hair: HAIR[Math.floor(Math.random() * HAIR.length)],
    task: task?.trim() || '',
    status: task?.trim() ? 'working' : 'needs',
    activity: task?.trim() ? 'Starting up…' : 'Waiting for a task',
    needText: task?.trim() ? '' : 'Give me a task!',
    summary: '', createdAt: Date.now(), term, buffer: '',
  };
  people.set(id, person);

  term.onData((d) => {
    person.buffer = (person.buffer + d).slice(-MAX_BUFFER);
    broadcast({ t: 'out', id, data: d });
    if (person.brain === 'codex') watchCodexScreen(person, d);
    else watchClaudeScreen(person, d);
  });
  term.onExit(() => {
    people.delete(id);
    broadcast({ t: 'left', id });
  });

  broadcast({ t: 'person', person: publicPerson(person) });
  return person;
}

function update(id, patch) {
  const p = people.get(id);
  if (!p) return;
  Object.assign(p, patch);
  broadcast({ t: 'person', person: publicPerson(p) });
}

// Last assistant message from a Claude Code transcript (JSONL), for the Done chat.
function lastAssistantText(transcriptPath) {
  try {
    const lines = fs.readFileSync(transcriptPath, 'utf8').trim().split('\n').reverse();
    for (const line of lines) {
      const e = JSON.parse(line);
      if (e.type !== 'assistant') continue;
      const parts = (e.message?.content || []).filter((c) => c.type === 'text').map((c) => c.text);
      if (parts.length) return parts.join('\n').trim();
    }
  } catch {}
  return '';
}

const TOOL_LABELS = {
  Bash: 'Running a command', Read: 'Reading a file', Edit: 'Editing code', Write: 'Writing a file',
  Grep: 'Searching code', Glob: 'Looking for files', WebSearch: 'Searching the web', WebFetch: 'Reading a web page',
  Task: 'Briefing a helper', Agent: 'Briefing a helper', TodoWrite: 'Making a to-do list',
};

// Codex has no permission hook, so read its screen for approval prompts.
const ANSI = /\x1b\[[0-9;?]*[ -\/]*[@-~]|\x1b\][^\x07]*\x07/g;
function watchCodexScreen(p, chunk) {
  p.recent = ((p.recent || '') + chunk.replace(ANSI, '').replace(/\s+/g, '')).slice(-1500);
  if (p.status !== 'needs' && /(Wouldyouliketo(run|make|apply)|Allow(command|Codex)|approvalrequired|Doyoutrust|trustthecontents|trustthisfolder)/i.test(p.recent)) {
    p.recent = '';
    update(p.id, { status: 'needs', needText: 'Asking permission (see terminal)' });
  }
}

// Claude's startup prompts (folder trust, login) happen before hooks run.
function watchClaudeScreen(p, chunk) {
  p.recent = ((p.recent || '') + chunk.replace(ANSI, '').replace(/\s+/g, '')).slice(-1500);
  if (p.status === 'needs') return;
  if (/trustthisfolder|Doyoutrust/i.test(p.recent)) { p.recent = ''; update(p.id, { status: 'needs', needText: 'Asking if it can trust this folder' }); }
  else if (/Selectloginmethod|Pleaselogin|Run\/login/i.test(p.recent)) { p.recent = ''; update(p.id, { status: 'needs', needText: 'Needs you to log in' }); }
}

function handleHook(event, payload, id) {
  const p = people.get(id);
  if (!p) return;
  if (event === 'codex-done') {
    const summary = String(payload['last-assistant-message'] || '').trim() || 'All done!';
    update(id, { status: 'done', activity: 'Finished', summary, needText: '' });
    return;
  }
  if (event === 'working') {
    update(id, { status: 'working', activity: 'Thinking…', needText: '', task: p.task || String(payload.prompt || '').slice(0, 200) });
  } else if (event === 'tool') {
    const tool = String(payload.tool_name || '');
    const label = tool.startsWith('mcp__') ? `Using ${tool.split('__')[1]} (library)` : TOOL_LABELS[tool] || `Using ${tool}`;
    const detail = payload.tool_input?.file_path || payload.tool_input?.command || payload.tool_input?.query || payload.tool_input?.url || '';
    update(id, { status: 'working', activity: detail ? `${label}: ${String(detail).slice(0, 80)}` : label });
  } else if (event === 'needs') {
    const msg = String(payload.message || 'Needs you');
    // The "waiting for your input" idle ping after a finished turn is not a real ask.
    if (p.status === 'done' && /waiting for your input/i.test(msg)) return;
    update(id, { status: 'needs', needText: msg });
  } else if (event === 'done') {
    const summary = String(payload.last_assistant_message || '').trim() || lastAssistantText(payload.transcript_path) || 'All done!';
    update(id, { status: 'done', activity: 'Finished', summary, needText: '' });
  }
}

// ---------- http + websocket ----------

const MIME = { '.html': 'text/html', '.js': 'text/javascript', '.css': 'text/css', '.png': 'image/png', '.json': 'application/json' };
const STATIC = {
  '/vendor/xterm.js': 'node_modules/@xterm/xterm/lib/xterm.js',
  '/vendor/xterm.css': 'node_modules/@xterm/xterm/css/xterm.css',
  '/vendor/addon-fit.js': 'node_modules/@xterm/addon-fit/lib/addon-fit.js',
};

const server = http.createServer((req, res) => {
  const url = new URL(req.url, 'http://x');
  if (req.method === 'POST' && url.pathname === '/hook') {
    let body = '';
    req.on('data', (c) => { body += c; if (body.length > 2e6) req.destroy(); });
    req.on('end', () => {
      try {
        const { event, id, payload } = JSON.parse(body);
        handleHook(event, payload || {}, id);
      } catch {}
      res.end('ok');
    });
    return;
  }
  let file = STATIC[url.pathname] || path.join('public', url.pathname === '/' ? 'index.html' : url.pathname);
  file = path.join(ROOT, file);
  if (!file.startsWith(ROOT)) { res.writeHead(403); return res.end(); }
  fs.readFile(file, (err, buf) => {
    if (err) { res.writeHead(404); return res.end('not found'); }
    res.writeHead(200, { 'Content-Type': MIME[path.extname(file)] || 'application/octet-stream' });
    res.end(buf);
  });
});

const wss = new WebSocketServer({ server, path: '/ws' });
function broadcast(msg) {
  const s = JSON.stringify(msg);
  for (const c of wss.clients) if (c.readyState === 1) c.send(s);
}

wss.on('connection', (ws) => {
  ws.send(JSON.stringify({ t: 'init', rooms, people: [...people.values()].map(publicPerson), mcps, mcpStatus, brains: Object.fromEntries(Object.entries(BRAINS).map(([k, v]) => [k, v.label])) }));
  ws.on('message', (raw) => {
    let m;
    try { m = JSON.parse(raw); } catch { return; }
    const p = m.id && people.get(m.id);
    switch (m.t) {
      case 'spawn': spawnPerson(m); break;
      case 'input':
        if (!p) break;
        p.term.write(m.data);
        // Pressing Enter answers a prompt or hands over new work. (Codex has no
        // prompt hook at all; Claude's startup prompts happen before hooks run.)
        if (/\r/.test(m.data) && (p.status === 'needs' || (p.brain === 'codex' && p.status !== 'working'))) {
          update(p.id, { status: 'working', activity: 'Thinking…', needText: '' });
        }
        break;
      case 'resize': if (p && m.cols > 10 && m.rows > 4) p.term.resize(m.cols, m.rows); break;
      case 'replay': if (p) ws.send(JSON.stringify({ t: 'replay', id: p.id, data: p.buffer })); break;
      case 'kill': if (p) p.term.kill(); break;
      case 'backToWork': if (p) update(p.id, { status: 'idle', activity: 'Waiting at desk', summary: p.summary }); break;
      case 'addRoom': {
        const name = String(m.name || '').trim().slice(0, 24);
        if (!name) break;
        const id = name.toLowerCase().replace(/[^a-z0-9]+/g, '-') + '-' + Date.now().toString(36).slice(-4);
        rooms.push({ id, name, color: m.color || '#a78bfa', cwd: (m.cwd || '').replace(/^~/, os.homedir()) || os.homedir(), prompt: m.prompt || `You are working in the ${name} room.` });
        saveRooms(rooms);
        broadcast({ t: 'rooms', rooms });
        break;
      }
      case 'deleteRoom': {
        if ([...people.values()].some((x) => x.roomId === m.roomId)) break;
        rooms = rooms.filter((r) => r.id !== m.roomId);
        saveRooms(rooms);
        broadcast({ t: 'rooms', rooms });
        break;
      }
      case 'refreshMcps': loadMcps(); break;
    }
  });
});

server.listen(PORT, '127.0.0.1', () => {
  console.log(`\n  Agent Office is open:  http://localhost:${PORT}\n  claude binary: ${CLAUDE}\n`);
  loadMcps();
});

function shutdown() { for (const p of people.values()) try { p.term.kill(); } catch {} process.exit(0); }
process.on('SIGINT', shutdown);
process.on('SIGTERM', shutdown);
