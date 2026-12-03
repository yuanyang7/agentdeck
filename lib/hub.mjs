// Live conversations and the browsers watching them.
//
// One server process owns every running turn, so any browser that connects
// sees the same live conversation. A conversation runs one turn at a time;
// messages sent while a turn runs wait in its queue and start, in order, as
// soon as the previous turn finishes. A turn whose reply is done but whose
// background tasks still run is `waiting`: a message sent then goes straight
// to the agent, which keeps those tasks running. A turn that runs into a plan
// limit pauses the chat until the limit resets, then the chat continues by
// itself, as in the Claude app; messages sent meanwhile wait in the queue.
// A new chat can also wait for another chat to finish (`after`): its first
// message waits in its queue and starts once that chat stops working, so
// tasks that would trip over each other run one after the other.
// None of this depends on
// which agent runs the turn: backends only see the `turn` object built in
// `run()` below.

import crypto from 'node:crypto';
import path from 'node:path';
import { ItemList } from './items.mjs';
import { markUnread } from './reads.mjs';
import { invalidateListings } from './listings.mjs';
import { setSettings, settingsOf, cleanSettings } from './chat-settings.mjs';
import { autoResume, pausedChats, setPausedChats } from './resume.mjs';

export class BusyError extends Error {}

const convKey = (agent, sessionId) => `${agent}:${sessionId}`;
const MAX_QUEUE = 20;
const RESUME_AFTER = 60_000; // after the reset time, so the limit is surely lifted
const RESUME_MIN = 5 * 60_000; // never sooner after hitting it, whatever the reset time says
const RESUME_UNKNOWN = 30 * 60_000; // no reset time anywhere: look again this much later
// Timers stall while the machine sleeps; checking the clock doesn't.
const RESUME_POLL = 30_000;
const CONTINUE = 'Your usage limit has reset. Continue where you left off.';

// Working, or sure to work again by itself: running a turn, paused at a
// plan limit, or waiting for another chat.
const busy = (conv) => !!(conv && (conv.running || conv.resume || conv.after));

const toMs = (t) => (typeof t === 'number' ? (t < 1e12 ? t * 1000 : t) : new Date(t).getTime());

// The text of a turn's tool calls and their output.
const toolText = (items) =>
  items.values().filter((i) => i.kind === 'tool').map((i) => [i.name, i.summary, i.detail, i.output].filter((v) => typeof v === 'string').join('\n'));

// Whether any of `texts` names folder `dir`, by its path or by its name as a
// whole word (an agent may write it relative to its own folder).
function names(texts, dir) {
  const base = dir.split(/[\\/]/).pop().replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  const word = new RegExp(`(^|[^\\w.-])${base}($|[^\\w-])`);
  return texts.some((t) => t.includes(dir) || word.test(t));
}

// The latest reset among the agent's plan limits that are used up, as
// { resetsAt, label }, or null if none is (or the agent can't tell).
async function blockedUntil(backend) {
  if (!backend.usage) return null;
  const { limits = [] } = await backend.usage().catch(() => ({}));
  const now = Date.now();
  return limits
    .filter((l) => l.percent >= 100 && l.resetsAt)
    .map((l) => ({ resetsAt: toMs(l.resetsAt), label: `${l.label} limit` }))
    .filter((l) => l.resetsAt > now)
    .sort((a, b) => b.resetsAt - a.resetsAt)[0] || null;
}

