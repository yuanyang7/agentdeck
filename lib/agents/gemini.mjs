// Gemini, through Google's Antigravity CLI (`agy`), using the Google account
// signed in to it on this machine (free accounts get a weekly quota). Each
// turn runs `agy` in print mode with JSON events in and out; conversations
// are Antigravity's own, so they also continue in the CLI
// (`agy --conversation <id>`). The list of conversations comes from its
// summaries database and their history from each conversation's own
// database in ~/.gemini/antigravity-cli.
//
// Print mode can't ask before an action: anything the mode doesn't allow is
// refused, and the turn ends with a note saying so.

import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawn, execFile, execFileSync } from 'node:child_process';
import readline from 'node:readline';
import { ItemList, clip } from '../items.mjs';
import { CHAT_MODE, CHAT_MODE_LABEL, UPLOADS_DIR, isChatMode, chatPrompt } from '../chat-mode.mjs';

const HOME = path.join(os.homedir(), '.gemini', 'antigravity-cli');
const SUMMARIES = path.join(HOME, 'conversation_summaries.db');
const CONVERSATIONS = path.join(HOME, 'conversations');

let binary;
function findBinary() {
  if (binary !== undefined) return binary;
  if (process.env.AGY_BIN) return (binary = process.env.AGY_BIN);
  try {
    binary = execFileSync('which', ['agy'], { encoding: 'utf8' }).trim() || null;
  } catch {
    binary = null;
  }
  const local = path.join(os.homedir(), '.local', 'bin', 'agy');
  return (binary ||= fs.existsSync(local) ? local : null);
}

// node:sqlite is experimental, so it's loaded only when needed (it may print
// a warning once).
let sqlitePromise = null;
const loadSqlite = () => (sqlitePromise ||= import('node:sqlite').then((m) => m.DatabaseSync, () => null));

async function query(file, sql, ...params) {
  const DatabaseSync = await loadSqlite();
  if (!DatabaseSync || !fs.existsSync(file)) return [];
  const db = new DatabaseSync(file, { readOnly: true });
  try {
    return db.prepare(sql).all(...params);
  } finally {
    db.close();
  }
}

const realpath = (p) => {
  try {
    return fs.realpathSync(p);
  } catch {
    return p;
  }
};

// ---------- protobuf ----------

// Steps are stored as protobuf without a published schema; these read the
// few fields needed by number. decode() returns field number -> values
// (Buffers for strings and messages, numbers otherwise).
function decode(buf) {
  const fields = new Map();
  let i = 0;
  const varint = () => {
    let n = 0;
    let shift = 1;
    for (;;) {
      const b = buf[i++];
      if (b === undefined) throw new Error('truncated');
      n += (b & 0x7f) * shift;
      shift *= 128;
      if (!(b & 0x80)) return n;
    }
  };
  while (i < buf.length) {
    const key = varint();
    const field = Math.floor(key / 8);
    let value;
    switch (key & 7) {
      case 0: value = varint(); break;
      case 1: value = buf.readDoubleLE(i); i += 8; break;
      case 2: { const n = varint(); value = buf.subarray(i, i + n); i += n; break; }
      case 5: value = buf.readUInt32LE(i); i += 4; break;
      default: throw new Error('unsupported wire type');
    }
    if (!fields.has(field)) fields.set(field, []);
    fields.get(field).push(value);
  }
  return fields;
}

// The first value at a path of field numbers, as a string.
function str(buf, ...pathFields) {
  let node = buf;
  for (const f of pathFields) {
    if (!Buffer.isBuffer(node)) return null;
    try {
      node = decode(node).get(f)?.[0];
    } catch {
      return null;
    }
    if (node === undefined) return null;
  }
  return Buffer.isBuffer(node) ? node.toString('utf8') : null;
}

// ---------- messages → items ----------

// The workspace index goes in front of a new chat's first message (agy takes
// no extra instructions), between these markers, and is left out wherever
// the message is shown.
const CONTEXT_OPEN = '<agentdeck-context>';
const CONTEXT_CLOSE = '</agentdeck-context>';
const withoutContext = (text) => text.replace(/^\s*<agentdeck-context>[\s\S]*?<\/agentdeck-context>\s*/, '');

