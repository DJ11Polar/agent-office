#!/usr/bin/env node
// Claude Code hook -> Agent Office. Reads the hook payload from stdin and tells
// the office server what this person is doing. Always exits 0 so it never blocks Claude.
const event = process.argv[2];
const id = process.env.AO_PERSON_ID;
const port = process.env.AO_PORT || 4777;
if (!id) process.exit(0);

// Codex `notify` passes its JSON as the last argument instead of stdin.
if (process.argv[3]) {
  let payload = {};
  try { payload = JSON.parse(process.argv[3]); } catch {}
  send(payload).then(() => process.exit(0));
}

async function send(payload) {
  try {
    await fetch(`http://127.0.0.1:${port}/hook`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ event, id, payload }),
      signal: AbortSignal.timeout(1500),
    });
  } catch {}
}

let input = '';
if (!process.argv[3]) process.stdin.on('data', (c) => { input += c; });
if (!process.argv[3]) process.stdin.on('end', async () => {
  let payload = {};
  try { payload = JSON.parse(input); } catch {}
  await send(payload);
  process.exit(0);
});
setTimeout(() => process.exit(0), 3000);