export class Hub {
  // `instructions`, if given, returns extra instructions for the agent in
  // the folder `dir` (the workspace index), or null; see
  // lib/workspace-index.mjs. `mentions`, if
  // given, returns the project folders a message names that the chat can't
  // work in yet: (text, dir, dirs) -> dirs; see lib/folders.mjs. `created`,
  // if given, returns the projects made since a time, other than the chat's
  // own folder: (dir, since) -> dirs, offered as places to move the chat.
  // `backend` returns an agent's backend by id, for chats that continue by
  // themselves after a plan limit. `bound`, if given, is told of each
  // conversation once its agent reports a session id: (conv) with `agent`,
  // `sessionId`, `dir`, `group` (the group it was started in, or null; see
  // lib/groups.mjs) and `private` (lib/private.mjs). `remember`, if given, takes the text of a chat's
  // finished turn and returns the notes it saved for later chats
  // (lib/memory.mjs), which the chat then shows.
  constructor({ instructions, mentions, created, backend, bound, remember } = {}) {
    this.instructions = instructions;
    this.mentions = mentions;
    this.created = created;
    this.backend = backend;
    this.bound = bound;
    this.remember = remember;
    // key -> conversation. key is `agent:sessionId` once the session id is
    // known; a brand-new conversation uses a temp key until the agent reports it.
    this.live = new Map();
    // temp key -> conversation, so a message queued under a new chat's temp
    // key still finds it after the agent reported the session id.
    this.renamed = new Map();
    this.clients = new Set(); // SSE responses
    // Chats that were waiting for a limit to reset when agentdeck stopped.
    for (const c of pausedChats()) {
      if (!this.backend?.(c.agent) || !c.sessionId) continue;
      const key = convKey(c.agent, c.sessionId);
      const settings = c.settings || settingsOf(c.agent, c.sessionId) || {};
      this.live.set(key, {
        key, agent: c.agent, sessionId: c.sessionId, dir: c.dir, running: false, mode: settings.mode, settings,
        items: new ItemList({ stamp: true }), pending: new Map(), handle: null, resume: { at: c.at, label: c.label },
        queue: (c.queue || []).map((m) => ({ ...m, id: crypto.randomUUID(), images: m.images || [] })),
      });
    }
    setInterval(() => this.resumeDue(), RESUME_POLL).unref();
  }

  broadcast(event) {
    // What makes the sidebars refetch makes the cached chat listings stale
    // too (lib/listings.mjs), so the refetch lists afresh.
    if (event.type === 'sessions_changed' || event.type === 'session_bound') invalidateListings();
    const data = `data: ${JSON.stringify(event)}\n\n`;
    for (const res of this.clients) res.write(data);
  }

  get(key) {
    return this.live.get(key) || this.renamed.get(key);
  }

  find(agent, sessionId) {
    return this.live.get(convKey(agent, sessionId));
  }

  // Conversations whose agent hasn't reported a session id yet: starting,
  // or waiting for another chat before they start.
  starting(dir) {
    return [...this.live.values()].filter((c) => !c.sessionId && (c.running || c.after) && (dir === undefined || c.dir === dir));
  }

  // The chats a new one can wait for: those working now (see `busy`).
  working() {
    return [...this.live.values()].filter((c) => busy(c) && !c.private);
  }

  emit(conv, event) {
    this.broadcast({ key: conv.key, agent: conv.agent, sessionId: conv.sessionId, ...event });
  }

  status(conv) {
    return {
      type: 'status',
      running: conv.running,
      waiting: !!conv.waiting,
      mode: conv.mode,
      dir: conv.dir,
      created: conv.created || [],
      pending: [...conv.pending.values()].map((p) => p.request),
      tasks: conv.tasks || [],
      // How full the context is after the latest reply: { used, window }.
      context: conv.context || null,
      queue: conv.queue.map((m) => ({ id: m.id, text: m.text, images: m.images.length })),
      // Paused at a plan limit: continues by itself at `at` (ms).
      resume: conv.resume ? { at: conv.resume.at, label: conv.resume.label } : null,
      // Waits for another chat to finish, then starts by itself.
      after: conv.after ? { key: conv.after.key, title: conv.afterTitle || null } : null,
    };
  }

  // What a browser opening this conversation needs on top of the history.
  snapshot(conv) {
    return { ...this.status(conv), items: conv.running ? conv.items.values() : [] };
  }