// A chat's name when agy hasn't titled it: the first line of its first
// message. agy's `preview` keeps only that first line, so for a chat started
// here it is the bare context marker; the message is then read from the
// conversation's database (once, since it never changes).
const firstLines = new Map();
async function previewTitle(sessionId, preview) {
  const line = (text) => withoutContext(text || '').trim().split('\n')[0].slice(0, 120);
  if (!(preview || '').trimStart().startsWith(CONTEXT_OPEN)) return line(preview);
  if (firstLines.has(sessionId)) return firstLines.get(sessionId);
  if (!/^[\w-]+$/.test(sessionId)) return '';
  let title = '';
  try {
    const [row] = await query(
      path.join(CONVERSATIONS, `${sessionId}.db`),
      'select step_payload from steps where step_type = ? order by idx limit 1',
      USER_INPUT,
    );
    if (row) title = line(str(Buffer.from(row.step_payload || []), 19, 2));
  } catch {}
  if (title) firstLines.set(sessionId, title);
  return title;
}

// Step types in a conversation's database, and in its live events.
const USER_INPUT = 14;
const RESPONSE = 15;
const DONE = 3;

// agy's tools take CamelCase arguments.
const SUMMARY_KEYS = ['CommandLine', 'AbsolutePath', 'TargetFile', 'DirectoryPath', 'SearchPath', 'Query', 'Url', 'Pattern'];

function toolCard(id, name, args, dir) {
  const key = SUMMARY_KEYS.find((k) => typeof args?.[k] === 'string');
  const arg = key ? args[key] : args?.toolSummary || '';
  const { toolAction, toolSummary, ...shown } = args || {};
  return {
    id,
    kind: 'tool',
    name,
    summary: (dir ? arg.split(dir + '/').join('') : arg).split('\n')[0].slice(0, 160),
    detail: args?.CommandLine ? '$ ' + args.CommandLine : JSON.stringify(shown, null, 2),
    ...(typeof (args?.TargetFile || args?.AbsolutePath) === 'string' && { files: [args.TargetFile || args.AbsolutePath] }),
  };
}

function stepItem(id, row, dir) {
  const payload = Buffer.from(row.step_payload || []);
  if (row.step_type === USER_INPUT) {
    const text = withoutContext(str(payload, 19, 2) || '').trim();
    return text ? { id, kind: 'user', text, images: [] } : null;
  }
  if (row.step_type === RESPONSE) {
    const text = str(payload, 20, 1);
    return text?.trim() ? { id, kind: 'text', text } : null;
  }
  // A tool step: the call is field 5.4, its result 140.2.1.
  const name = str(payload, 5, 4, 2);
  if (!name) return null;
  let args = {};
  try {
    args = JSON.parse(str(payload, 5, 4, 3) || '{}');
  } catch {}
  const refused = row.status !== DONE;
  return {
    ...toolCard(id, name, args, dir),
    status: refused ? 'error' : 'done',
    output: clip(str(payload, 140, 2, 1) || (refused ? 'Not allowed in this mode' : '')),
  };
}

// When the step was made: its metadata's field 1 is a protobuf Timestamp
// (1.1 seconds, 1.2 nanos).
function stepTime(row) {
  try {
    const ts = decode(Buffer.from(row.metadata || [])).get(1)?.[0];
    const secs = Buffer.isBuffer(ts) ? decode(ts).get(1)?.[0] : null;
    return typeof secs === 'number' && secs > 0 ? secs * 1000 : undefined;
  } catch {
    return undefined;
  }
}

// The CLI keeps its conversation summaries in a protobuf file too, and
// writes them back into the database when it starts, so a summary deleted
// from the database alone comes back. The file is one repeated message
// (field 1) per conversation; this drops the records naming `sessionId`
// and writes the rest back unchanged. Left alone if it doesn't parse.
const SUMMARY_CACHE = path.join(HOME, 'jetbox_summaries_proto.pb');
function pruneSummaryCache(sessionId) {
  let buf;
  try {
    buf = fs.readFileSync(SUMMARY_CACHE);
  } catch {
    return;
  }
  const kept = [];
  let dropped = 0;
  let i = 0;
  const varint = () => {
    let n = 0;
    let shift = 1;
    for (;;) {
      const b = buf[i++];
      if (b === undefined) throw new Error('truncated');
      n += (b & 0x7f) * shift;
      shift *= 128;
      if (!(b & 0x80)) return n;
    }
  };
  try {
    while (i < buf.length) {
      const start = i;
      const key = varint();
      if ((key & 7) !== 2) throw new Error('unexpected wire type');
      const len = varint();
      const end = i + len;
      if (end > buf.length) throw new Error('truncated');
      if (buf.subarray(i, end).includes(sessionId)) dropped++;
      else kept.push(buf.subarray(start, end));
      i = end;
    }
  } catch (err) {
    console.error('gemini summaries cache not understood, left alone:', err.message);
    return;
  }
  if (!dropped) return;
  fs.writeFileSync(SUMMARY_CACHE + '.tmp', Buffer.concat(kept), { mode: 0o600 });
  fs.renameSync(SUMMARY_CACHE + '.tmp', SUMMARY_CACHE);
}