  // Starts a turn, or queues the message if one is running, and returns the
  // conversation's key without waiting. A new conversation brings its own
  // temp key (`new-…`), so the browser that started it can follow events sent
  // before this call returns, and queue more messages under that key while
  // the first turn runs. `after` is the key of a chat a new one waits for
  // (titled `afterTitle`); if that chat isn't working, it starts right away.
  start(backend, { sessionId, key: newKey, dir, text, images, settings, group = null, private: isPrivate = false, after = null, afterTitle = null }) {
    let conv = sessionId ? this.find(backend.id, sessionId) : newKey ? this.get(newKey) : null;
    if (conv && conv.agent !== backend.id) conv = null;
    if (!conv && !sessionId && (!newKey || this.get(newKey))) newKey = `new-${crypto.randomUUID()}`;
    if (!conv) {
      const key = sessionId ? convKey(backend.id, sessionId) : newKey;
      conv = { key, agent: backend.id, sessionId: sessionId || null, dir, running: false, mode: settings.mode, items: new ItemList({ stamp: true }), pending: new Map(), queue: [], handle: null, group, private: isPrivate,
        title: (text.split('\n').find((l) => l.trim()) || '(image)').trim().slice(0, 80) };
      const target = !sessionId && after ? this.get(after) : null;
      if (busy(target)) {
        conv.after = target;
        conv.afterTitle = afterTitle;
      }
      this.live.set(key, conv);
    }
    const message = { id: crypto.randomUUID(), text, images, settings };
    if (conv.running && this.sendToWaiting(conv, message)) return conv.key;
    if (busy(conv)) {
      if (conv.queue.length >= MAX_QUEUE) throw new BusyError(`At most ${MAX_QUEUE} messages can wait in the queue.`);
      conv.queue.push(message);
      if (conv.resume) this.savePaused();
      this.emit(conv, this.status(conv));
      if (conv.after && conv.queue.length === 1) this.broadcast({ type: 'sessions_changed', dir: conv.dir });
      return conv.key;
    }
    conv.dir = dir;
    this.run(conv, backend, message);
    return conv.key;
  }

  // Takes a message out of the queue before it starts; returns it, or null.
  unqueue(key, id) {
    const conv = this.get(key);
    const i = conv ? conv.queue.findIndex((m) => m.id === id) : -1;
    if (i < 0) return null;
    const [message] = conv.queue.splice(i, 1);
    if (conv.resume) this.savePaused();
    // A waiting chat with nothing left to send has nothing to wait for.
    if (conv.after && !conv.queue.length) this.cancelAfter(key);
    else this.emit(conv, this.status(conv));
    return message;
  }

  // Moves a queued message to the front and stops the running turn, so it
  // starts right away; the rest of the queue follows it. Returns false if
  // the message already started or was removed.
  async sendNow(key, id) {
    const conv = this.get(key);
    const i = conv ? conv.queue.findIndex((m) => m.id === id) : -1;
    if (i < 0) return false;
    conv.queue.unshift(...conv.queue.splice(i, 1));
    // A chat paused at a limit tries it now; one waiting for another chat
    // starts now.
    if (conv.resume && !conv.running) return this.resume(conv, { check: false });
    if (conv.after) return this.release(conv);
    this.emit(conv, this.status(conv));
    // Background tasks keep running; the message goes in once the reply stops.
    if (!this.sendToWaiting(conv, conv.queue[0])) await this.stop(conv, { keepTasks: true });
    else conv.queue.shift();
    this.emit(conv, this.status(conv));
    return true;
  }

  // Hands a message to a turn that is waiting on background tasks. Returns
  // false if the turn isn't waiting or its agent can't take it.
  sendToWaiting(conv, message) {
    if (!conv.waiting || !conv.handle?.send?.(message)) return false;
    conv.waiting = false;
    conv.mode = message.settings.mode;
    conv.settings = cleanSettings(message.settings);
    this.rememberSettings(conv);
    this.emit(conv, this.status(conv));
    return true;
  }

  // Runs a turn, then each queued message in order. The conversation stays
  // `running` in between, so watchers see one stretch of work.
  async run(conv, backend, message) {
    conv.running = true;
    conv.created = [];
    const since = Date.now();
    // What this chat's tools touched, to tell its new projects from ones
    // another chat made at the same time.
    const touched = [];
    try {
      for (let next = message; next; next = conv.queue.shift()) {
        const result = await this.runTurn(conv, backend, next);
        touched.push(...toolText(conv.items));
        this.saveNotes(conv, next.settings);
        // The rest of the queue would run into the same limit.
        if (result.limited && autoResume() && (await this.pause(conv, backend, result.limited))) break;
      }
    } catch (err) {
      console.error('turn failed:', err);
      conv.queue.length = 0;
    }
    conv.running = false;
    // A project the work made (a new repo, say) may be where the chat
    // belongs now; the page offers to move it, and only moves it if asked.
    // The folders are found by when they were made, so only the ones this
    // chat's own tools named count as its own.
    if (this.created && conv.sessionId) conv.created = this.created(conv.dir, since).filter((dir) => names(touched, dir));
    // The work is done: flag the chat as unread for browsers that weren't
    // watching. Any browser that was watching clears the flag again when it
    // receives this status (see the /api/read handler in server.mjs).
    if (conv.sessionId) markUnread(conv.agent, conv.sessionId);
    this.emit(conv, this.status(conv));
    this.broadcast({ type: 'sessions_changed', dir: conv.dir });
    // A chat paused at a limit carries on later; until then, chats waiting
    // for it keep waiting.
    if (!conv.resume) this.wake(conv);
  }

  // Starts the chats waiting for `conv`, now that it stopped working.
  wake(conv) {
    for (const c of [...this.live.values()]) if (c.after === conv && !busy(conv)) this.release(c);
  }

  // Starts a chat that waits for another one now, with its first queued
  // message. Returns false if it wasn't waiting.
  release(conv) {
    if (!conv.after) return false;
    conv.after = null;
    conv.afterTitle = null;
    const backend = this.backend?.(conv.agent);
    const next = conv.queue.shift();
    if (!backend || !next) {
      this.forget(conv.key);
      return false;
    }
    console.log(`${conv.key}: starting, no longer waiting for another chat`);
    this.run(conv, backend, next);
    return true;
  }

  // Stops a chat from waiting for another one; it never starts. Returns the
  // messages that were waiting, so the browser can put them back in its
  // composer, or null if it wasn't waiting. Chats waiting for this one wait
  // for what it waited for instead, so their order holds.
  cancelAfter(key) {
    const conv = this.get(key);
    if (!conv?.after) return null;
    const target = conv.after;
    conv.after = null;
    for (const c of this.live.values()) {
      if (c.after !== conv) continue;
      c.after = target;
      c.afterTitle = conv.afterTitle;
      this.emit(c, this.status(c));
    }
    const dropped = conv.queue.splice(0);
    this.emit(conv, this.status(conv));
    this.forget(conv.key);
    this.wake(target);
    return dropped;
  }

  // Drops a chat agentdeck no longer runs or watches (deleted, or moved under
  // a new id); chats waiting for it start.
  forget(key) {
    const conv = this.get(key);
    if (!conv) return;
    this.live.delete(conv.key);
    for (const [k, c] of this.renamed) if (c === conv) this.renamed.delete(k);
    if (conv.resume) this.savePaused(); // a deleted chat paused at a limit doesn't continue
    this.broadcast({ type: 'sessions_changed', dir: conv.dir });
    if (!conv.running) this.wake(conv);
  }