// ---------- modes ----------

// Print mode refuses whatever needs permission, so the default allows reads
// in the project and nothing else.
// Chat (lib/chat-mode.mjs) is Read only with the chat instructions in front
// of the first message.
const MODES = {
  [CHAT_MODE]: { label: CHAT_MODE_LABEL, args: [] },
  default: { label: 'Read only (no edits or commands)', args: [] },
  'accept-edits': { label: 'Edits allowed, no commands', args: ['--mode', 'accept-edits'] },
  plan: { label: 'Plan', args: ['--mode', 'plan'] },
  full: { label: 'Full access', args: ['--dangerously-skip-permissions'], unrestricted: true },
};

const DENIED = { command: 'run commands', write_file: 'edit files' };

function deniedNotice(denied = []) {
  const what = [...new Set(denied.map((d) => DENIED[d.action] || d.display_name || d.action))];
  if (!what.length) return null;
  return `Gemini wasn’t allowed to ${what.join(' or ')} in this mode. Pick a mode that allows it and ask again.`;
}

// ---------- backend ----------

let optionsCache = null;

function listModels() {
  return new Promise((resolve, reject) => {
    execFile(findBinary(), ['models'], { timeout: 60_000 }, (err, stdout, stderr) => {
      const out = String(stdout) + String(stderr);
      if (/sign in/i.test(out)) return reject(new Error(SIGN_IN));
      if (err) return reject(err);
      const models = out
        .split('\n')
        .map((l) => l.split('\t'))
        .filter((p) => p.length >= 2 && p[0].trim())
        .map(([value, label]) => ({ value: value.trim(), label: label.trim() }));
      resolve(models);
    });
  });
}

const SIGN_IN = 'Antigravity CLI isn’t signed in on this machine. Run `agy` in a terminal there, sign in, then try again.';

// ---------- usage ----------

// The CLI's `/usage` in print mode answers locally with the plan's limits as
// JSON and starts no conversation. Models come in groups ("Gemini Models",
// "Claude and GPT models"); each group has a 5-hour and a weekly limit, given
// as the fraction left. A limit not yet touched has a reset time of 0.
const USAGE_WINDOWS = { '5h': ['5-hour', 5 * 3600_000], weekly: ['Weekly', 7 * 86400_000] };
let usageCache = { at: 0, data: null };
let usagePending = null;

function runUsage() {
  return new Promise((resolve, reject) => {
    execFile(
      findBinary(),
      ['-p', '/usage', '--output-format', 'json', '--print-timeout', '30s'],
      { cwd: os.tmpdir(), timeout: 45_000 },
      (err, stdout, stderr) => {
        if (/sign in/i.test(String(stderr) + String(stdout)) && !String(stdout).trim().startsWith('{')) return reject(new Error(SIGN_IN));
        if (err) return reject(err);
        try {
          resolve(JSON.parse(stdout));
        } catch {
          reject(new Error('Antigravity CLI’s /usage reply wasn’t understood'));
        }
      },
    );
  });
}

// "Gemini Models" → "Gemini", "Claude and GPT models" → "Claude & GPT".
const groupLabel = (name = '') => name.replace(/\s+models?$/i, '').replace(/\s+and\s+/i, ' & ').trim() || 'Models';

function usageLimits(reply) {
  const limits = [];
  for (const group of reply?.command?.data?.groups || []) {
    for (const b of group.buckets || []) {
      const [label, windowMs] = USAGE_WINDOWS[b.window] || [b.name || b.window, null];
      if (typeof b.remaining_fraction !== 'number') continue;
      const reset = Date.parse(b.reset_time);
      limits.push({
        label: `${groupLabel(group.name)} · ${label}`,
        percent: Math.max(0, Math.min(100, (1 - b.remaining_fraction) * 100)),
        resetsAt: reset > 0 ? reset : null,
        windowMs,
      });
    }
  }
  return limits;
}

// Words agy and Google's API use when a request is turned away for quota.
const QUOTA_ERROR = /quota|RESOURCE_EXHAUSTED|rate.?limit|usage limit/i;

// The turn's `limited`, from the error text: agy may say when the quota
// comes back ("Individual quota reached, resets in 51h29m"). Without that
// the hub reads usage() for the reset.
function limitOf(text) {
  const m = /resets? in\s+(?:(\d+)\s*d)?\s*(?:(\d+)\s*h)?\s*(?:(\d+)\s*m)?/i.exec(text);
  const ms = m ? ((+m[1] || 0) * 24 * 60 + (+m[2] || 0) * 60 + (+m[3] || 0)) * 60_000 : 0;
  return { resetsAt: ms > 0 ? Date.now() + ms : null, label: ms > 0 ? 'Gemini quota' : null };
}