  async runTurn(conv, backend, { text, images, settings }) {
    let started = Date.now();
    conv.running = true;
    conv.mode = settings.mode;
    conv.items = new ItemList({ stamp: true });
    conv.tasks = [];
    // The chat moves up the list as the turn starts.
    invalidateListings();
    this.emit(conv, this.status(conv));
    // Built for a new conversation's first turn and kept for the rest, so
    // the agent's system prompt (and its prompt cache) stays the same.
    // Agents record it when the conversation is created, so continuing an
    // existing one gets none. Stop pressed meanwhile, or while the folder
    // prompt below waits, cancels the turn.
    conv.cancelled = false;
    const setup = (conv.setup = new AbortController());
    if (this.instructions && !conv.sessionId && conv.instructions === undefined) {
      conv.instructions = await this.instructions(conv.dir).catch((err) => {
        console.error('instructions failed:', err);
        return null;
      });
    }
    settings = await this.offerFolders(conv, backend, text, settings, setup.signal).catch((err) => {
      console.error('folder offer failed:', err);
      return settings;
    });
    conv.setup = null;
    conv.settings = cleanSettings(settings);
    this.rememberSettings(conv);

    const turn = {
      sessionId: conv.sessionId,
      dir: conv.dir,
      text,
      images,
      settings,
      instructions: conv.instructions || null,
      private: !!conv.private,
      bind: (sessionId) => this.bind(conv, sessionId),
      item: (patch) => this.emit(conv, { type: 'item', item: conv.items.put(patch) }),
      delta: (id, chunk) => {
        conv.items.delta(id, chunk);
        this.emit(conv, { type: 'delta', id, text: chunk });
      },
      ask: (request, signal) => this.ask(conv, request, signal),
      tasks: (tasks) => {
        conv.tasks = tasks;
        this.emit(conv, this.status(conv));
      },
      // How full the context is now, as { used, window } in tokens (window
      // null if the agent hasn't said).
      context: ({ used, window = null }) => {
        if (conv.context?.used === used && conv.context?.window === window) return;
        conv.context = { used, window };
        this.emit(conv, this.status(conv));
      },
      // The reply is done (`result` as from `done`) but background tasks
      // still run, or (false) the agent is replying again. A queued message
      // goes in now rather than after the tasks.
      waiting: (on, result) => {
        conv.waiting = on;
        if (on) {
          this.resultNotice(conv, result, started);
          started = Date.now();
          const next = conv.queue[0];
          if (next && this.sendToWaiting(conv, next)) conv.queue.shift();
        }
        this.emit(conv, this.status(conv));
      },
    };

    let result = {};
    try {
      if (conv.cancelled) throw new Error('Interrupted');
      conv.handle = backend.startTurn(turn);
      result = (await conv.handle.done) || {};
    } catch (err) {
      result = { error: String(err?.message || err) };
    } finally {
      for (const p of conv.pending.values()) p.resolve({ allow: false, message: 'Turn ended.' });
      conv.pending.clear();
      // The agent's process is gone, and its background tasks with it.
      conv.tasks = [];
      conv.waiting = false;
      if (!result.reported) this.resultNotice(conv, result, started);
      conv.handle = null;
    }
    return result;
  }

  // The turn ran into a plan limit: the chat waits for it to reset, then
  // continues (resumeDue). With no reset time from the agent or its usage,
  // it looks again in half an hour; resume() reads usage again then.
  async pause(conv, backend, limited) {
    if (!conv.sessionId) {
      console.log(`${conv.key}: hit a plan limit before it had a session id; not resuming`);
      return false;
    }
    const known = limited.resetsAt ? limited : await blockedUntil(backend);
    const at = known ? Math.max(known.resetsAt + RESUME_AFTER, Date.now() + RESUME_MIN) : Date.now() + RESUME_UNKNOWN;
    conv.resume = { at, label: limited.label || known?.label || 'Usage limit' };
    console.log(`${conv.key}: paused at ${conv.resume.label}, continues at ${new Date(at).toISOString()}${known ? '' : ' (no reset time known; checking again then)'}`);
    this.savePaused();
    return true;
  }

  // Continues each paused chat whose limit has reset.
  resumeDue() {
    const now = Date.now();
    for (const conv of this.live.values()) if (conv.resume && !conv.running && now >= conv.resume.at) this.resume(conv);
  }

  // Continues a paused chat now: with the first queued message, or else by
  // asking the agent to carry on. With `check`, the agent's usage is read
  // first, and a limit still used up (a weekly one, say) moves the time to
  // its reset instead. Returns false if the chat didn't start.
  async resume(conv, { check = true } = {}) {
    if (!conv.resume || conv.running || conv.resuming) return false;
    const backend = this.backend?.(conv.agent);
    if (!backend) return false;
    if (check) {
      conv.resuming = true;
      const blocked = await blockedUntil(backend);
      conv.resuming = false;
      if (!conv.resume || conv.running) return false; // cancelled or sent meanwhile
      if (blocked) {
        conv.resume = { at: blocked.resetsAt + RESUME_AFTER, label: blocked.label };
        console.log(`${conv.key}: ${blocked.label} still used up, continues at ${new Date(conv.resume.at).toISOString()}`);
        this.savePaused();
        this.emit(conv, this.status(conv));
        return false;
      }
    }
    conv.resume = null;
    console.log(`${conv.key}: continuing after the limit${check ? '' : ' (asked to)'}`);
    const settings = conv.settings || settingsOf(conv.agent, conv.sessionId) || {};
    const message = conv.queue.shift() || { id: crypto.randomUUID(), text: CONTINUE, images: [], settings };
    this.savePaused();
    this.run(conv, backend, message);
    return true;
  }

  // Stops a paused chat from continuing by itself. Returns the messages that
  // were waiting, so the browser can put them back in its composer, or null
  // if the chat wasn't paused.
  cancelResume(key) {
    const conv = this.get(key);
    if (!conv?.resume) return null;
    conv.resume = null;
    const dropped = conv.running ? [] : conv.queue.splice(0);
    this.savePaused();
    this.emit(conv, this.status(conv));
    this.wake(conv);
    return dropped;
  }

  // Writes the paused chats down, so a restart keeps them (lib/resume.mjs).
  savePaused() {
    setPausedChats([...this.live.values()].filter((c) => c.resume && c.sessionId).map((c) => ({
      agent: c.agent, sessionId: c.sessionId, dir: c.dir, at: c.resume.at, label: c.resume.label, settings: c.settings || null,
      queue: c.queue.map(({ text, images, settings }) => ({ text, images, settings })),
    })));
  }

  // Notes a chat's reply asked to keep for later chats, saved and shown.
  saveNotes(conv, settings) {
    if (!this.remember || settings?.mode !== 'chat' || conv.private) return;
    const text = conv.items.values().filter((i) => i.kind === 'text').map((i) => i.text || '').join('\n');
    let notes = [];
    try {
      notes = this.remember(text) || [];
    } catch (err) {
      notes = [];
      this.emit(conv, { type: 'item', item: conv.items.put({ id: `memory-${crypto.randomUUID()}`, kind: 'notice', error: true, text: `Not remembered: ${err.message}` }) });
    }
    if (notes.length) this.emit(conv, { type: 'item', item: conv.items.put({ id: `memory-${crypto.randomUUID()}`, kind: 'notice', text: `Remembered: ${notes.join(' · ')}` }) });
  }

  // The time and cost line closing a reply.
  resultNotice(conv, result = {}, started) {
    const parts = [];
    if (result.error) parts.push(result.error);
    parts.push(((result.duration ?? Date.now() - started) / 1000).toFixed(1) + 's');
    if (result.cost) parts.push('$' + result.cost.toFixed(3));
    const item = { id: `result-${crypto.randomUUID()}`, kind: 'notice', text: parts.join(' · '), error: !!result.error };
    this.emit(conv, { type: 'item', item: conv.items.put(item) });
  }

  // Asks, once per chat, whether the projects a message names should become
  // extra folders of the chat (see lib/folders.mjs). Skipped in modes that
  // already allow everything. Returns the turn's settings, with the folders
  // added if the user allowed it; queued messages were sent with the old
  // list, so they get them too.
  async offerFolders(conv, backend, text, settings, signal) {
    if (!this.mentions || !text) return settings;
    const { modes } = await backend.options();
    if (modes.find((m) => m.value === settings.mode)?.unrestricted) return settings;
    conv.offered ||= new Set();
    const found = this.mentions(text, conv.dir, settings.dirs || []).filter((d) => !conv.offered.has(d));
    if (!found.length) return settings;
    const names = found.map((d) => path.basename(d));
    const named = names.length === 1 ? names[0] : `${names.slice(0, -1).join(', ')} and ${names.at(-1)}`;
    const answer = await this.ask(conv, {
      kind: 'permission',
      title: `Let this chat work in ${named} too?`,
      reason: `Your message mentions ${names.length === 1 ? 'it' : 'them'}. ${backend.label} could then read and edit there without asking for access first; the chat's mode still decides what needs approval.`,
      detail: found.join('\n'),
      choice: { allow: 'Add to this chat', deny: 'Don’t add' },
    }, signal);
    if (signal.aborted) return settings;
    for (const d of found) conv.offered.add(d);
    if (!answer.allow) return settings;
    const add = (s) => ({ ...s, dirs: [...new Set([...(s.dirs || []), ...found])] });
    for (const m of conv.queue) m.settings = add(m.settings);
    return add(settings);
  }