// Drops `sessionId` from the CLI's record of each folder's latest chat.
function forgetLastConversation(sessionId) {
  const file = path.join(HOME, 'cache', 'last_conversations.json');
  try {
    const last = JSON.parse(fs.readFileSync(file, 'utf8'));
    const kept = Object.fromEntries(Object.entries(last).filter(([, id]) => id !== sessionId));
    if (Object.keys(kept).length !== Object.keys(last).length) fs.writeFileSync(file, JSON.stringify(kept));
  } catch {}
}

export default {
  id: 'gemini',
  label: 'Gemini',

  async available() {
    return !!findBinary();
  },

  async options() {
    if (optionsCache) return optionsCache;
    let models = null;
    try {
      models = await listModels();
    } catch (err) {
      console.error('gemini options:', err.message);
    }
    const options = {
      modes: Object.entries(MODES).map(([value, m]) => ({ value, label: m.label, ...(m.unrestricted && { unrestricted: true }) })),
      defaultMode: 'default',
      models: models || [],
      defaultModel: null,
      efforts: [],
      defaultEffort: null,
      images: false,
      usage: true,
      fork: false,
      resumes: true, // a chat that hits a plan limit continues once it resets (lib/hub.mjs)
      readOnlyMode: 'default',
    };
    if (models?.length) optionsCache = options;
    return options;
  },

  // Conversations started from the CLI, newest first; subagents' are left out.
  async listSessions(dir) {
    const rows = await query(
      SUMMARIES,
      "select conversation_id, title, preview, last_modified_time, workspace_uris from conversation_summaries where parent_conversation_id = '' order by last_modified_time desc",
    );
    const want = dir && realpath(dir);
    const out = [];
    for (const r of rows) {
      let folder = null;
      try {
        const uri = JSON.parse(r.workspace_uris || '[]')[0];
        if (uri?.startsWith('file://')) folder = decodeURIComponent(new URL(uri).pathname);
      } catch {}
      if (!folder || (dir && folder !== dir && realpath(folder) !== want)) continue;
      out.push({
        id: r.conversation_id,
        dir: dir || folder,
        title: r.title || (await previewTitle(r.conversation_id, r.preview)) || 'Untitled',
        updatedAt: Date.parse(String(r.last_modified_time).replace(' ', 'T')) || 0,
        branch: null,
      });
    }
    return out;
  },

  async history(sessionId, dir) {
    if (!/^[\w-]+$/.test(sessionId)) return [];
    const rows = await query(path.join(CONVERSATIONS, `${sessionId}.db`), 'select idx, step_type, status, metadata, step_payload from steps order by idx');
    const list = new ItemList();
    for (const row of rows) {
      const item = stepItem(`${sessionId}:${row.idx}`, row, dir);
      if (item) list.put({ ...item, at: stepTime(row) });
    }
    return list.values();
  },

  // Removes the conversation's database, its summary row, and its record in
  // the summaries cache the CLI syncs the rows from at startup (for private
  // chats, lib/private.mjs).
  async delete(sessionId) {
    if (!/^[\w-]+$/.test(sessionId)) return;
    for (const suffix of ['', '-shm', '-wal']) fs.rmSync(path.join(CONVERSATIONS, `${sessionId}.db${suffix}`), { force: true });
    // Its transcripts and generated title live beside the database, and the
    // CLI remembers it as the folder's latest chat, which `agy -c` continues.
    fs.rmSync(path.join(HOME, 'brain', sessionId), { recursive: true, force: true });
    fs.rmSync(path.join(HOME, 'annotations', `${sessionId}.pbtxt`), { force: true });
    forgetLastConversation(sessionId);
    pruneSummaryCache(sessionId);
    const DatabaseSync = await loadSqlite();
    if (!DatabaseSync || !fs.existsSync(SUMMARIES)) return;
    const db = new DatabaseSync(SUMMARIES);
    try {
      db.prepare('delete from conversation_summaries where conversation_id = ?').run(sessionId);
    } finally {
      db.close();
    }
  },

  // Plan limits, as { plan, limits: [{ label, percent, resetsAt, windowMs }] }.
  // The CLI doesn't say which plan the account is on, so `plan` is null.
  // Cached for a minute, and callers at the same moment share one run, since
  // each check starts the CLI.
  async usage() {
    if (usageCache.data && Date.now() - usageCache.at < 60_000) return usageCache.data;
    usagePending ||= runUsage()
      .then((reply) => {
        const data = { plan: null, limits: usageLimits(reply) };
        usageCache = { at: Date.now(), data };
        return data;
      })
      .finally(() => (usagePending = null));
    return usagePending;
  },

  startTurn(turn) {
    const { dir, settings } = turn;
    let child = null;
    let interrupted = false;

    const done = (async () => {
      const bin = findBinary();
      if (!bin) throw new Error('Antigravity CLI is not installed');
      const mode = MODES[settings.mode] || MODES.default;
      const args = [
        '--input-format', 'stream-json',
        '--output-format', 'stream-json',
        ...(turn.sessionId ? ['--conversation', turn.sessionId] : []),
        ...(settings.model ? ['--model', settings.model] : []),
        ...mode.args,
        ...[...(settings.dirs || []), ...(isChatMode(settings.mode) ? [UPLOADS_DIR] : [])].flatMap((d) => ['--add-dir', d]),
        '-p=',
      ];
      child = spawn(bin, args, { cwd: dir, stdio: ['pipe', 'pipe', 'pipe'] });
      let stderr = '';
      child.stderr.on('data', (chunk) => (stderr = (stderr + chunk).slice(-2000)));
      const exited = new Promise((resolve) => {
        child.on('exit', resolve);
        child.on('error', (err) => {
          stderr += err.message;
          resolve(null);
        });
      });

      let text = turn.text || '';
      const context = [isChatMode(settings.mode) && chatPrompt('Gemini', { private: turn.private }), turn.instructions].filter(Boolean).join('\n\n');
      if (!turn.sessionId && context) text = `${CONTEXT_OPEN}\n${context}\n${CONTEXT_CLOSE}\n\n${text}`;
      child.stdin.on('error', () => {});
      child.stdin.end(JSON.stringify({ event: 'user', message: { content: text } }) + '\n');
      turn.item({ id: `turn-${Date.now()}:user`, kind: 'user', text: turn.text || '', images: [] });

      let cid = turn.sessionId;
      let result = null;
      const started = new Set(); // ids of text items already shown
      for await (const line of readline.createInterface({ input: child.stdout })) {
        let ev;
        try {
          ev = JSON.parse(line);
        } catch {
          continue;
        }
        if (ev.event === 'init' && ev.conversation_id && !turn.sessionId) {
          cid = ev.conversation_id;
          turn.bind(cid);
        } else if (ev.event === 'step_update') {
          const s = ev.step_update;
          const id = `${s.conversation_id}:${s.step_index}`;
          if (s.step_type === 'agent_response' && s.text_delta) {
            if (started.has(id)) turn.delta(id, s.text_delta);
            else {
              started.add(id);
              turn.item({ id, kind: 'text', text: s.text_delta });
            }
          } else if (s.step_type === 'tool' && s.tool_info) {
            const info = s.tool_info;
            turn.item({
              ...toolCard(id, info.name || s.tool_name, info.parameters, dir),
              status: s.state === 'ACTIVE' ? 'running' : s.state === 'DONE' ? 'done' : 'error',
              output: clip(info.error?.message || info.output || ''),
            });
          }
        } else if (ev.event === 'result') {
          result = ev.result;
        }
      }
      await exited;

      if (interrupted || ['CANCELED', 'INTERRUPTED'].includes(result?.status)) {
        turn.item({ id: `${cid}:interrupted-${Date.now()}`, kind: 'notice', text: 'Interrupted' });
        return {};
      }
      const denied = deniedNotice(result?.denied_actions);
      if (denied) turn.item({ id: `${cid}:denied-${Date.now()}`, kind: 'notice', text: denied });
      if (!result) {
        const last = stderr.trim().split('\n').at(-1) || 'Antigravity CLI stopped without a reply.';
        if (/sign in/i.test(stderr)) return { error: SIGN_IN };
        return QUOTA_ERROR.test(stderr) ? { error: last, limited: limitOf(stderr) } : { error: last };
      }
      if (result.status !== 'SUCCESS') {
        const error = result.error || `Gemini: ${result.status}`;
        const said = `${error} ${stderr}`;
        return QUOTA_ERROR.test(said) ? { error, limited: limitOf(said) } : { error };
      }
      return { duration: result.duration_seconds != null ? result.duration_seconds * 1000 : undefined };
    })();

    return {
      done,
      async interrupt() {
        if (child && child.exitCode === null) {
          interrupted = true;
          child.kill('SIGINT');
        }
      },
    };
  },
};