  bind(conv, sessionId) {
    if (conv.sessionId === sessionId) return;
    const oldKey = conv.key;
    this.live.delete(oldKey);
    if (oldKey.startsWith('new-')) this.renamed.set(oldKey, conv);
    conv.sessionId = sessionId;
    conv.key = convKey(conv.agent, sessionId);
    this.live.set(conv.key, conv);
    this.bound?.(conv);
    this.broadcast({ type: 'session_bound', oldKey, key: conv.key, agent: conv.agent, sessionId, dir: conv.dir, group: conv.group || null });
    this.rememberSettings(conv);
  }

  // Records the model, effort and mode of the chat's latest turn, so other
  // devices continue it the same way. New chats are recorded once bound.
  rememberSettings(conv) {
    if (conv.sessionId && conv.settings) this.settingsChanged(conv.agent, conv.sessionId, conv.settings);
  }

  settingsChanged(agent, sessionId, settings) {
    if (setSettings(agent, sessionId, settings)) {
      this.broadcast({ type: 'settings_changed', agent, sessionId, settings: cleanSettings(settings) });
    }
  }

  // Shows a permission prompt or question on every device and resolves with
  // the first answer: { allow, always?, message?, answers? }. `request` is
  //   { kind: 'permission', title, reason?, detail, markdown?, canAlways?,
  //     choice?: { allow, deny } }  (button labels; no "what instead" note)
  //   { kind: 'question', title, questions: [{ question, header, options: [{ label, description }], multiple }] }
  // and `answers` holds the chosen labels (or typed text) per question.
  ask(conv, request, signal) {
    const id = crypto.randomUUID();
    return new Promise((resolve) => {
      conv.pending.set(id, { request: { ...request, id }, resolve });
      signal?.addEventListener('abort', () => {
        if (conv.pending.delete(id)) {
          resolve({ allow: false, message: 'Aborted.' });
          this.emit(conv, this.status(conv));
        }
      });
      this.emit(conv, this.status(conv));
    });
  }

  answer(key, id, answer) {
    const conv = this.get(key);
    const pending = conv?.pending.get(id);
    if (!pending) return false;
    conv.pending.delete(id);
    pending.resolve(answer);
    this.emit(conv, this.status(conv));
    return true;
  }

  // Resolves once the conversation has stopped running, or after `ms`.
  // Agents write their last entries as a turn ends, so deleting a chat
  // waits for this (see /api/private/end in server.mjs).
  async settled(key, ms = 15_000) {
    const conv = this.get(key);
    const until = Date.now() + ms;
    while (conv?.running && Date.now() < until) await new Promise((r) => setTimeout(r, 200));
  }

  // Stops the running turn and drops the queue, so nothing else starts.
  // Returns the dropped messages, so the browser can put them back in its
  // composer.
  async interrupt(key) {
    const conv = this.get(key);
    if (!conv?.running) return [];
    const dropped = conv.queue.splice(0);
    if (dropped.length) this.emit(conv, this.status(conv));
    await this.stop(conv);
    return dropped;
  }

  // Stops the running turn, or keeps it from starting if it is still being
  // set up (see runTurn). `keepTasks` stops only the reply, not the
  // background tasks it started.
  async stop(conv, { keepTasks = false } = {}) {
    if (conv.handle) return conv.handle.interrupt({ keepTasks });
    conv.cancelled = true;
    conv.setup?.abort();
  }

  // Stops one of the running turn's background tasks (a shell, a monitor,
  // a subagent). Returns false if the turn or the task is gone.
  async stopTask(key, id) {
    const conv = this.get(key);
    if (!conv?.handle?.stopTask || !conv.tasks?.some((t) => t.id === id)) return false;
    await conv.handle.stopTask(id);
    return true;
  }

  async setMode(key, mode) {
    const conv = this.get(key);
    if (!conv) return;
    conv.mode = mode;
    if (conv.settings) {
      conv.settings = { ...conv.settings, mode };
      this.rememberSettings(conv);
    }
    if (conv.running) await conv.handle?.setMode?.(mode);
    this.emit(conv, this.status(conv));
  }
}
