'use strict';

const $ = (id) => document.getElementById(id);

const ui = {
  dir: null,
  agent: null, // agent of the open conversation, or the one a new one will use
  key: null, // live key: 'agent:sessionId', or a temp 'new-…' key while starting
  sessionId: null,
  running: false,
  waiting: false, // the reply is done; background tasks it left still run
  mode: null, // mode reported by the live conversation, if any
  settings: null, // { model, effort, mode, dirs } the open chat uses, as stored on the server
  draftDirs: [], // extra folders picked for a new chat before its first message
  ask: false, // "Just ask": a new chat whose project is picked from the message (see /api/route)
  group: null, // several agents asked the same thing: { id, dir, agents, members, active } (see openGroup)
  draftAgents: [], // the agents a new conversation will ask, when more than one
  draftPicks: {}, // and the { model, effort } each will use, from the Compare dialog
  private: false, // the next new chat is private (lib/private.mjs): no memory, not listed, deleted on leaving
  isPrivate: false, // the open conversation is private
  pending: [],
  queue: [], // messages waiting for the running turn: [{ id, text, images (count) }]
  tasks: [], // the running turn's background tasks: [{ id, type, description }]
  resume: null, // the chat hit a plan limit and continues by itself: { at, label }
  after: null, // the open chat waits for another one to finish: { key, title }
  afterPick: null, // the chat a new one will wait for, picked before its first message: { key, title }
  sessions: [],
  projects: [],
  expandedWorkspace: null,
  shownCount: 0, // chats listed in the expanded workspace; grows by SHOW_MORE_STEP
  tagFilter: null, // tag whose chats the sidebar lists from every workspace, or null
  agents: [], // [{ id, label }] available on the host
  options: new Map(), // agent -> composer options from the server
  items: new Map(), // id -> transcript item (see lib/items.mjs)
  els: new Map(), // id -> rendered element
  imagePaths: new Set(), // absolute image paths the agent's tools touched
  docs: new Map(), // absolute path -> true: documents this chat wrote or attached, in the order they came
};
let pendingAnnouncementTimer = 0;
// The document open in the reading panel (see "reading panel" below).
const docPanel = { path: null, text: null, mtime: 0, view: 'preview', seq: 0, opener: null, fresh: 0 };
const narrowDoc = matchMedia('(max-width: 1099px)'); // the panel lies over the chat

// crypto.randomUUID needs a secure context, which plain http on the tailnet isn't.
const randomId = () => [...crypto.getRandomValues(new Uint8Array(16))].map((b) => b.toString(16).padStart(2, '0')).join('');

const agentLabel = (id) => ui.agents.find((a) => a.id === id)?.label || id;

// The Chat workspace: conversations about nothing in particular, with a
// *Chat* mode every agent offers there (lib/chat-mode.mjs). Just ask has no
// workspace until its message is routed.
const CHAT_MODE = 'chat';
const chatProject = () => ui.projects.find((p) => p.chat) || null;
const inChat = () => !ui.ask && !!ui.dir && ui.dir === chatProject()?.dir;
// Whether what's shown is private: the open chat or group, else the next new one.
const showingPrivate = () => (ui.key || ui.group ? ui.isPrivate : ui.private);
const subtitleFor = () => (inChat() ? `Not in a project${showingPrivate() ? ' · Private' : ''}` : ui.dir || '');

// ---------- api ----------

async function api(path, body) {
  const res = await fetch(path, body === undefined ? {} : {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify(body),
  });
  const data = await res.json().catch(() => ({}));
  if (res.status === 401 && data.needApproval) {
    showPairing();
    throw new Error('not approved');
  }
  if (!res.ok) throw Object.assign(new Error(data.error || res.statusText), { status: res.status, data });
  return data;
}

// ---------- url state ----------

function readHash() {
  const h = new URLSearchParams(location.hash.slice(1));
  // Links from before there were several agents have no `a`; those are Claude.
  // `prompt` comes from tools that hand a task over (e.g. demoreel's dashboard):
  // it fills a new chat's composer and is never sent on its own.
  return { dir: h.get('dir'), agent: h.get('a') || 'claude', s: h.get('s'), g: h.get('g'), prompt: h.get('prompt'), doc: h.get('doc') };
}
function writeHash() {
  const h = new URLSearchParams();
  if (ui.dir) h.set('dir', ui.dir);
  // A private group is never put in the URL, like a private chat.
  if (ui.group) {
    if (!ui.group.private) h.set('g', ui.group.id);
  }
  else if (ui.sessionId && !ui.isPrivate) {
    h.set('a', ui.agent);
    h.set('s', ui.sessionId);
  }
  // The document open in the reading panel, so a reload or a shared link
  // opens it again.
  if (docPanel.path && !showingPrivate()) h.set('doc', docPanel.path);
  history.replaceState(null, '', '#' + h.toString());
}

// ---------- device approval ----------

// A browser the host hasn't approved yet shows a code and waits until an
// approved device or the host's terminal approves it, then reloads.
let pairTimer = 0;
const dashed = (code) => `${code.slice(0, 3)}-${code.slice(3)}`;

async function showPairing() {
  if (!$('login').classList.contains('hidden')) return;
  for (const d of document.querySelectorAll('dialog[open]')) d.close();
  $('app').classList.add('hidden');
  $('login').classList.remove('hidden');
  try {
    let s = await api('/api/pair');
    if (s.status === 'none') s = await api('/api/pair', {});
    renderPairing(s);
  } catch (err) {
    pairFailed(err);
  }
}

function renderPairing(s) {
  clearTimeout(pairTimer);
  if (s.status === 'approved') return location.reload();
  const waiting = s.status === 'waiting';
  $('pair-status').textContent = waiting
    ? 'To let this device in, type this code on a device that already uses agentdeck:'
    : s.status === 'denied' ? 'This device was denied.'
    : s.status === 'removed' ? 'This device was removed from agentdeck.'
    : 'The request expired.';
  $('pair-code').textContent = waiting ? dashed(s.code) : '';
  $('pair-code').classList.toggle('hidden', !waiting);
  $('pair-hint').classList.toggle('hidden', !waiting);
  $('pair-again').classList.toggle('hidden', waiting);
  $('pair-password').classList.toggle('hidden', !s.password);
  if (waiting) pairTimer = setTimeout(checkPairing, 3000);
}

function pairFailed(err) {
  $('pair-status').textContent = '';
  $('pair-again').classList.remove('hidden');
  $('login-error').textContent = err.message;
}

async function checkPairing() {
  try {
    renderPairing(await api('/api/pair'));
  } catch {
    pairTimer = setTimeout(checkPairing, 5000); // the host may be restarting
  }
}

$('pair-again').addEventListener('click', async () => {
  $('login-error').textContent = '';
  try {
    renderPairing(await api('/api/pair', {}));
  } catch (err) {
    pairFailed(err);
  }
});

$('login-form').addEventListener('submit', async (e) => {
  e.preventDefault();
  $('login-error').textContent = '';
  try {
    await api('/api/login', { password: $('password').value });
    location.reload();
  } catch (err) {
    $('login-error').textContent = err.message;
  }
});

// ---------- projects & sessions ----------

let projectLoadSeq = 0;
async function loadProjects() {
  const seq = ++projectLoadSeq;
  const projects = await api('/api/projects');
  if (seq !== projectLoadSeq) return ui.projects;
  ui.projects = projects;
  const sel = $('project');
  sel.innerHTML = '';
  for (const p of projects) {
    const o = document.createElement('option');
    o.value = p.dir;
    o.textContent = p.sessions ? `${p.name}  (${p.sessions})` : p.name;
    o.dataset.label = p.name;
    if (p.sessions) o.dataset.meta = `${p.sessions} ${p.sessions === 1 ? 'chat' : 'chats'}`;
    o.title = p.dir;
    sel.appendChild(o);
  }
  const o = document.createElement('option');
  o.value = '__other__';
  o.textContent = 'Other folder…';
  sel.appendChild(o);
  if (ui.dir) setProject(ui.dir);
  renderSessions();
  return projects;
}

function setProject(dir) {
  const changed = dir !== ui.dir;
  ui.dir = dir;
  if (changed) loadProjectBar(); // the project bar follows the workspace
  $('project').value = dir;
  if ($('project').value !== dir) {
    const o = document.createElement('option');
    o.value = dir;
    o.textContent = dir.split('/').pop();
    o.title = dir;
    $('project').insertBefore(o, $('project').lastChild);
    $('project').value = dir;
  }
}

$('project').addEventListener('change', async () => {
  let dir = $('project').value;
  if (dir === '__other__') {
    dir = prompt('Absolute path of the project folder on the host:', ui.dir || '');
    if (!dir) {
      $('project').value = ui.dir;
      return;
    }
  }
  setProject(dir);
  newConversation();
  await loadSessions();
});

async function loadSessions() {
  if (!ui.dir) return;
  const dir = ui.dir;
  const sessions = await api('/api/sessions?dir=' + encodeURIComponent(dir));
  if (dir !== ui.dir) return;
  ui.sessions = sessions;
  renderSessions();
}

function timeAgo(ms) {
  const s = (Date.now() - ms) / 1000;
  if (s < 60) return 'just now';
  if (s < 3600) return Math.floor(s / 60) + 'm ago';
  if (s < 86400) return Math.floor(s / 3600) + 'h ago';
  if (s < 86400 * 30) return Math.floor(s / 86400) + 'd ago';
  return new Date(ms).toLocaleDateString();
}

// Tag editor: `draft` is this chat's tags while the dialog is open. Every
// change is saved at once, so closing the dialog any way keeps it.
const tagEd = { session: null, draft: [], quick: [] };
const hasTag = (list, t) => list.some((x) => x.toLowerCase() === t.toLowerCase());

function renderTagEditor() {
  const cur = $('tag-current');
  cur.innerHTML = '';
  if (!tagEd.draft.length) cur.appendChild(el('span', 'muted', 'No tags yet'));
  for (const t of tagEd.draft) {
    const chip = el('button', 'tag on', t + ' ×');
    chip.type = 'button';
    chip.onclick = () => {
      tagEd.draft = tagEd.draft.filter((x) => x !== t);
      renderTagEditor();
      saveTags();
    };
    cur.appendChild(chip);
  }
  const quick = $('tag-quick');
  quick.innerHTML = '';
  for (const t of tagEd.quick) {
    const wrap = el('span', 'tag-q');
    const chip = el('button', 'tag' + (hasTag(tagEd.draft, t) ? ' on' : ''), t);
    chip.type = 'button';
    chip.onclick = () => {
      if (hasTag(tagEd.draft, t)) tagEd.draft = tagEd.draft.filter((x) => x.toLowerCase() !== t.toLowerCase());
      else tagEd.draft.push(t);
      renderTagEditor();
      saveTags();
    };
    const forget = el('button', 'tag-forget', '×');
    forget.type = 'button';
    forget.title = 'Remove from quick tags';
    forget.onclick = async () => {
      tagEd.quick = tagEd.quick.filter((x) => x !== t);
      renderTagEditor();
      api('/api/quicktags', { quick: tagEd.quick }).catch(() => {});
    };
    wrap.append(chip, forget);
    quick.appendChild(wrap);
  }
  if (!tagEd.quick.length) quick.appendChild(el('span', 'muted', 'Tags you use are saved here'));
}

function addDraftTag() {
  const t = $('tag-input').value.trim().replace(/\s+/g, ' ');
  $('tag-input').value = '';
  if (!t || hasTag(tagEd.draft, t)) return;
  tagEd.draft.push(t);
  renderTagEditor();
  saveTags();
}

// Saves run one after another so a quick add-then-remove lands in order.
let tagSaves = Promise.resolve();
function saveTags() {
  const s = tagEd.session;
  const tags = [...tagEd.draft];
  tagSaves = tagSaves.then(async () => {
    try {
      const r = await api('/api/tags', { agent: s.agent, sessionId: s.id, dir: s.dir, tags });
      s.tags = r.tags;
      renderSessions();
      loadProjects();
    } catch (err) {
      alert('Could not save tags: ' + err.message);
    }
  });
}

async function editTags(s) {
  tagEd.session = s;
  tagEd.draft = [...(s.tags || [])];
  tagEd.quick = [];
  renderTagEditor();
  $('tag-dialog').showModal();
  $('tag-input').focus();
  api('/api/quicktags').then((r) => {
    tagEd.quick = r.quick;
    renderTagEditor();
  }).catch(() => {});
}

$('tag-input').addEventListener('keydown', (e) => {
  // Enter adds the typed tag instead of saving the dialog; comma works too.
  if (e.key === 'Enter' || e.key === ',') {
    e.preventDefault();
    addDraftTag();
  }
});

$('tag-form').addEventListener('submit', (e) => {
  e.preventDefault();
  addDraftTag(); // whatever is still in the input counts
  $('tag-dialog').close();
});

// A chip for every tag in use, counted across all workspaces. Picking one
// lists that tag's chats from every workspace, newest first.
function renderTags() {
  const box = $('tags');
  box.innerHTML = '';
  const tagged = ui.projects.flatMap((p) => p.tagged || []);
  const counts = new Map();
  for (const s of tagged) for (const t of s.tags) counts.set(t, (counts.get(t) || 0) + 1);
  // A tag removed from its last chat has no chip left to switch it off.
  if (ui.tagFilter && !counts.has(ui.tagFilter)) ui.tagFilter = null;
  box.classList.toggle('hidden', counts.size === 0);
  if (!counts.size) return;
  const title = el('div', 'sidebar-section-title', 'TAGS');
  title.appendChild(el('span', '', 'All workspaces'));
  const chips = el('div', 'tag-filter');
  for (const [t, n] of [...counts].sort((a, b) => a[0].localeCompare(b[0]))) {
    const chip = el('button', 'tag' + (t === ui.tagFilter ? ' on' : ''), `${t} ${n}`);
    chip.type = 'button';
    chip.setAttribute('aria-pressed', t === ui.tagFilter);
    chip.onclick = () => {
      ui.tagFilter = ui.tagFilter === t ? null : t;
      renderSessions();
    };
    chips.appendChild(chip);
  }
  box.append(title, chips);
  if (!ui.tagFilter) return;
  const list = el('ul', 'sessions');
  const matching = tagged.filter((s) => s.tags.includes(ui.tagFilter))
    .sort((a, b) => (b.updatedAt || 0) - (a.updatedAt || 0));
  for (const s of matching) list.appendChild(sessionRow(s, true));
  box.appendChild(list);
}

// The sidebar lists a workspace's RECENT_COUNT newest chats (the server's
// `recent`); each "Show more" reveals SHOW_MORE_STEP more of them.
const RECENT_COUNT = 3;
const SHOW_MORE_STEP = 5;
// Where each chat is, as the server reads it from the chat's turns
// (lib/stages.mjs); shown first in the row's meta line.
const STAGE_LABELS = { design: 'Design', build: 'Building', test: 'Testing', ship: 'Shipped', ask: 'Q&A' };

function expandWorkspace(dir) {
  if (ui.expandedWorkspace !== dir) ui.shownCount = RECENT_COUNT + SHOW_MORE_STEP;
  ui.expandedWorkspace = dir;
}

// Workspaces folded down to just their heading, kept per browser. Clicking a
// heading steps through recent → all chats → folded → recent.
const foldedWorkspaces = new Set((() => {
  try { return JSON.parse(localStorage.getItem('cw_folded_workspaces')) || []; } catch { return []; }
})());
function setFolded(dir, folded) {
  if (folded) foldedWorkspaces.add(dir);
  else foldedWorkspaces.delete(dir);
  localStorage.setItem('cw_folded_workspaces', JSON.stringify([...foldedWorkspaces]));
}

function renderSessions() {
  const attention = $('attention');
  const workspaces = $('workspaces');
  attention.innerHTML = '';
  workspaces.innerHTML = '';
  const needsAttention = collapseGroups(ui.projects.flatMap((p) => p.attention || []).sort((a, b) =>
    (b.pendingCount > 0) - (a.pendingCount > 0) || (b.updatedAt || 0) - (a.updatedAt || 0)));
  attention.classList.toggle('hidden', !needsAttention.length);
  if (needsAttention.length) {
    attention.appendChild(el('div', 'sidebar-section-title', 'NEEDS ATTENTION'));
    const list = el('ul', 'sessions');
    for (const s of needsAttention) list.appendChild(sessionRow(s, true));
    attention.appendChild(list);
  }
  renderTags();
  for (const p of ui.projects) {
    const section = el('section', 'workspace-group' + (p.chat ? ' chat' : ''));
    const head = el('button', 'workspace-heading' + (p.dir === ui.dir ? ' selected' : ''));
    head.type = 'button';
    head.title = p.dir;
    const name = el('span', 'workspace-name', p.name);
    const counts = [];
    const pending = p.attention.filter((s) => s.pendingCount).length;
    const running = p.attention.filter((s) => s.running && !s.pendingCount).length;
    const unread = p.attention.filter((s) => s.unread && !s.pendingCount && !s.running).length;
    const paused = p.attention.filter((s) => s.resumeAt && !s.pendingCount && !s.running).length;
    const waiting = p.attention.filter((s) => s.waitingFor).length;
    if (pending) counts.push(`${pending} decision${pending === 1 ? '' : 's'}`);
    if (running) counts.push(`${running} working`);
    if (paused) counts.push(`${paused} at a limit`);
    if (waiting) counts.push(`${waiting} waiting`);
    if (unread) counts.push(`${unread} unread`);
    const detail = el('span', 'workspace-detail', counts.join(' · ') || `${p.sessions} conversation${p.sessions === 1 ? '' : 's'}`);
    const folded = foldedWorkspaces.has(p.dir);
    const expanded = !folded && ui.expandedWorkspace === p.dir && ui.dir === p.dir;
    head.setAttribute('aria-expanded', String(!folded));
    head.append(name, detail, el('span', 'workspace-chevron'));
    head.onclick = async () => {
      if (ui.dir !== p.dir) {
        setProject(p.dir);
        newConversation();
        await loadSessions();
      }
      if (foldedWorkspaces.has(p.dir)) {
        setFolded(p.dir, false);
        if (ui.expandedWorkspace === p.dir) ui.expandedWorkspace = null;
      } else if (ui.expandedWorkspace === p.dir) {
        ui.expandedWorkspace = null;
        setFolded(p.dir, true);
      } else expandWorkspace(p.dir);
      renderSessions();
    };
    section.appendChild(head);
    section.classList.toggle('folded', folded);
    if (folded) { workspaces.appendChild(section); continue; }
    const rows = expanded ? collapseGroups(ui.sessions).slice(0, ui.shownCount) : collapseGroups(p.recent);
    const total = expanded ? ui.sessions.length : p.sessions;
    const active = p.dir === ui.dir && ui.sessions.find((s) => (ui.group ? s.group?.id === ui.group.id : s.key === ui.key));
    if (active && !rows.some((s) => s.key === active.key || (active.group && s.group?.id === active.group.id))) rows.push(active);
    const list = el('ul', 'sessions');
    for (const s of rows) list.appendChild(sessionRow(s));
    section.appendChild(list);
    const remaining = total - rows.length;
    const buttons = el('div', 'workspace-more-row');
    if (remaining > 0) {
      const more = el('button', 'workspace-more', remaining > SHOW_MORE_STEP
        ? `Show ${SHOW_MORE_STEP} more · ${remaining} left`
        : `Show ${remaining} more`);
      more.type = 'button';
      more.onclick = async () => {
        if (ui.dir !== p.dir) { setProject(p.dir); newConversation(); await loadSessions(); }
        if (expanded) ui.shownCount += SHOW_MORE_STEP;
        else expandWorkspace(p.dir);
        renderSessions();
      };
      buttons.appendChild(more);
    }
    if (expanded && p.sessions > RECENT_COUNT) {
      const less = el('button', 'workspace-more', 'Show recent only');
      less.type = 'button';
      less.onclick = () => { ui.expandedWorkspace = null; renderSessions(); };
      buttons.appendChild(less);
    }
    if (buttons.childElementCount) section.appendChild(buttons);
    workspaces.appendChild(section);
  }
}

function sessionRow(s, showWorkspace = false) {
    const li = document.createElement('li');
    li.tabIndex = 0;
    li.setAttribute('role', 'button');
    if (s.dir === ui.dir && (ui.group ? s.group?.id === ui.group.id : s.key === ui.key)) li.classList.add('active');
    const t = document.createElement('div');
    t.className = 's-title';
    if (s.pendingCount) {
      const d = el('span', 'dot decision');
      d.title = 'Needs a decision';
      t.appendChild(d);
    } else if (s.running) {
      const d = el('span', 'dot' + (s.elsewhere ? ' elsewhere' : ''));
      d.title = s.elsewhere ? 'Working in another app' : 'Working';
      t.appendChild(d);
    } else if (s.resumeAt) {
      const d = el('span', 'dot paused');
      d.title = `Hit a usage limit; continues ${resumeTime(s.resumeAt)}`;
      t.appendChild(d);
    } else if (s.waitingFor) {
      const d = el('span', 'dot waiting');
      d.title = `Starts once “${s.waitingFor}” finishes`;
      t.appendChild(d);
    } else if (s.unread && (s.key !== ui.key || s.dir !== ui.dir)) {
      // A turn finished here that this browser hasn't seen; opening the chat
      // counts as reading it. The open chat itself is never "unread".
      const d = document.createElement('span');
      d.className = 'dot unread';
      d.title = 'Finished — not read yet';
      t.appendChild(d);
      t.classList.add('unread');
    }
    t.appendChild(document.createTextNode(s.title || 'Untitled'));
    const meta = el('div', 's-meta');
    // A group of agents asked the same thing is one row with every agent's badge.
    for (const a of s.group ? s.group.agents : ui.agents.length > 1 ? [s.agent] : []) meta.appendChild(el('span', 'agent-badge', agentLabel(a)));
    if (STAGE_LABELS[s.stage]) {
      const stage = el('span', `stage stage-${s.stage}`, STAGE_LABELS[s.stage]);
      stage.title = s.stageWhy || '';
      meta.append(stage, ' · ');
    }
    meta.appendChild(document.createTextNode([showWorkspace && ui.projects.find((p) => p.dir === s.dir)?.name,
      s.pendingCount ? 'Needs decision' : s.elsewhere ? 'Working in another app' : s.running ? 'Working' : s.resumeAt ? `Continues ${resumeTime(s.resumeAt)}` : s.waitingFor ? `Waits for “${s.waitingFor}”` : s.unread ? 'Finished · unread' : s.stopped ? 'Stopped mid-turn' : null,
      timeAgo(s.updatedAt), s.branch].filter(Boolean).join(' · ')));
    li.append(t, meta);
    if (s.tags?.length) {
      const row = el('div', 's-tags');
      for (const tag of s.tags) row.appendChild(el('span', 'tag', tag));
      li.appendChild(row);
    }
    if (s.id) {
      const b = el('button', 's-tag-btn', '🏷');
      b.type = 'button';
      b.title = 'Edit tags';
      b.onclick = (e) => {
        e.stopPropagation();
        editTags(s);
      };
      li.appendChild(b);
    }
    // A group's row stands for several chats; each is deleted from its own.
    if (s.id && !s.group && canDelete(s.agent)) {
      const d = el('button', 's-del-btn');
      d.type = 'button';
      d.title = 'Delete chat';
      d.setAttribute('aria-label', `Delete “${s.title || 'Untitled'}”`);
      d.innerHTML = TRASH_ICON;
      d.onclick = (e) => {
        e.stopPropagation();
        openDeleteDialog({ agent: s.agent, sessionId: s.id, key: s.key, dir: s.dir, title: s.title || 'Untitled', running: s.running });
      };
      li.classList.add('deletable');
      li.appendChild(d);
    }
    li.onclick = () => {
      const keyboardFocus = document.activeElement === li;
      setSidebarOpen(false);
      (async () => {
        if (ui.dir !== s.dir) { setProject(s.dir); await loadSessions(); }
        if (s.group) await openGroup(s.group.id);
        else await openConversation(s.agent, s.id || s.key);
        if (keyboardFocus && !mobileSidebar.matches) document.querySelector('.sessions li.active')?.focus();
      })().catch((err) => alert(err.message));
    };
    li.onkeydown = (e) => {
      if (e.target !== li || (e.key !== 'Enter' && e.key !== ' ')) return;
      e.preventDefault();
      li.click();
    };
    return li;
}

$('new-chat').addEventListener('click', () => {
  newConversation();
  setSidebarOpen(false);
  $('input').focus();
});

$('just-ask').addEventListener('click', () => {
  newConversation(true);
  setSidebarOpen(false);
  $('input').focus();
});

// Asks the server which project `text` is about and switches the page to
// it. When no project fits a task that is new work, offers to create one
// under the first project root. Returns false when the task stays in the
// composer: no project fits, the guess or new project was declined, or the
// call failed.
async function routeToProject(text) {
  $('status').textContent = 'Picking a project…';
  let r;
  try {
    r = await api('/api/route', { text });
  } catch (err) {
    $('status').textContent = '';
    alert(`Could not pick a project: ${err.message}\nPick a workspace and send it there.`);
    return false;
  }
  $('status').textContent = '';
  if (!ui.ask || ui.key) return false; // the page moved on meanwhile
  if (!r.dir) {
    const why = r.reason ? ' ' + r.reason : '';
    if (r.newProject) return createProjectFor(r);
    if (!chatProject()) {
      alert(`Could not tell which project this is about.${why}\nPick a workspace and send it there.`);
      return false;
    }
    if (!confirm(`This doesn’t seem to be about a project.${why}\nAsk it as a chat instead?`)) return false;
    await leaveAsk(chatProject().dir);
    $('mode').value = CHAT_MODE;
    return true;
  }
  if (r.confidence === 'low' && !confirm(`Not sure which project this is. Send it to ${r.name}?\n${r.reason}`)) return false;
  await leaveAsk(r.dir);
  upsert({ id: 'route-' + randomId(), kind: 'notice', text: `Sent to ${r.name} (${r.confidence} confidence, ${r.model}): ${r.reason}` });
  return true;
}

// No project fits a Just ask task that is new work: asks for a folder name
// (the router's suggestion filled in), creates the folder under the project
// root and moves the task there. A name already taken or not allowed asks
// again; Cancel keeps the task in the composer.
async function createProjectFor(r) {
  const root = r.root.replace(/^\/(?:Users|home)\/[^/]+(?=\/|$)/, '~');
  let name = r.newProject;
  let problem = '';
  for (;;) {
    const why = r.reason ? `${r.reason}\n` : '';
    name = prompt(`${problem || `No project fits this task. ${why}`}Create a new project for it in ${root}? Folder name:`, name);
    if (name == null || !name.trim()) return false;
    name = name.trim();
    try {
      const made = await api('/api/projects', { name });
      if (!ui.ask || ui.key) return false; // the page moved on meanwhile
      await loadProjects();
      await leaveAsk(made.dir);
      upsert({ id: 'route-' + randomId(), kind: 'notice', text: `Created ${root}/${made.name} for this task (${r.model}): ${r.reason}` });
      return true;
    } catch (err) {
      if (err.status !== 400 && err.status !== 409) {
        alert(`Could not create the project: ${err.message}`);
        return false;
      }
      problem = `${err.message}\n`;
    }
  }
}

// Just ask's message has a workspace now: the page becomes a new chat there,
// with that workspace's modes in the picker.
async function leaveAsk(dir) {
  const changed = dir !== ui.dir;
  setProject(dir);
  ui.ask = false;
  $('just-ask').classList.remove('on');
  $('title').textContent = 'New conversation';
  $('subtitle').textContent = subtitleFor();
  await fillPickers();
  if (changed) await loadSessions();
}

const mobileSidebar = matchMedia('(max-width: 760px)');

function setSidebarOpen(open) {
  open = open && mobileSidebar.matches;
  const hadFocus = $('sidebar').contains(document.activeElement);
  $('sidebar').classList.toggle('open', open);
  $('sidebar-backdrop').classList.toggle('open', open);
  $('toggle-sidebar').setAttribute('aria-expanded', String(open));
  $('toggle-sidebar').setAttribute('aria-label', open ? 'Close conversations' : 'Open conversations');
  $('sidebar').inert = mobileSidebar.matches && !open;
  $('sidebar').setAttribute('aria-hidden', String(mobileSidebar.matches && !open));
  syncMainInert();
  if (open) $('close-sidebar').focus();
  else if (hadFocus && mobileSidebar.matches) $('toggle-sidebar').focus();
}

mobileSidebar.addEventListener('change', () => setSidebarOpen(false));
setSidebarOpen(false);

$('toggle-sidebar').addEventListener('click', () => setSidebarOpen(!$('sidebar').classList.contains('open')));
$('close-sidebar').addEventListener('click', () => setSidebarOpen(false));
$('sidebar-backdrop').addEventListener('click', () => setSidebarOpen(false));
document.addEventListener('keydown', (e) => {
  if (e.key === 'Escape' && $('sidebar').classList.contains('open')) setSidebarOpen(false);
});

// ---------- conversation ----------

// `keepDoc`: the same conversation is being loaded again (after a dropped
// connection), so the document being read stays open.
function resetView({ keepDoc = false } = {}) {
  forgetMoveOffers();
  $('messages').innerHTML = '';
  ui.items.clear();
  ui.els.clear();
  ui.imagePaths.clear();
  ui.docs.clear();
  if (!keepDoc) closeDoc({ keepHash: true });
  ui.mode = null;
  ui.pending = [];
  ui.queue = [];
  ui.tasks = [];
  ui.resume = null;
  ui.after = null;
  ui.context = null;
  renderContext();
  clearTimeout(pendingAnnouncementTimer);
  $('announcement').textContent = '';
  renderPending();
  renderQueue();
  renderTasks();
  renderResume();
  renderWaiting();
}

// With `ask`, the chat has no workspace yet: the first message is routed to
// the project it is about and sent there (see the composer's submit).
function newConversation(ask = false) {
  endPrivateChat();
  ui.key = null;
  ui.sessionId = null;
  ui.running = false;
  ui.draftDirs = [];
  ui.draftAgents = [];
  ui.private = false;
  ui.afterPick = null;
  ui.ask = !!ask;
  leaveGroup();
  $('just-ask').classList.toggle('on', ui.ask);
  renderFolders();
  renderPrivate();
  resetView();
  renderEmptyState();
  $('title').textContent = ui.ask ? 'Just ask' : 'New conversation';
  $('subtitle').textContent = ui.ask ? 'Project picked from your message' : subtitleFor();
  selectAgent(localStorage.getItem('cw_agent'));
  renderAgentPicker();
  setRunning(false);
  renderSessions();
  writeHash();
}

// What a new conversation shows before its first message.
function renderEmptyState() {
  $('messages').innerHTML = '';
  const several = ui.draftAgents.length > 1;
  const empty = el('div', 'empty');
  const mark = el('img', 'empty-mark');
  mark.src = '/agentdeck-icon.png';
  mark.alt = '';
  empty.appendChild(mark);
  empty.appendChild(el('h2', '', ui.ask ? 'What needs doing?' : several ? 'One question, several answers' : ui.private && inChat() ? 'A private chat' : inChat() ? 'What’s on your mind?' : 'What are we building today?'));
  const intro = el('p');
  if (ui.private && inChat() && !several) {
    intro.append('Nothing from earlier chats is ');
    intro.appendChild(el('span', 'empty-project', 'remembered'));
    intro.append(', and nothing from this one is kept. Your instructions and connectors are left out too. It isn’t listed in the sidebar and is deleted when you leave it.');
  } else if (several) {
    const names = ui.draftAgents.map(agentLabel);
    intro.appendChild(el('span', 'empty-project', `${names.slice(0, -1).join(', ')} and ${names.at(-1)}`));
    intro.append(` each answer in their own conversation, side by side. ${inChat() ? 'They chat' : `In ${folderName(ui.dir || '')} they only read`}; follow-ups go to all of them unless you reply to one.`);
    if (ui.private && inChat()) intro.append(' Private: none of them gets memory or your instructions, and all of it is deleted when you leave.');
  } else if (ui.ask) {
    intro.append('Describe the task. A quick model call picks the ');
    intro.appendChild(el('span', 'empty-project', 'project'));
    intro.append(' and the work starts there.');
  } else if (inChat()) {
    intro.append('A conversation in ');
    intro.appendChild(el('span', 'empty-project', 'no project'));
    intro.append('. The agent answers here, can search the web and read files you drop in, and won’t touch your code.');
  } else {
    intro.append('Start a conversation in ');
    intro.appendChild(el('span', 'empty-project', ui.dir?.split('/').pop() || 'this project'));
    intro.append('.');
  }
  empty.appendChild(intro);
  $('messages').appendChild(empty);
}

// `id` is a session id, or the temp key of a conversation that is starting.
async function openConversation(agent, id) {
  stopVoice({ keep: true });
  voiceNote('');
  endPrivateChat();
  ui.private = false;
  const dir = ui.dir;
  const temp = id.startsWith('new-');
  const again = !ui.group && ui.key === (temp ? id : `${agent}:${id}`);
  ui.key = temp ? id : `${agent}:${id}`;
  ui.sessionId = temp ? null : id;
  ui.settings = null;
  ui.ask = false;
  ui.draftAgents = [];
  ui.afterPick = null;
  leaveGroup();
  $('just-ask').classList.remove('on');
  renderFolders();
  const key = ui.key;
  resetView({ keepDoc: again });
  selectAgent(agent);
  renderAgentPicker();
  renderPrivate();
  writeHash();
  renderSessions();
  const s = ui.sessions.find((x) => x.key === key);
  $('title').textContent = s?.title || 'Conversation';
  $('subtitle').textContent = subtitleFor();

  const data = await api(`/api/sessions/${agent}/${encodeURIComponent(id)}?dir=${encodeURIComponent(dir)}`);
  if (ui.key !== key || ui.dir !== dir) return;
  if (s?.unread) {
    s.unread = false; // the GET above marked the chat read on the server
    renderSessions();
  }
  // Chats the server knows nothing about show the agent's defaults.
  ui.settings = data.settings || { model: null, effort: null, mode: null, dirs: [] };
  fillPickers();
  renderFolders();
  updateForkable();
  ui.context = data.context || null;
  renderContext();
  for (const item of data.items) upsert(item);
  if (data.live) {
    for (const item of data.live.items) upsert(item);
    applyStatus(data.live);
  } else {
    setRunning(false);
  }
  scrollToBottom(true);
}

// ---------- rendering ----------

// A bare URL runs until whitespace in GFM, so in Chinese text, where nothing
// separates it from the next words, the link swallowed them:
// "https://a.com/x，然后看" linked all of "x，然后看". URLs now end at the first
// CJK character or full-width punctuation mark.
const URL_STOP = /[\u2014\u2018-\u201f\u2026\u2e80-\u9fff\uac00-\ud7af\uf900-\ufaff\ufe30-\ufe4f\uff00-\uffef]/;
marked.use({
  tokenizer: {
    url(src) {
      const cut = /^[^\s<]*/.exec(src)[0].search(URL_STOP);
      if (cut <= 0) return false;
      return marked.Tokenizer.prototype.url.call(this, src.slice(0, cut));
    },
  },
});

function md(text) {
  return DOMPurify.sanitize(marked.parse(text || '', { breaks: false, gfm: true }));
}

// Markdown images, videos and audio that point at files on the host (an absolute
// path, a file:// URL or a path relative to the project) can't load in another
// device's browser, so they're fetched through the server instead. Links to
// files on the host download them the same way. This runs before DOMPurify's
// URL check, which would drop file:// URLs.
function hostPath(src) {
  if (/^(https?:|data:|blob:|\/api\/|#)/i.test(src)) return null;
  if (/^file:\/\//i.test(src)) {
    try {
      return decodeURIComponent(new URL(src).pathname);
    } catch {
      return null;
    }
  }
  if (/^[a-z][\w+.-]*:/i.test(src)) return null;
  if (src.startsWith('/') || src.startsWith('~/')) return src;
  const base = mdBase || ui.dir;
  return base ? base + '/' + src.replace(/^\.\//, '') : null;
}

// Paths in a document shown in the reading panel are relative to its folder,
// not the project's; md() sees this while it renders one.
let mdBase = null;

function hostFile(src) {
  const file = hostPath(src);
  return file ? '/api/file?path=' + encodeURIComponent(file) : src;
}

const downloadUrl = (file) => '/api/file?download=1&path=' + encodeURIComponent(file);

// Images a reply links to or attaches open in the image viewer rather than
// downloading, which on a phone means leaving the chat to find the file.
const IMAGE_FILE = /\.(?:png|jpe?g|gif|webp|svg|avif|bmp)$/i;
function viewInstead(a, file) {
  a.addEventListener('click', (e) => {
    if (!a.hasAttribute('href') || e.metaKey || e.ctrlKey || e.shiftKey) return;
    e.preventDefault();
    openImage(hostFile(file));
  });
}

DOMPurify.addHook('uponSanitizeAttribute', (node, data) => {
  if (/^(IMG|VIDEO|AUDIO|SOURCE)$/.test(node.nodeName) && data.attrName === 'src') data.attrValue = hostFile(data.attrValue.trim());
  if (node.nodeName === 'A' && data.attrName === 'href') {
    // [report](out/report.pdf#page=2): the file, not the anchor in it.
    const file = hostPath(data.attrValue.trim().replace(/#.*$/, ''));
    if (file) {
      data.attrValue = downloadUrl(file);
      node.setAttribute('download', '');
    }
  }
});

// Files a reply attaches: a fenced `attach` block, one path per line
// (lib/attachments.mjs). Each becomes a card that downloads the file. The
// size is asked for once the reply is complete, not on every streamed frame.
const ATTACH_MAX = 20;

function formatBytes(n) {
  if (n < 1024) return `${n} B`;
  const units = ['KB', 'MB', 'GB', 'TB'];
  let v = n / 1024;
  let i = 0;
  while (v >= 1024 && i < units.length - 1) v /= 1024, i++;
  return `${v < 10 ? v.toFixed(1) : Math.round(v)} ${units[i]}`;
}

// Where an attached file is, short: from the project's folder name when it's
// in the project, otherwise with the home folder as ~.
function shortFolder(p) {
  if (ui.dir && (p === ui.dir || p.startsWith(ui.dir + '/'))) return ui.dir.split('/').pop() + p.slice(ui.dir.length);
  return p.replace(/^\/(?:Users|home)\/[^/]+(?=\/|$)/, '~');
}

function attachmentCard(raw, streaming) {
  const file = hostPath(raw.replace(/^["'`]|["'`]$/g, ''));
  if (!file) return null;
  const name = file.split('/').pop() || file;
  const folder = file.slice(0, file.length - name.length - 1) || '/';
  const ext = /\.([\w-]{1,8})$/.exec(name)?.[1];
  const a = el('a', 'reply-file');
  a.href = downloadUrl(file);
  a.setAttribute('download', name);
  a.title = file;
  const body = el('span', 'reply-file-body');
  const meta = el('span', 'reply-file-meta');
  if (ext) meta.append(el('span', 'reply-file-ext', ext.toUpperCase()), ' · ');
  const size = el('span', 'reply-file-size', '…');
  meta.append(size, ' · ', shortFolder(folder));
  body.append(el('span', 'reply-file-name', name), meta);
  const image = IMAGE_FILE.test(name);
  const doc = DOC_FILE.test(name);
  a.append(body, el('span', 'reply-file-action', image ? 'View' : doc ? 'Open' : 'Download'));
  if (image) viewInstead(a, file);
  if (doc) readInstead(a, file);
  if (!streaming) {
    fetch(a.href, { method: 'HEAD' })
      .then((r) => {
        if (!r.ok) throw new Error();
        size.textContent = formatBytes(Number(r.headers.get('content-length')) || 0);
      })
      .catch(() => {
        a.classList.add('missing');
        a.removeAttribute('href');
        a.removeAttribute('download');
        a.setAttribute('aria-disabled', 'true');
        size.textContent = 'not on the host';
        a.lastChild.textContent = 'Unavailable';
      });
  }
  return a;
}

function addAttachments(root, streaming) {
  for (const code of root.querySelectorAll('pre > code.language-attach')) {
    const list = el('div', 'reply-files');
    const paths = [...new Set(code.textContent.split('\n').map((l) => l.trim()).filter(Boolean))].slice(0, ATTACH_MAX);
    for (const p of paths) {
      const card = attachmentCard(p, streaming);
      if (!card) continue;
      // Attached videos and audio play right here, with the card under the
      // player still there to download the file. Not while the reply is
      // streaming, or the player would be rebuilt every frame.
      const src = hostFile(new URL(card.href, location.href).searchParams.get('path') || '');
      const kind = mediaKind(src);
      if (kind !== 'image' && !streaming) {
        const media = el('div', 'reply-media');
        media.append(playerEl(kind, src, (pl) => pl.remove()), card);
        list.appendChild(media);
      } else list.appendChild(card);
    }
    if (list.children.length) code.parentElement.replaceWith(list);
  }
}

// ---------- reading panel ----------

// Documents an agent writes, edits or attaches (Markdown, plain text) open in
// a panel beside the chat instead of downloading: a column on wide screens, a
// sheet over the chat on narrow ones. Markdown shows formatted, with its
// source a tap away. When the agent writes the open document again, the panel
// shows the new version where the reader was.
const DOC_FILE = /\.(?:md|markdown|mdown|mdx|txt|text|rst|adoc|asciidoc|org)$/i;
const MARKDOWN_FILE = /\.(?:md|markdown|mdown|mdx)$/i;
const WRITE_TOOL = /write|edit|patch|replace|create|notebook/i;

// Documents a tool call wrote or edited, as absolute paths on the host.
function writtenDocs(item) {
  if (!WRITE_TOOL.test(item.name || '') || /^read/i.test(item.name || '')) return [];
  return (item.files || []).filter((f) => DOC_FILE.test(f)).map(hostPath).filter(Boolean);
}

function noteDoc(path) {
  ui.docs.set(path, true);
  if (docPanel.path) renderDocSwitch();
}

function readInstead(a, file) {
  noteDoc(file);
  a.addEventListener('click', (e) => {
    if (!a.hasAttribute('href') || e.metaKey || e.ctrlKey || e.shiftKey || e.altKey) return;
    e.preventDefault();
    openDoc(file, a);
  });
}

function openDoc(path, opener) {
  const same = docPanel.path === path;
  docPanel.path = path;
  if (opener) docPanel.opener = opener;
  noteDoc(path);
  setDocOpen(true);
  writeHash();
  if (!same) {
    docPanel.text = null;
    docPanel.view = 'preview';
    loadDoc();
  } else refreshDoc(); // it may have changed since it was opened
  $('doc-body').focus({ preventScroll: true });
}

function closeDoc({ keepHash = false } = {}) {
  if (!docPanel.path) return;
  const back = docPanel.opener;
  const hadFocus = $('doc-panel').contains(document.activeElement);
  Object.assign(docPanel, { path: null, text: null, opener: null });
  docPanel.seq++;
  setDocOpen(false);
  if (!keepHash) writeHash();
  if (hadFocus) (back?.isConnected ? back : $('input')).focus({ preventScroll: true });
}

function setDocOpen(open) {
  const panel = $('doc-panel');
  panel.classList.toggle('open', open);
  panel.inert = !open;
  panel.setAttribute('aria-hidden', String(!open));
  syncMainInert();
}

// The chat can't be used under the open sidebar on a phone, nor under the
// reading panel when it lies over the chat.
function syncMainInert() {
  document.querySelector('.main').inert = $('sidebar').classList.contains('open') || (!!docPanel.path && narrowDoc.matches);
}

narrowDoc.addEventListener('change', () => setDocOpen(!!docPanel.path));

async function loadDoc({ live = false } = {}) {
  const path = docPanel.path;
  const seq = ++docPanel.seq;
  renderDocHead();
  // A loading line only if it takes a moment; a live refresh keeps the old
  // version up until the new one is in.
  const slow = live ? 0 : setTimeout(() => seq === docPanel.seq && showDocMessage('Loading…'), 200);
  let data;
  try {
    data = await api('/api/doc?path=' + encodeURIComponent(path));
  } catch (err) {
    clearTimeout(slow);
    if (seq !== docPanel.seq || err.message === 'not approved') return;
    if (live && docPanel.text != null) return; // keep what's shown; the next write tries again
    docPanel.text = null;
    renderDocHead();
    showDocMessage(err.message || 'Couldn’t open this document.', err.status === 413 || err.status === 415);
    return;
  }
  clearTimeout(slow);
  if (seq !== docPanel.seq) return;
  const changed = docPanel.text !== data.text;
  Object.assign(docPanel, { text: data.text, mtime: data.mtime });
  if (live && changed) docPanel.fresh = Date.now();
  renderDocHead();
  if (changed || !live) renderDocBody();
}

// Several writes in a row (or a reloaded history) fetch the document once.
let docRefresh = 0;
function refreshDoc() {
  clearTimeout(docRefresh);
  docRefresh = setTimeout(() => docPanel.path && loadDoc({ live: true }), 150);
}

function renderDocHead() {
  const path = docPanel.path;
  if (!path) return;
  const name = path.split('/').pop() || path;
  $('doc-name').textContent = name;
  $('doc-name').title = path;
  const folder = path.slice(0, path.length - name.length - 1) || '/';
  const when = docPanel.text != null && docPanel.mtime ? clockLabel(docPanel.mtime) : '';
  $('doc-folder').textContent = shortFolder(folder) + (when ? ` · ${when}` : '');
  const fresh = Date.now() - docPanel.fresh < 4000;
  $('doc-updated').textContent = fresh ? 'Updated' : '';
  if (fresh) setTimeout(() => Date.now() - docPanel.fresh >= 4000 && ($('doc-updated').textContent = ''), 4100);
  $('doc-download').href = downloadUrl(path);
  $('doc-download').setAttribute('download', name);
  const markdown = MARKDOWN_FILE.test(name) && docPanel.text != null;
  $('doc-view').classList.toggle('hidden', !markdown);
  for (const b of $('doc-view').querySelectorAll('button')) b.setAttribute('aria-pressed', String(b.dataset.view === docPanel.view));
  renderDocSwitch();
}

// With more than one document in the chat, a picker switches between them.
function renderDocSwitch() {
  const sel = $('doc-switch');
  const paths = [...ui.docs.keys()];
  if (docPanel.path && !ui.docs.has(docPanel.path)) paths.push(docPanel.path);
  sel.classList.toggle('hidden', paths.length < 2);
  if (paths.length < 2) return;
  const names = paths.map((p) => p.split('/').pop());
  sel.replaceChildren(...paths.map((p, i) => {
    // Two files with one name are told apart by their folder.
    const dup = names.indexOf(names[i]) !== names.lastIndexOf(names[i]);
    return Object.assign(document.createElement('option'), { value: p, textContent: dup ? shortFolder(p) : names[i] });
  }));
  sel.value = docPanel.path;
}

function showDocMessage(text, download = false) {
  const box = el('div', 'doc-message');
  box.append(el('p', '', text));
  if (download && docPanel.path) {
    const a = el('a', 'doc-message-download', 'Download it');
    a.href = downloadUrl(docPanel.path);
    a.setAttribute('download', '');
    box.append(a);
  }
  $('doc-body').replaceChildren(box);
}

function renderDocBody() {
  const body = $('doc-body');
  const text = docPanel.text;
  if (text == null) return;
  const top = body.scrollTop;
  if (!text.trim()) {
    showDocMessage('This document is empty.');
    return;
  }
  const markdown = MARKDOWN_FILE.test(docPanel.path) && docPanel.view === 'preview';
  if (markdown) {
    const page = el('article', 'doc-page');
    mdBase = docPanel.path.slice(0, docPanel.path.lastIndexOf('/')) || '/';
    try {
      // Front matter shows as a block of its own, not as a stray heading.
      page.innerHTML = md(text.replace(/^---\n[\s\S]*?\n---\n/, (m) => '```yaml\n' + m.slice(4, -4) + '\n```\n'));
    } finally {
      mdBase = null;
    }
    for (const img of page.querySelectorAll('img')) {
      if (!img.closest('a')) img.addEventListener('click', () => openImage(img.src));
    }
    body.replaceChildren(page);
  } else {
    const pre = el('pre', 'doc-source');
    pre.textContent = text;
    body.replaceChildren(pre);
  }
  body.scrollTop = top;
}

// Links in a document: another document opens here, a picture in the viewer.
$('doc-body').addEventListener('click', (e) => {
  const a = e.target.closest('a[download]');
  if (!a || e.metaKey || e.ctrlKey || e.shiftKey || e.altKey) return;
  const file = new URL(a.href, location.href).searchParams.get('path') || '';
  if (DOC_FILE.test(file)) {
    e.preventDefault();
    openDoc(file);
  } else if (IMAGE_FILE.test(file)) {
    e.preventDefault();
    openImage(hostFile(file));
  }
});
$('doc-close').addEventListener('click', () => closeDoc());
$('doc-switch').addEventListener('change', (e) => openDoc(e.target.value));
$('doc-view').addEventListener('click', (e) => {
  const b = e.target.closest('button[data-view]');
  if (!b || b.dataset.view === docPanel.view) return;
  docPanel.view = b.dataset.view;
  $('doc-body').scrollTop = 0;
  renderDocHead();
  renderDocBody();
});
$('doc-panel').addEventListener('keydown', (e) => {
  if (e.key === 'Escape' && !e.defaultPrevented) {
    e.preventDefault();
    closeDoc();
  }
});
setDocOpen(false);

// Links in replies open in a new tab so the chat stays put. In-page anchors
// (#...) keep their normal behaviour.
DOMPurify.addHook('afterSanitizeAttributes', (node) => {
  if (node.nodeName !== 'A' || !node.hasAttribute('href') || node.getAttribute('href').startsWith('#')) return;
  node.setAttribute('target', '_blank');
  node.setAttribute('rel', 'noopener noreferrer');
});

// Image, video and audio files a reply mentions by name, e.g.
// `web-1-entry.png`, /tmp/shots/demo.mp4 or out/narration.mp3, get thumbnails
// or players under the paragraph or list item that mentions them. Bare names
// are matched against paths the agent's tools used earlier in the chat; paths
// with a folder are taken relative to the project.
const MEDIA_EXT = '(?:png|jpe?g|gif|webp|svg|avif|bmp|mp4|m4v|mov|webm|mp3|m4a|aac|wav|ogg|oga|opus|flac)';
const ABSOLUTE_IMAGE = new RegExp(`~?/[^\\s"'\`<>()[\\]{}|;,\\\\]*\\.${MEDIA_EXT}\\b`, 'gi');
const MENTIONED_IMAGE = new RegExp(`(?:~/|\\.{0,2}/)?[\\w.@+-]+(?:/[\\w.@+-]+)*\\.${MEDIA_EXT}\\b`, 'gi');
const VIDEO_FILE = /\.(?:mp4|m4v|mov|webm)$/i;
const AUDIO_FILE = /\.(?:mp3|m4a|aac|wav|ogg|oga|opus|flac)$/i;
const MAX_MENTIONED = 24;

function rememberImagePaths(item) {
  if (item.kind !== 'tool') return;
  for (const m of (item.detail || '').matchAll(ABSOLUTE_IMAGE)) ui.imagePaths.add(m[0]);
}

function resolveMention(name) {
  if (name.startsWith('/') || name.startsWith('~/')) return name;
  const rel = name.replace(/^\.\//, '');
  for (const known of ui.imagePaths) if (known.endsWith('/' + rel)) return known;
  return rel.includes('/') && ui.dir ? ui.dir + '/' + rel : null;
}

function addMentionedImages(root) {
  const seen = new Set([...root.querySelectorAll('img, video, audio')].map((m) => m.getAttribute('src')));
  const byBlock = new Map();
  const walker = document.createTreeWalker(root, NodeFilter.SHOW_TEXT);
  for (let node; (node = walker.nextNode()); ) {
    if (node.parentElement.closest('pre, a')) continue;
    for (const m of node.data.matchAll(MENTIONED_IMAGE)) {
      const file = resolveMention(m[0]);
      const src = file && '/api/file?path=' + encodeURIComponent(file);
      if (!src || seen.has(src) || seen.size >= MAX_MENTIONED) continue;
      seen.add(src);
      const block = node.parentElement.closest('li, p, td, th, h1, h2, h3, h4, h5, h6, blockquote') || root;
      if (!byBlock.has(block)) byBlock.set(block, []);
      byBlock.get(block).push(src);
    }
  }
  for (const [block, images] of byBlock) {
    const row = imageRow(images, { quiet: true });
    row.classList.add('mentioned');
    if (block === root || block.matches('li, td, th, blockquote')) block.appendChild(row);
    else block.after(row);
  }
}

// Videos and audio a reply links to, on the host ([demo](out/demo.mp4)) or
// on the web (https://…/clip.webm), get a player under the paragraph or list
// item with the link, so they play in the chat instead of downloading. The
// link itself still downloads or opens the file.
function addLinkedPlayers(root) {
  const seen = new Set([...root.querySelectorAll('video, audio')].map((m) => m.getAttribute('src')));
  for (const a of root.querySelectorAll('a[href]:not(.reply-file)')) {
    const u = new URL(a.href, location.href);
    let src;
    if (u.origin === location.origin && u.pathname === '/api/file') src = hostFile(u.searchParams.get('path') || '');
    else if (/^https?:$/.test(u.protocol) && u.origin !== location.origin) src = u.href;
    const kind = src && mediaKind(src);
    if (!kind || kind === 'image' || seen.has(src) || seen.size >= MAX_MENTIONED) continue;
    seen.add(src);
    const row = el('div', 'msg-images mentioned');
    row.appendChild(playerEl(kind, src, () => row.remove()));
    const block = a.closest('li, p, td, th, h1, h2, h3, h4, h5, h6, blockquote') || root;
    if (block === root || block.matches('li, td, th, blockquote')) block.appendChild(row);
    else block.after(row);
  }
}

// Shell code blocks in a reply (```bash, ```sh, ```console, …) get a Run
// button. A console block's commands are its `$ ` lines; the rest is output.
const SHELL_BLOCK = /\blanguage-(?:bash|sh|zsh|shell|console|shellsession|terminal)\b/;

function shellCommand(text) {
  const lines = text.replace(/\n$/, '').split('\n');
  const prompted = lines.filter((l) => /^\$ /.test(l));
  return (prompted.length ? prompted.map((l) => l.slice(2)) : lines).join('\n').trim();
}

function addRunButtons(root) {
  for (const code of root.querySelectorAll('pre > code')) {
    if (!SHELL_BLOCK.test(code.className)) continue;
    const command = shellCommand(code.textContent);
    if (!command) continue;
    const pre = code.parentElement;
    const wrap = el('div', 'code-block');
    pre.replaceWith(wrap);
    const b = el('button', 'code-run', 'Run');
    b.type = 'button';
    b.title = 'Run this on the host, in the chat\'s folder';
    b.onclick = () => runSnippet(b, command);
    wrap.append(pre, b);
  }
}

// A shell block that plays a file on the host (`afplay take.wav`,
// `open out/demo.mp4`) gets a player under it, so the file plays on the
// device reading the chat; Run would play it out of the host's speakers.
// Relative paths are taken from the chat's folder, where Run would run them.
const PLAY_COMMAND = /^(?:afplay|ffplay|play|mpv|vlc|iina|mplayer|open|qlmanage)$/;

function addCommandPlayers(root) {
  const seen = new Set([...root.querySelectorAll('video, audio')].map((m) => m.getAttribute('src')));
  for (const code of root.querySelectorAll('pre > code')) {
    if (!SHELL_BLOCK.test(code.className)) continue;
    const srcs = [];
    for (const part of shellCommand(code.textContent).split(/\n|&&|\|\||;|\|/)) {
      const words = (part.match(/"[^"]*"|'[^']*'|\S+/g) || []).map((w) => w.replace(/^(["'])(.*)\1$/, '$2'));
      if (!PLAY_COMMAND.test(words[0] || '')) continue;
      for (const w of words.slice(1)) {
        if (/[*?<>$]/.test(w) || !(VIDEO_FILE.test(w) || AUDIO_FILE.test(w))) continue;
        const file = hostPath(w);
        const src = file && hostFile(file);
        if (!src || seen.has(src) || seen.size >= MAX_MENTIONED) continue;
        seen.add(src);
        srcs.push(src);
      }
    }
    if (!srcs.length) continue;
    const row = imageRow(srcs, { quiet: true });
    row.classList.add('mentioned');
    const pre = code.parentElement;
    (pre.closest('.code-block') || pre).after(row);
  }
}

// Asks first, since a reply can say anything, then runs it like a quick
// action and shows what it printed in a card above the composer.
async function runSnippet(button, command) {
  const dir = ui.dir;
  if (!dir) return alert('Pick a workspace first; the command runs in its folder.');
  if (!confirm(`Run this in ${dir}?\n\n${command}`)) return;
  button.disabled = true;
  button.textContent = 'Running…';
  const first = command.split('\n')[0];
  const label = first.length > 48 ? first.slice(0, 47) + '…' : first;
  const card = { id: 'run:' + command, kicker: 'COMMAND', label };
  try {
    const r = await api('/api/run', { command, dir });
    const outcome = r.timedOut ? 'stopped after 60 s' : r.code === 0 ? 'done' : `failed (exit ${r.code})`;
    resultCard({ ...card, title: `${label} · ${outcome} · ${(r.ms / 1000).toFixed(1)} s`,
      output: r.output, failed: r.code !== 0 });
  } catch (err) {
    if (err.message !== 'not approved') resultCard({ ...card, title: `${label} · not run`, output: err.message, failed: true });
  } finally {
    button.disabled = false;
    button.textContent = 'Run';
  }
}

function el(tag, cls, text) {
  const e = document.createElement(tag);
  if (cls) e.className = cls;
  if (text !== undefined) e.textContent = text;
  return e;
}

function nearBottom() {
  const m = $('messages');
  return m.scrollHeight - m.scrollTop - m.clientHeight < 120;
}
function scrollToBottom(force) {
  const m = $('messages');
  if (force || nearBottom()) m.scrollTop = m.scrollHeight;
}

function append(node) {
  const stick = nearBottom();
  $('messages').querySelector('.empty')?.remove();
  $('messages').appendChild(node);
  if (stick) scrollToBottom(true);
}

// Shows an image full size over the chat, in this page. "Open original"
// still opens it in a new tab; data URLs can't be opened as a top-level
// page, so those go through a blob URL.
let viewerBlob = '';
function openImage(src) {
  const dlg = $('image-viewer');
  $('image-viewer-img').src = src;
  const link = $('image-viewer-open');
  link.href = src.startsWith('data:') ? '#' : src;
  link.onclick = src.startsWith('data:')
    ? async (e) => {
        e.preventDefault();
        const tab = window.open('', '_blank');
        if (!viewerBlob) viewerBlob = URL.createObjectURL(await (await fetch(src)).blob());
        if (tab) tab.location.href = viewerBlob;
      }
    : null;
  if (!dlg.open) dlg.showModal();
  $('image-viewer-close').focus();
}
$('image-viewer-close').addEventListener('click', () => $('image-viewer').close());
// A click anywhere but the bar (backdrop or the image itself) closes it.
$('image-viewer').addEventListener('click', (e) => {
  if (!e.target.closest('.image-viewer-bar')) $('image-viewer').close();
});
$('image-viewer').addEventListener('close', () => {
  $('image-viewer-img').removeAttribute('src');
  if (viewerBlob) URL.revokeObjectURL(viewerBlob);
  viewerBlob = '';
});

// 'video', 'audio' or 'image' for a src, judged by its file extension (for
// /api/file URLs, the extension of the host path).
function mediaKind(src) {
  if (src.startsWith('data:')) return /^data:(video|audio)\//.exec(src)?.[1] || 'image';
  try {
    const u = new URL(src, location.href);
    const file = u.pathname === '/api/file' ? u.searchParams.get('path') || '' : u.pathname;
    return VIDEO_FILE.test(file) ? 'video' : AUDIO_FILE.test(file) ? 'audio' : 'image';
  } catch {
    return 'image';
  }
}

const MEDIA_LABEL = { video: 'Video', audio: 'Audio', image: 'Image' };

// An inline video or audio player. `onMissing` runs if the file can't be
// loaded.
function playerEl(kind, src, onMissing) {
  const p = el(kind);
  p.src = src;
  p.controls = true;
  p.preload = 'metadata';
  if (kind === 'video') p.playsInline = true;
  p.addEventListener('error', () => onMissing?.(p));
  return p;
}

// Image thumbnails and video and audio players; click an image to open it
// full size. `quiet` drops files that fail to load instead of saying so
// (guessed paths may not exist).
function imageRow(images, { quiet = false } = {}) {
  const row = el('div', 'msg-images');
  const missing = (node, what) => {
    if (!quiet) return node.replaceWith(el('span', 'img-missing', `${what} not available`));
    node.remove();
    if (!row.children.length) row.remove();
  };
  for (const src of images) {
    const kind = mediaKind(src);
    if (kind !== 'image') {
      row.appendChild(playerEl(kind, src, (p) => missing(p, MEDIA_LABEL[kind])));
      continue;
    }
    const img = el('img');
    img.src = src;
    img.alt = '';
    img.addEventListener('click', () => openImage(src));
    img.addEventListener('error', () => missing(img, 'Image'));
    row.appendChild(img);
  }
  return row;
}

// Branches the conversation: the server copies it up to the end of this
// exchange into a new session of the same agent, which then opens. The copy
// is one of the agent's own sessions, so it continues in a terminal too.
async function forkFrom(itemId, button) {
  if (!ui.sessionId || ui.running) return;
  const agent = ui.agent;
  const from = $('title').textContent;
  const users = [...ui.items.values()].filter((i) => i.kind === 'user');
  const last = users[users.length - 1]?.id === itemId;
  button.disabled = true;
  try {
    const forked = await api('/api/fork', { agent, sessionId: ui.sessionId, dir: ui.dir, itemId });
    await loadProjects();
    await loadSessions();
    await openConversation(forked.agent, forked.sessionId);
    // Agents that can't fork at a point copy the whole conversation; say so
    // unless the fork was from the last message anyway.
    const whole = forked.whole && !last ? ` ${agentLabel(agent)} copies a whole conversation, so this one has every message.` : '';
    upsert({ id: 'fork-' + randomId(), kind: 'notice', text: `Forked from ${from}.${whole}` });
    scrollToBottom(true);
  } catch (err) {
    alert(err.message);
  } finally {
    button.disabled = false;
  }
}

// Whether the open chat can be forked right now: it has to be a session the
// agent has stored (not one still starting), the agent has to support it, and
// a running turn's transcript is incomplete. Drives the fork controls' CSS.
async function updateForkable() {
  // Moving has the same conditions, minus the agent's options.
  $('move-chat').classList.toggle('hidden', !(ui.sessionId && !ui.running && !ui.isPrivate && ui.agents.find((a) => a.id === ui.agent)?.move));
  // A private chat is deleted by ending it; a group, from each member's own chat.
  $('delete-chat').classList.toggle('hidden', !(ui.sessionId && !ui.isPrivate && !ui.group && canDelete(ui.agent)));
  const agent = ui.agent;
  const o = agent ? await loadOptions(agent).catch(() => null) : null;
  if (ui.agent !== agent) return;
  $('messages').classList.toggle('can-fork', !!(o?.fork && ui.sessionId && !ui.running && !ui.isPrivate));
}

// ---------- deleting a chat ----------

// Deleting removes a chat from its agent's own store for good, so other apps
// stop listing it too. Only the dialog's Delete button sends the request.
const deleter = { chat: null, deleting: null };
const TRASH_ICON = '<svg viewBox="0 0 24 24" width="15" height="15" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M4 7h16M10 11v6M14 11v6M6 7l1 12a2 2 0 0 0 2 2h6a2 2 0 0 0 2-2l1-12M9 7V4h6v3"/></svg>';
const DELETE_HOW = {
  claude: 'Its transcript is removed from Claude Code too, so Claude Code’s own resume list won’t show it.',
  codex: 'Codex archives it and its transcript file is removed, so the Codex app won’t list it.',
  opencode: 'It is deleted from opencode’s own store too.',
  gemini: 'Its conversation is removed from Antigravity CLI too.',
};

const canDelete = (agent) => !!ui.agents.find((a) => a.id === agent)?.delete;

// `chat`: { agent, sessionId, key, dir, title, running }
function openDeleteDialog(chat) {
  deleter.chat = chat;
  $('delete-what').replaceChildren(el('strong', '', chat.title), ` · ${agentLabel(chat.agent)}`);
  $('delete-how').textContent = [
    DELETE_HOW[chat.agent] || `It is removed from ${agentLabel(chat.agent)}’s own history too.`,
    chat.running ? 'It’s working now; deleting stops it first.' : '',
    'This can’t be undone.',
  ].filter(Boolean).join(' ');
  $('delete-error').textContent = '';
  $('delete-submit').disabled = false;
  $('delete-submit').textContent = 'Delete chat';
  $('delete-dialog').showModal();
  $('delete-cancel').focus(); // the safe choice is the default
}

$('delete-chat').addEventListener('click', () => {
  if (!ui.sessionId) return;
  openDeleteDialog({ agent: ui.agent, sessionId: ui.sessionId, key: ui.key, dir: ui.dir, title: $('title').textContent || 'Untitled', running: ui.running });
});
$('delete-cancel').addEventListener('click', () => $('delete-dialog').close());

$('delete-form').addEventListener('submit', async (e) => {
  e.preventDefault();
  const c = deleter.chat;
  if (!c || deleter.deleting) return;
  $('delete-submit').disabled = true;
  $('delete-submit').textContent = 'Deleting…';
  $('delete-error').textContent = '';
  deleter.deleting = `${c.agent}:${c.sessionId}`; // its chat_deleted event is for other pages
  try {
    await api('/api/delete', { agent: c.agent, sessionId: c.sessionId, dir: c.dir, confirmed: true });
    $('delete-dialog').close();
    leaveDeleted(c, 'Deleted');
  } catch (err) {
    $('delete-error').textContent = err.message;
    $('delete-submit').disabled = false;
    $('delete-submit').textContent = 'Delete chat';
  } finally {
    deleter.deleting = null;
  }
});

// A chat was deleted, here or on another device: if it is open, the page
// goes to a new conversation and says so. The sidebar refreshes on the
// server's sessions_changed.
function leaveDeleted(chat, verb) {
  if (ui.group || ui.agent !== chat.agent || ui.sessionId !== chat.sessionId) return;
  newConversation();
  upsert({ id: 'deleted-' + randomId(), kind: 'notice', text: `${verb} “${chat.title}”.` });
}

// ---------- moving a chat ----------

// Moving a chat to another workspace: the dialog shows exactly what moves
// where, and only its Move button sends the request, so a chat never moves
// without the user agreeing to it. `suggested` preselects a folder (a
// project the chat just made).
const mover = { chat: null };

function openMoveDialog(suggested) {
  if (!ui.sessionId || ui.running) return;
  mover.chat = { agent: ui.agent, sessionId: ui.sessionId, key: ui.key, dir: ui.dir, title: $('title').textContent };
  const projects = ui.projects.filter((p) => p.dir !== ui.dir);
  const options = [['', 'Pick a workspace…'], ...projects.map((p) => [p.dir, p.inRoot || p.chat ? p.name : p.dir]), ['__other__', 'Other folder…']];
  if (suggested && !projects.some((p) => p.dir === suggested)) options.splice(1, 0, [suggested, suggested]);
  fillSelect($('move-to'), options, suggested || '');
  $('move-error').textContent = '';
  renderMoveConfirm();
  $('move-dialog').showModal();
  $('move-to').focus();
}

function renderMoveConfirm() {
  const to = $('move-to').value;
  const ready = !!to && to !== '__other__';
  $('move-submit').disabled = !ready;
  $('move-confirm').classList.toggle('hidden', !ready);
  if (!ready) return;
  const c = mover.chat;
  $('move-confirm').replaceChildren(
    'Move ', el('strong', '', c.title), ` (${agentLabel(c.agent)}) from `, el('code', '', c.dir), ' to ', el('code', '', to), '?',
  );
}

$('move-to').addEventListener('change', () => {
  if ($('move-to').value === '__other__') {
    const d = prompt('Absolute path of the folder on the host:', '')?.trim().replace(/(.)\/+$/, '$1');
    if (d && d !== mover.chat.dir) {
      const o = Object.assign(document.createElement('option'), { value: d, textContent: d });
      $('move-to').insertBefore(o, $('move-to').lastChild);
      $('move-to').value = d;
    } else {
      $('move-to').value = '';
    }
  }
  $('move-error').textContent = '';
  renderMoveConfirm();
});

$('move-cancel').addEventListener('click', () => $('move-dialog').close());
$('move-chat').addEventListener('click', () => openMoveDialog());

$('move-form').addEventListener('submit', async (e) => {
  e.preventDefault();
  const c = mover.chat;
  const to = $('move-to').value;
  if (!c || !to || to === '__other__') return;
  $('move-submit').disabled = true;
  mover.moving = c.key; // its chat_moved event is for other pages
  try {
    const r = await api('/api/move', { agent: c.agent, sessionId: c.sessionId, dir: c.dir, to, confirmed: true });
    $('move-dialog').close();
    await followMove(c, r.sessionId, r.dir, 'Moved');
  } catch (err) {
    $('move-error').textContent = err.message;
    $('move-submit').disabled = false;
  } finally {
    mover.moving = null;
  }
});

// The open chat moved, here or on another device: reopen it in its new
// workspace with a line saying so. `sessionId` is its id there, which is a
// new one for Codex.
async function followMove(chat, sessionId, to, verb) {
  dismissMoveOffers(chat.key);
  if (ui.key !== chat.key) return scheduleSidebarRefresh();
  setProject(to);
  await loadProjects();
  await loadSessions();
  await openConversation(chat.agent, sessionId);
  upsert({ id: 'moved-' + randomId(), kind: 'notice', text: `${verb} from ${chat.dir} to ${to}` });
  scrollToBottom(true);
}

// After a turn that made a new project, offer to move the chat there. Each
// offer shows once per chat on this page; Move opens the dialog above.
const moveOffers = new Set();

function offerMove(created) {
  for (const dir of created || []) {
    const id = `move-offer:${ui.key}:${dir}`;
    if (moveOffers.has(id)) continue;
    moveOffers.add(id);
    resultCard({
      id,
      kicker: 'New project',
      label: 'Move suggestion',
      title: `This chat made ${dir.split('/').pop()}`,
      output: dir,
      note: 'Move the chat there so it is listed with that project and continues in its folder?',
      action: { text: 'Move…', onclick: (card) => { card.remove(); openMoveDialog(dir); } },
    });
  }
}

// Leaving the chat takes its offers away; they come back when it is opened
// again, unless they were dismissed.
function forgetMoveOffers() {
  for (const card of [...$('action-results').children]) {
    if (!String(card.actionId).startsWith('move-offer:')) continue;
    moveOffers.delete(card.actionId);
    card.remove();
  }
}

function dismissMoveOffers(key) {
  for (const card of [...$('action-results').children]) if (String(card.actionId).startsWith(`move-offer:${key}:`)) card.remove();
}

// ---------- message times ----------

// "2:41 PM" today, "Yesterday 2:41 PM", "Mon 2:41 PM" this week, else
// "Nov 3, 2:41 PM" (with the year when it isn't this one).
function clockLabel(at) {
  const when = new Date(at);
  const time = when.toLocaleTimeString([], { hour: 'numeric', minute: '2-digit' });
  const day = (d) => new Date(d).setHours(0, 0, 0, 0);
  const days = Math.round((day(Date.now()) - day(at)) / 86_400_000);
  if (days <= 0) return time;
  if (days === 1) return `Yesterday ${time}`;
  if (days < 7) return `${when.toLocaleDateString([], { weekday: 'short' })} ${time}`;
  const sameYear = when.getFullYear() === new Date().getFullYear();
  return `${when.toLocaleDateString([], sameYear ? { month: 'short', day: 'numeric' } : { month: 'short', day: 'numeric', year: 'numeric' })}, ${time}`;
}

// "12 s", "4 min", "1 h 20 min".
function spanLabel(ms) {
  const s = Math.round(ms / 1000);
  if (s < 60) return `${s} s`;
  const min = Math.round(s / 60);
  if (min < 60) return `${min} min`;
  const h = Math.floor(min / 60);
  return `${h} h${min % 60 ? ` ${min % 60} min` : ''}`;
}

// A <time> showing `text`, with the full date and time on hover.
function timeEl(cls, at, text) {
  const t = el('time', cls, text);
  t.dateTime = new Date(at).toISOString();
  t.title = new Date(at).toLocaleString([], { weekday: 'long', year: 'numeric', month: 'long', day: 'numeric', hour: 'numeric', minute: '2-digit' });
  return t;
}

// Under each finished turn: when the agent's last step came and how long the
// turn took from the message that started it. Redrawn from the page's own
// order, as a draft replaced by its final text keeps the draft's place.
let turnTimesRaf = 0;
function scheduleTurnTimes() {
  turnTimesRaf ||= requestAnimationFrame(() => {
    turnTimesRaf = 0;
    drawTurnTimes();
  });
}

function drawTurnTimes() {
  const box = $('messages');
  const stick = nearBottom();
  for (const n of box.querySelectorAll(':scope > .turn-time')) n.remove();
  const itemOf = new Map([...ui.els].map(([id, node]) => [node, ui.items.get(id)]));
  let start = null; // the user item that began the turn
  let last = null; // { item, node } of its latest timed step
  const close = () => {
    if (!start?.at || !last) return;
    const took = last.item.at - start.at;
    const text = clockLabel(last.item.at) + (took >= 1000 ? ` · took ${spanLabel(took)}` : '');
    last.node.after(timeEl('turn-time', last.item.at, text));
  };
  for (const node of [...box.children]) {
    const item = itemOf.get(node);
    if (!item) continue;
    if (item.kind === 'user') {
      close();
      start = item;
      last = null;
    } else if (item.at && start) {
      last = { item, node };
    }
  }
  if (!ui.running) close();
  if (stick) scrollToBottom(true);
}

// A user bubble: optional image thumbnails and text, with a fork control
// beside it and the time it was sent under it.
function userBubble(id, text, images, at) {
  const d = el('div', 'msg-user');
  if (images.length) d.appendChild(imageRow(images));
  if (text) d.appendChild(userText(text));
  const row = el('div', 'msg-user-row');
  const fork = el('button', 'msg-fork', '⑂');
  fork.type = 'button';
  fork.title = 'Fork: a new conversation copied up to the end of this exchange';
  fork.setAttribute('aria-label', 'Fork the conversation from this message');
  fork.onclick = () => forkFrom(id, fork);
  row.append(fork, d);
  if (at) row.appendChild(timeEl('msg-time', at, clockLabel(at)));
  return row;
}

const TOOL_STATE = { running: '…', done: 'done', error: 'error' };

// `streaming`: a reply still being typed, redrawn every frame.
function renderItem(item, streaming) {
  switch (item.kind) {
    case 'user':
      return userBubble(item.id, item.text || '', item.images || [], item.at);
    case 'text': {
      const d = el('div', 'msg-assistant');
      d.innerHTML = md(item.text);
      // A `remember` block is a note kept for later chats (lib/memory.mjs).
      for (const code of d.querySelectorAll('pre > code.language-remember')) {
        const chip = el('div', 'remembered');
        chip.append(el('span', 'remembered-kicker', 'REMEMBERED'), el('span', 'remembered-notes', code.textContent.trim()));
        code.parentElement.replaceWith(chip);
      }
      addAttachments(d, streaming);
      for (const a of d.querySelectorAll('a[download]:not(.reply-file)')) {
        const file = new URL(a.href, location.href).searchParams.get('path') || '';
        if (IMAGE_FILE.test(file)) viewInstead(a, file);
        else if (DOC_FILE.test(file)) readInstead(a, file);
      }
      if (!streaming) addLinkedPlayers(d);
      for (const img of d.querySelectorAll('img')) {
        // ![demo](clip.mp4) and ![voice](take.mp3) play inline.
        const kind = mediaKind(img.getAttribute('src') || '');
        if (kind !== 'image') {
          img.replaceWith(playerEl(kind, img.getAttribute('src'), (p) => p.replaceWith(el('span', 'img-missing', `${MEDIA_LABEL[kind]} not available`))));
          continue;
        }
        if (img.closest('a')) continue;
        img.addEventListener('click', () => openImage(img.src));
      }
      if (!streaming) {
        addMentionedImages(d);
        addRunButtons(d);
        addCommandPlayers(d);
        if (item.text?.trim()) {
          // Quotes the reply's Markdown, so code and lists reach the agent intact.
          const q = el('button', 'quote-reply');
          q.type = 'button';
          q.innerHTML = QUOTE_ICON;
          q.title = 'Quote this reply in your message';
          q.setAttribute('aria-label', 'Quote this reply in your message');
          q.addEventListener('click', () => addQuote(item.text));
          d.appendChild(q);
        }
      }
      return d;
    }
    case 'thinking': {
      const d = el('details', 'tool' + (item.text ? '' : ' hidden'));
      const s = el('summary');
      s.appendChild(el('span', 'thinking', 'Thinking'));
      const body = el('div', 't-body');
      body.appendChild(el('div', 'thinking', item.text || ''));
      d.append(s, body);
      return d;
    }
    case 'tool': {
      const d = el('details', 'tool' + (item.status === 'error' ? ' err' : ''));
      const s = el('summary');
      s.appendChild(el('span', 't-name', item.name || 'Tool'));
      if (item.summary) s.appendChild(el('span', 't-arg', '  ' + item.summary));
      s.appendChild(el('span', 't-state', TOOL_STATE[item.status] || '…'));
      // A document the call wrote or edited opens in the reading panel.
      const doc = item.status !== 'error' && writtenDocs(item)[0];
      if (doc) {
        noteDoc(doc);
        const open = el('button', 't-open', 'Open');
        open.type = 'button';
        open.title = `Read ${doc.split('/').pop()} beside the chat`;
        open.disabled = item.status === 'running';
        open.addEventListener('click', (e) => {
          e.preventDefault();
          e.stopPropagation();
          openDoc(doc, open);
        });
        s.prepend(open);
      }
      const body = el('div', 't-body');
      if (item.detail) body.appendChild(el('pre', '', item.detail));
      if (item.subagent) body.appendChild(subagentSection(item, d));
      if (item.output) body.appendChild(el('pre', '', item.output));
      d.append(s, body);
      if (!item.images?.length) return d;
      // Pictures the tool returned stay visible while the card is collapsed.
      const wrap = el('div', 'tool-wrap');
      wrap.append(d, imageRow(item.images));
      return wrap;
    }
    case 'notice':
      return el('div', 'result-line' + (item.error ? ' err' : ''), item.text);
  }
  return el('div', 'hidden');
}

// What a Claude Code subagent did, under its Agent card: loaded from its own
// transcript when the card is opened, and again every few seconds while it
// runs. Kept by tool call id, so a redrawn card shows it at once.
const subagentLogs = new Map();
const SUBAGENT_POLL_MS = 3000;

function subagentSection(item, card) {
  const box = el('div', 'subagent');
  box.dataset.for = item.id;
  box.dataset.running = item.status === 'running' ? '1' : '';
  const list = el('div', 'subagent-items');
  const status = el('div', 'subagent-status');
  status.setAttribute('aria-live', 'polite');
  box.append(el('div', 'subagent-head', 'Subagent log'), list, status);
  box.draw = () => {
    const log = subagentLogs.get(item.id);
    // Nested cards the reader opened stay open across a refresh.
    const open = new Set([...list.querySelectorAll(':scope > details[open], :scope > .tool-wrap > details[open]')].map((n) => n.dataset.id));
    list.replaceChildren(...(log?.items || []).map((it) => {
      const node = renderItem(it);
      const c = node.matches('.tool-wrap') ? node.firstChild : node;
      c.dataset.id = it.id;
      if (open.has(it.id)) c.open = true;
      return node;
    }));
    const running = item.status === 'running';
    status.textContent = log?.error || (!log?.items
      ? (log?.slow ? 'Loading the subagent’s log…' : '')
      : running ? (log.items.length ? 'Still running…' : 'Started; nothing logged yet…')
      : log.items.length ? '' : 'This subagent logged no steps.');
    status.classList.toggle('err', !!log?.error);
  };
  box.draw();
  card.addEventListener('toggle', () => {
    if (!card.open) return;
    const log = subagentLogs.get(item.id);
    // Loaded while it ran: once more for how it ended.
    if (!log?.items || item.status === 'running' || log.running) loadSubagent(item);
  });
  return box;
}

function subagentBoxes(id) {
  return [...document.querySelectorAll(`.subagent[data-for="${CSS.escape(id)}"]`)];
}

async function loadSubagent(item) {
  const prev = subagentLogs.get(item.id);
  if (prev?.loading) return;
  const log = { ...prev, loading: true, error: null };
  subagentLogs.set(item.id, log);
  // A loading line only if it takes a moment.
  const slow = setTimeout(() => {
    log.slow = true;
    subagentBoxes(item.id).forEach((b) => b.draw());
  }, 200);
  let next;
  try {
    const data = await api(`/api/subagent?session=${encodeURIComponent(item.subagent)}&tool=${encodeURIComponent(item.id)}`);
    next = { items: data.items, running: item.status === 'running' };
  } catch (err) {
    next = { ...prev, error: err.status === 404 ? 'No log was kept for this subagent.' : `Couldn’t load the subagent’s log: ${err.message}` };
  }
  clearTimeout(slow);
  subagentLogs.set(item.id, next);
  const boxes = subagentBoxes(item.id);
  boxes.forEach((b) => b.draw());
  // Keep up with it while it runs and someone is looking.
  const watched = (b) => b.isConnected && b.dataset.running && b.closest('details')?.open;
  if (!next.error && boxes.some(watched)) {
    setTimeout(function poll() {
      const live = subagentBoxes(item.id).filter(watched);
      if (!live.length) return;
      if (document.hidden) return setTimeout(poll, SUBAGENT_POLL_MS);
      loadSubagent({ ...item, status: 'running' });
    }, SUBAGENT_POLL_MS);
  }
}

// Adds an item, or merges it into the one with the same id and redraws that
// in place. `replaces` swaps out an earlier item (a streamed draft).
function upsert(patch, streaming) {
  const prev = ui.items.get(patch.id);
  const item = { ...prev, ...patch };
  // The first time an item got is kept (see lib/items.mjs).
  const at = prev?.at ?? (patch.replaces && ui.items.get(patch.replaces)?.at) ?? patch.at;
  if (at) item.at = at;
  let old = ui.els.get(item.id);
  if (item.replaces) {
    // The draft may not be drawn yet (its frame is still pending); forgetting
    // it here keeps that frame from drawing it after its replacement.
    const draft = ui.els.get(item.replaces);
    ui.els.delete(item.replaces);
    ui.items.delete(item.replaces);
    dirty.delete(item.replaces);
    if (draft && old) draft.remove();
    else if (draft) old = draft;
  }
  ui.items.set(item.id, item);
  rememberImagePaths(item);
  // The agent just rewrote the document being read: show the new version.
  if (docPanel.path && item.kind === 'tool' && item.status === 'done' && prev?.status !== 'done' && writtenDocs(item).includes(docPanel.path)) refreshDoc();
  const node = renderItem(item, streaming);
  if (old) {
    const card = (n) => (n.matches('.tool-wrap') ? n.firstChild : n);
    if (card(old).open) card(node).open = true;
    const stick = nearBottom();
    old.replaceWith(node);
    if (stick) scrollToBottom(true);
  } else {
    append(node);
  }
  ui.els.set(item.id, node);
  if (!streaming) scheduleTurnTimes();
}

// Streamed text is applied at most once per frame.
const dirty = new Set();
let deltaRaf = 0;
function applyDelta(id, text) {
  const item = ui.items.get(id) || { id, kind: 'text', text: '', at: Date.now() };
  item.text = (item.text || '') + text;
  ui.items.set(id, item);
  dirty.add(id);
  deltaRaf ||= requestAnimationFrame(() => {
    deltaRaf = 0;
    for (const d of dirty) if (ui.items.has(d)) upsert(ui.items.get(d), true);
    dirty.clear();
  });
}

// ---------- live events ----------

function handleTurnEvent(ev) {
  if (ev.type === 'item') upsert(ev.item);
  else if (ev.type === 'delta') applyDelta(ev.id, ev.text);
  else if (ev.type === 'status') applyStatus(ev);
}

// Watching the open conversation's turn finish counts as reading it, so the
// chat doesn't show up as unread on this or any other device.
function markRead() {
  if (!ui.key) return;
  const s = ui.sessions.find((x) => x.key === ui.key);
  if (s?.unread) {
    s.unread = false;
    renderSessions();
  }
  api('/api/read', { key: ui.key, agent: ui.agent, sessionId: ui.sessionId, dir: ui.dir }).catch(() => {});
  scheduleSidebarRefresh();
}

function applyStatus(st) {
  const wasRunning = ui.running;
  const previous = new Set(ui.pending.map((p) => p.id));
  const next = st.pending || [];
  const added = next.filter((p) => !previous.has(p.id)).length;
  const removed = ui.pending.filter((p) => !next.some((n) => n.id === p.id)).length;
  if (added || removed) {
    const changes = [];
    if (added) changes.push(`${added} new approval ${added === 1 ? 'request' : 'requests'}.`);
    if (removed) changes.push(`${removed} approval ${removed === 1 ? 'request' : 'requests'} resolved.`);
    announcePending(`${changes.join(' ')} ${next.length ? `${next.length} pending. Use Review to open.` : 'No requests pending.'}`);
  }
  ui.pending = next;
  ui.queue = st.queue || [];
  renderQueue();
  ui.tasks = st.tasks || [];
  renderTasks();
  if (st.context) {
    ui.context = st.context;
    renderContext();
  }
  ui.resume = st.resume || null;
  ui.after = st.after || null;
  ui.waiting = !!st.waiting;
  setRunning(st.running);
  renderResume();
  renderWaiting();
  ui.mode = st.mode || null;
  if (st.mode && [...$('mode').options].some((o) => o.value === st.mode)) $('mode').value = st.mode;
  renderPending();
  if (wasRunning && !st.running) markRead();
  if (!st.running && ui.sessionId) offerMove(st.created);
}

function announcePending(message) {
  clearTimeout(pendingAnnouncementTimer);
  $('announcement').textContent = '';
  pendingAnnouncementTimer = setTimeout(() => { $('announcement').textContent = message; }, 50);
}

// What the message box says: a Just ask task, a message to queue behind the
// running turn, a question in Chat (lib/chat-mode.mjs), or a message.
function composerPlaceholder(running, queues) {
  const who = agentLabel(ui.agent);
  if (ui.ask && !running) return `Describe a task for ${who}; the project is picked for you…`;
  if (ui.group) return queues ? `Queue a message for all ${ui.group.agents.length} agents…` : `Ask all ${ui.group.agents.length} agents…`;
  if (ui.draftAgents.length > 1 && !ui.key) return `Ask ${ui.draftAgents.length} agents at once…`;
  if (queues) return `Queue a message for ${who}…`;
  return inChat() ? `Ask ${who} anything…` : `Message ${who}…`;
}

function setRunning(running) {
  if (ui.running !== running) scheduleTurnTimes();
  ui.running = running;
  if (!running) ui.waiting = false;
  // While a turn runs, sending queues the message for after it; once its
  // reply is done and only background tasks run, a message goes in now. A
  // chat paused at a plan limit queues it for when the limit resets, and one
  // waiting for another chat for when that one finishes.
  const paused = !running && (!!ui.resume || !!ui.after);
  const queues = (running && !ui.waiting) || paused;
  $('stop').classList.toggle('hidden', !running);
  $('stop').title = ui.waiting ? 'Stop the background tasks and end the turn' : '';
  $('send').firstChild.textContent = queues ? 'Queue ' : 'Send ';
  $('send').title = !running && ui.after ? 'Runs after the first message, once the other chat finishes' : paused ? 'Runs when the limit resets' : queues ? 'Runs after the current turn finishes' : '';
  $('input').placeholder = composerPlaceholder(running, queues);
  $('status').classList.remove('status-error');
  $('status').removeAttribute('role');
  $('status').innerHTML = '';
  if (running && !ui.pending.length) {
    const d = el('span', 'dot');
    const working = ui.group ? `${groupMembers().filter((m) => m.running).length} of ${groupMembers().length} working…` : ui.waiting ? 'Waiting on background work…' : 'Working…';
    $('status').append(d, document.createTextNode(working));
  }
  updateForkable();
}

// conversation key -> what the sidebar shows of it, as its last status said.
// Most statuses while a chat runs only carry a new context size or background
// task list, which the sidebar doesn't show; refetching it for each of those
// kept every open page, and the server listing chats for them, busy.
const listed = new Map();

// Whether a status changes what the sidebar shows: a chat's working, paused
// or waiting state, its pending approvals, or a chat seen for the first time.
function sidebarSees(ev) {
  const shown = JSON.stringify([!!ev.running, (ev.pending || []).length, ev.resume?.at || null, ev.after?.key || null, ev.after?.title || null, ev.dir || null]);
  if (listed.get(ev.key) === shown) return false;
  listed.set(ev.key, shown);
  return true;
}

let sidebarRefreshTimer = 0;
function scheduleSidebarRefresh() {
  clearTimeout(sidebarRefreshTimer);
  sidebarRefreshTimer = setTimeout(async () => {
    try {
      await loadProjects();
      await loadSessions();
    } catch (err) { console.error('Could not refresh sidebar:', err); }
  }, 150);
}

function connectEvents() {
  const es = new EventSource('/api/events');
  // Requests that arrived while the stream was down.
  es.addEventListener('open', () => loadDevices().catch(() => {}));
  es.onmessage = (e) => {
    const ev = JSON.parse(e.data);
    if (ev.type === 'session_bound') {
      soundKeyBound(ev.oldKey, ev.key);
      groupBound(ev);
      if (ui.key === ev.oldKey) {
        ui.key = ev.key;
        ui.sessionId = ev.sessionId;
        writeHash();
        updateForkable();
      }
      scheduleSidebarRefresh();
      return;
    }
    if (ev.type === 'settings_changed') {
      if (ev.agent === ui.agent && ev.sessionId === ui.sessionId) {
        const picks = !samePick(ev.settings, ui.settings);
        // Folders also change when a folder prompt is answered.
        const folders = !sameDirs(ev.settings.dirs, ui.settings?.dirs);
        if (picks || folders) ui.settings = ev.settings;
        if (picks) fillPickers().then(() => settingsNotice('Now using', 'changed on another device'));
        if (folders) {
          renderFolders();
          folderNotice();
        }
      }
      return;
    }
    if (ev.type === 'sessions_changed') {
      scheduleSidebarRefresh();
      return;
    }
    if (ev.type === 'chat_moved') {
      const key = `${ev.agent}:${ev.sessionId}`;
      if (mover.moving === key) return;
      if (ui.key === key && ui.dir !== ev.to) {
        followMove({ agent: ev.agent, sessionId: ev.sessionId, key, dir: ev.from }, ev.newSessionId, ev.to, 'Moved on another device').catch((err) => alert(err.message));
      } else dismissMoveOffers(key);
      return;
    }
    if (ev.type === 'chat_deleted') {
      if (deleter.deleting === `${ev.agent}:${ev.sessionId}`) return;
      if ($('delete-dialog').open && deleter.chat?.agent === ev.agent && deleter.chat?.sessionId === ev.sessionId) $('delete-dialog').close();
      leaveDeleted({ agent: ev.agent, sessionId: ev.sessionId, title: $('title').textContent || 'This chat' }, 'Deleted on another device:');
      return;
    }
    if (ev.type === 'devices_changed') {
      loadDevices().catch(() => {});
      return;
    }
    if (ev.type === 'memory_changed') {
      // Edited on another device while the editor is open here: show it,
      // unless this one has unsaved changes.
      if ($('memory-dialog').open && !memoryDirty) openMemory();
      return;
    }
    if (ev.type === 'actions_changed') {
      loadActions().catch(() => {});
      return;
    }
    if (ev.type === 'restarting') {
      awaitRestart();
      return;
    }
    if (ev.type === 'auto_resume') {
      if ($('auto-resume')) $('auto-resume').checked = ev.enabled;
      return;
    }
    if (ev.type === 'status') {
      soundForStatus(ev);
      if (sidebarSees(ev)) scheduleSidebarRefresh();
    }
    if (ui.group) handleGroupEvent(ev);
    else if (ui.key && ev.key === ui.key) handleTurnEvent(ev);
  };
  es.onerror = () => {
    // Refused rather than dropped, as when this device was removed: api()
    // then shows the approval screen.
    if (es.readyState === EventSource.CLOSED) {
      api('/api/me').catch(() => {});
      return;
    }
    // EventSource reconnects on its own; resync the open conversation when it does.
    es.onopen = () => {
      if (ui.key) openConversation(ui.agent, ui.sessionId || ui.key);
      listed.clear();
      scheduleSidebarRefresh();
    };
  };
}

// ---------- notification sounds ----------

// A short chime marks a conversation finishing a turn, and a different one an
// approval request arriving. Both play for every conversation on the host, not
// just the open one, so a chat left running in another workspace still calls
// out. The tones are synthesized, so there's no audio file to load, and the
// bell button mutes them on this device only.
const CHIMES = {
  reply: [[659.25, 0], [987.77, 0.1]], // E5 → B5: a soft "that's done"
  ask: [[880, 0], [880, 0.18]], // A5 twice: more insistent, needs an answer
};

let soundOn = localStorage.getItem('cw_sound') !== 'off';
let audio = null;

// Browsers only let audio start from a user gesture, and suspend the context
// again when a phone locks or the tab goes to sleep, so every click and
// keypress wakes it up.
function unlockAudio() {
  try {
    audio ||= new (window.AudioContext || window.webkitAudioContext)();
    if (audio.state !== 'running') audio.resume().catch(() => {});
  } catch { /* no Web Audio: the page just stays silent */ }
}
document.addEventListener('pointerdown', unlockAudio, true);
document.addEventListener('keydown', unlockAudio, true);

function playChime(kind) {
  if (!soundOn || audio?.state !== 'running') return;
  for (const [freq, at] of CHIMES[kind]) {
    const t = audio.currentTime + at;
    const osc = audio.createOscillator();
    const gain = audio.createGain();
    osc.type = 'sine';
    osc.frequency.value = freq;
    // Without the ramps the tone clicks as it starts and stops.
    gain.gain.setValueAtTime(0, t);
    gain.gain.linearRampToValueAtTime(0.16, t + 0.012);
    gain.gain.exponentialRampToValueAtTime(0.0001, t + 0.3);
    osc.connect(gain).connect(audio.destination);
    osc.start(t);
    osc.stop(t + 0.32);
  }
}

// conversation key -> what its last status said, so a sound marks a change
// rather than every status event.
const heard = new Map();

// A new conversation's events move from its temp key to the real one.
function soundKeyBound(oldKey, key) {
  const was = heard.get(oldKey);
  heard.delete(oldKey);
  if (was && !heard.has(key)) heard.set(key, was);
}

function soundForStatus(ev) {
  const pending = (ev.pending || []).length;
  // A key first seen here was already working: it either just started or was
  // running before this browser connected.
  const was = heard.get(ev.key) || { running: true, pending: 0 };
  heard.set(ev.key, { running: !!ev.running, pending });
  if (pending > was.pending) playChime('ask');
  else if (was.running && !ev.running) playChime('reply');
}

function renderSoundButton() {
  const b = $('toggle-sound');
  b.firstChild.textContent = soundOn ? '🔔' : '🔕';
  b.classList.toggle('off', !soundOn);
  b.setAttribute('aria-pressed', String(soundOn));
  b.title = soundOn ? 'Notification sound on' : 'Notification sound off';
  b.setAttribute('aria-label', b.title);
}

$('toggle-sound').addEventListener('click', () => {
  soundOn = !soundOn;
  localStorage.setItem('cw_sound', soundOn ? 'on' : 'off');
  renderSoundButton();
  if (soundOn) playChime('reply'); // so you hear what you just turned on
});
renderSoundButton();

// ---------- permissions ----------

function renderPending() {
  const box = $('pending');
  if (ui.running) setRunning(true);
  const jump = $('approval-jump');
  jump.classList.toggle('hidden', !ui.pending.length);
  if (ui.pending.length) jump.setAttribute('aria-label', `Review ${ui.pending.length} pending approval ${ui.pending.length === 1 ? 'request' : 'requests'}`);
  $('approval-count').textContent = ui.pending.length;
  $('approval-count').classList.toggle('hidden', ui.pending.length === 1);
  jump.querySelector('.approval-text').textContent = ui.pending.length === 1 ? 'Review request' : 'Review requests';
  const existing = new Map([...box.children].map((card) => [card.pendingId, card]));
  const cards = ui.pending.map((p) => {
    const snapshot = JSON.stringify(p);
    const card = existing.get(p.id);
    if (card?.pendingSnapshot === snapshot) return card;
    const replacement = makePendingCard(p);
    replacement.pendingId = p.id;
    replacement.pendingSnapshot = snapshot;
    return replacement;
  });
  const focusedCard = document.activeElement.closest?.('.perm');
  const restoreFocus = focusedCard && !cards.includes(focusedCard);
  for (const card of [...box.children]) if (!cards.includes(card)) card.remove();
  cards.forEach((card, i) => {
    if (box.children[i] !== card) box.insertBefore(card, box.children[i] || null);
  });
  if (restoreFocus) (cards[0] || $('input')).focus();
}

// `member`: the group member the request belongs to, in the compare view;
// otherwise it is the open conversation's.
function makePendingCard(p, member = null) {
  const card = el('div', 'perm');
  card.tabIndex = -1;
  card.setAttribute('role', 'group');
  card.setAttribute('aria-label', p.title || 'Approval request');
  card.appendChild(el('div', 'perm-kicker', 'ACTION REQUIRED'));
  if (p.kind === 'question') {
    renderQuestion(card, p, member);
  } else {
    card.appendChild(el('h4', '', p.title));
    if (p.reason) card.appendChild(el('div', 'muted', p.reason));
    const pre = el('pre');
    if (p.markdown) {
      pre.className = 'msg-assistant';
      pre.innerHTML = md(p.detail);
    } else {
      pre.textContent = p.detail || '';
    }
    card.appendChild(pre);
    const row = el('div', 'row');
    // `choice` gives a yes/no question its own labels, with nothing to tell
    // the agent on "no".
    const allow = el('button', 'primary', p.choice?.allow || 'Allow');
    allow.onclick = () => answer(p, { allow: true }, member);
    row.appendChild(allow);
    if (p.canAlways) {
      const always = el('button', '', 'Allow & don’t ask again');
      always.onclick = () => answer(p, { allow: true, always: true }, member);
      row.appendChild(always);
    }
    const deny = el('button', p.choice ? '' : 'danger', p.choice?.deny || 'Deny');
    deny.onclick = () => {
      if (p.choice) return answer(p, { allow: false }, member);
      const why = prompt(`Tell ${agentLabel(member?.agent || ui.agent)} what to do instead (optional):`) ?? null;
      if (why === null) return;
      answer(p, { allow: false, message: why || undefined }, member);
    };
    row.appendChild(deny);
    card.appendChild(row);
  }
  return card;
}

$('approval-jump').addEventListener('click', () => {
  const box = $('pending');
  const card = box.querySelector('.perm');
  if (!card) return;
  box.scrollTop = 0;
  card.focus({ preventScroll: true });
  card.scrollIntoView({ block: 'nearest' });
});

// Answers go back as one list of chosen labels (or typed text) per question.
function renderQuestion(card, p, member = null) {
  if (p.title) card.appendChild(el('div', 'muted', p.title));
  const answers = p.questions.map(() => []);
  p.questions.forEach((q, qi) => {
    const wrap = el('div', 'q');
    wrap.appendChild(el('h4', '', q.question));
    const opts = el('div', 'opts');
    const picked = new Set();
    const buttons = [];
    for (const o of q.options || []) {
      const b = el('button');
      b.type = 'button';
      b.appendChild(document.createTextNode(o.label));
      if (o.description) b.appendChild(el('span', 'desc', o.description));
      b.onclick = () => {
        if (!q.multiple) picked.clear();
        picked.has(o.label) ? picked.delete(o.label) : picked.add(o.label);
        buttons.forEach((bb) => bb.el.classList.toggle('sel', picked.has(bb.label)));
        answers[qi] = [...picked];
      };
      buttons.push({ el: b, label: o.label });
      opts.appendChild(b);
    }
    const other = el('input');
    other.placeholder = 'Other…';
    other.style.cssText = 'padding:6px 8px;border-radius:8px;border:1px solid var(--border);background:var(--card)';
    other.oninput = () => {
      picked.clear();
      buttons.forEach((bb) => bb.el.classList.remove('sel'));
      answers[qi] = other.value ? [other.value] : [];
    };
    opts.appendChild(other);
    wrap.appendChild(opts);
    card.appendChild(wrap);
  });
  const row = el('div', 'row');
  const ok = el('button', 'primary', 'Submit answers');
  ok.onclick = () => answer(p, { allow: true, answers }, member);
  const skip = el('button', 'danger', 'Skip');
  skip.onclick = () => answer(p, { allow: false, message: 'The user skipped the question.' }, member);
  row.append(ok, skip);
  card.appendChild(row);
}

async function answer(p, body, member = null) {
  try {
    await api('/api/permission', { key: member ? member.key : ui.key, id: p.id, ...body });
  } catch (err) {
    alert(err.message);
  }
}

// ---------- queued messages ----------

// Messages sent while the agent works. They are kept on the server, so every
// device sees the same queue; each runs as its own turn once the one before
// it finishes.
function renderQueue() {
  const box = $('queue');
  box.innerHTML = '';
  if (!ui.queue.length) return;
  box.appendChild(el('div', 'queue-head', `QUEUED · ${ui.queue.length}`));
  for (const m of ui.queue) {
    const row = el('div', 'queued');
    row.appendChild(el('div', 'queued-text', m.text || '(image)'));
    if (m.images) row.appendChild(el('span', 'queued-images', `+${m.images} image${m.images === 1 ? '' : 's'}`));
    const now = el('button', '', 'Send now');
    now.type = 'button';
    now.title = ui.after && !ui.running ? 'Start this chat now instead of waiting' : 'Stop the current turn and run this message next';
    now.onclick = () => api('/api/send-now', { key: ui.key, id: m.id }).catch((err) => alert(err.message));
    const edit = el('button', '', 'Edit');
    edit.type = 'button';
    edit.title = 'Take it out of the queue and back into the message box';
    edit.onclick = () => unqueue(m, true);
    const remove = el('button', '', '×');
    remove.type = 'button';
    remove.title = 'Remove from the queue';
    remove.setAttribute('aria-label', 'Remove from the queue');
    remove.onclick = () => unqueue(m, false);
    row.append(now, edit, remove);
    box.appendChild(row);
  }
}

// ---------- paused at a usage limit ----------

// A chat whose turn hit a plan limit waits on the server and continues by
// itself once the limit resets (lib/hub.mjs), with the first queued message
// or else a "continue" prompt. Every device sees the same wait.

// "at 3:30 AM", "tomorrow at 3:30 AM", "Thu at 3:30 AM".
function resumeTime(at) {
  const when = new Date(at);
  const time = when.toLocaleTimeString([], { hour: 'numeric', minute: '2-digit' });
  const day = (d) => new Date(d).setHours(0, 0, 0, 0);
  const days = Math.round((day(at) - day(Date.now())) / 86_400_000);
  if (days <= 0) return `at ${time}`;
  if (days === 1) return `tomorrow at ${time}`;
  return `${when.toLocaleDateString([], days < 7 ? { weekday: 'short' } : { month: 'short', day: 'numeric' })} at ${time}`;
}

// "in 2 h 10 min", "in 4 min", "in a moment".
function timeUntil(at) {
  const min = Math.round((at - Date.now()) / 60_000);
  if (min < 1) return 'in a moment';
  if (min < 60) return `in ${min} min`;
  const h = Math.floor(min / 60);
  if (h < 48) return `in ${h} h${min % 60 ? ` ${min % 60} min` : ''}`;
  return `in ${Math.round(h / 24)} days`;
}

let resumeTimer = 0;

function renderResume() {
  const box = $('resume');
  clearInterval(resumeTimer);
  box.innerHTML = '';
  if (!ui.resume || ui.running) return;
  const { at, label } = ui.resume;
  const row = el('div', 'queued resume-row');
  row.appendChild(el('span', 'task-type', 'Paused'));
  const text = el('div', 'queued-text');
  const say = () => {
    text.textContent = `${label || 'Usage limit'} reached. Continues by itself ${resumeTime(at)} (${timeUntil(at)}).`;
  };
  say();
  row.appendChild(text);
  resumeTimer = setInterval(say, 30_000);
  const now = el('button', '', 'Continue now');
  now.type = 'button';
  now.title = 'Try now instead of waiting for the reset';
  const cancel = el('button', '', 'Don’t continue');
  cancel.type = 'button';
  cancel.title = 'Stay paused; queued messages go back to the message box';
  const act = async (b, body) => {
    now.disabled = cancel.disabled = true;
    b.textContent += '…';
    try {
      const r = await api('/api/resume', { key: ui.key, ...body });
      if (r.dropped?.length) restoreToComposer(r.dropped);
    } catch (err) {
      alert(err.message);
      renderResume();
    }
  };
  now.onclick = () => act(now, {});
  cancel.onclick = () => act(cancel, { cancel: true });
  row.append(now, cancel);
  box.appendChild(row);
}

// ---------- run after another chat ----------

// A new chat can wait for one that is working: its first message is kept on
// the host and starts by itself once that chat stops working (lib/hub.mjs),
// so tasks that would edit the same files run one after the other. Not for
// several agents at once, Just ask, or a private chat.
const canWait = () => !ui.key && !ui.group && ui.draftAgents.length <= 1 && !ui.ask && !(ui.private && inChat());

function renderAfterPick() {
  const b = $('after');
  const pick = ui.afterPick;
  b.classList.toggle('hidden', !canWait());
  b.classList.toggle('on', !!pick);
  b.textContent = pick ? `After: ${pick.title}` : 'Run after…';
  b.title = pick ? `Starts once “${pick.title}” finishes` : 'Start this chat once another chat finishes';
}

// "Claude · agentdeck · Working"
function workingMeta(c) {
  const state = c.state === 'paused' ? `At a usage limit, continues ${resumeTime(c.resumeAt)}`
    : c.state === 'waiting' ? `Waits for “${c.waitingFor || 'another chat'}”` : 'Working';
  return [ui.agents.length > 1 && agentLabel(c.agent), ui.projects.find((p) => p.dir === c.dir)?.name || folderName(c.dir), state].filter(Boolean).join(' · ');
}

function afterOption(value, title, meta) {
  const label = el('label', 'after-option');
  const radio = document.createElement('input');
  radio.type = 'radio';
  radio.name = 'after';
  radio.value = value;
  radio.checked = (ui.afterPick?.key || '') === value;
  radio.dataset.title = title;
  label.append(radio, el('span', 'after-title', title), el('span', 'muted after-meta', meta));
  return label;
}

async function openAfterPicker() {
  const list = $('after-list');
  $('after-error').textContent = '';
  list.innerHTML = '';
  list.appendChild(el('span', 'muted', 'Looking for working chats…'));
  $('after-dialog').showModal();
  let chats = [];
  try {
    ({ chats } = await api('/api/working'));
  } catch (err) {
    $('after-error').textContent = `Couldn’t list the working chats: ${err.message}`;
  }
  // This workspace's chats first.
  chats.sort((a, b) => (b.dir === ui.dir) - (a.dir === ui.dir));
  list.innerHTML = '';
  list.appendChild(afterOption('', 'Start right away', chats.length ? 'Don’t wait for another chat' : 'No other chat is working right now'));
  for (const c of chats) list.appendChild(afterOption(c.key, c.title || 'Untitled', workingMeta(c)));
  // The picked chat finished meanwhile: nothing to wait for any more.
  if (!list.querySelector('input:checked')) list.querySelector('input').checked = true;
  list.querySelector('input:checked').focus();
}

$('after').addEventListener('click', openAfterPicker);
$('after-cancel').addEventListener('click', () => $('after-dialog').close());
$('after-form').addEventListener('submit', (e) => {
  e.preventDefault();
  const picked = $('after-list').querySelector('input:checked');
  ui.afterPick = picked?.value ? { key: picked.value, title: picked.dataset.title } : null;
  renderAfterPick();
  $('after-dialog').close();
});

// The open chat waits for another one: start it now, or cancel it, which
// puts its messages back into the composer of a new chat that still waits.
function renderWaiting() {
  const box = $('waiting-for');
  box.innerHTML = '';
  if (!ui.after || ui.running) return;
  const row = el('div', 'queued resume-row waiting-row');
  row.appendChild(el('span', 'task-type', 'Waiting'));
  row.appendChild(el('div', 'queued-text', `Starts by itself once “${ui.after.title || 'the other chat'}” finishes.`));
  const now = el('button', '', 'Start now');
  now.type = 'button';
  now.title = 'Don’t wait; start this chat now';
  const cancel = el('button', '', 'Cancel');
  cancel.type = 'button';
  cancel.title = 'Don’t run it; its messages go back to the message box';
  const act = async (b, body) => {
    const after = ui.after;
    now.disabled = cancel.disabled = true;
    b.textContent += '…';
    try {
      const r = await api('/api/after', { key: ui.key, ...body });
      if (body.cancel) {
        backToDraft(after);
        restoreToComposer(r.dropped || []);
      }
    } catch (err) {
      alert(err.message);
      renderWaiting();
    }
  };
  now.onclick = () => act(now, {});
  cancel.onclick = () => act(cancel, { cancel: true });
  row.append(now, cancel);
  box.appendChild(row);
}

// A waiting chat that was cancelled before it started is a new chat again,
// still set to wait for the same one.
function backToDraft(after) {
  ui.key = null;
  ui.sessionId = null;
  ui.isPrivate = false;
  ui.afterPick = after;
  resetView();
  renderEmptyState();
  $('title').textContent = 'New conversation';
  $('agent').disabled = false;
  renderPrivate();
  setRunning(false);
  renderSessions();
  writeHash();
}

// ---------- context ----------

// How full the open chat's context is, from the agent's own record of its
// last reply: a ring with the share of the window, or the token count when
// the window isn't known yet. Pressing it swaps the share for the counts.
const shortTokens = (n) => (n >= 1e6 ? `${+(n / 1e6).toFixed(n < 1e7 ? 1 : 0)}M` : n >= 1000 ? `${Math.round(n / 1000)}k` : String(n));

function renderContext() {
  const b = $('context');
  const c = ui.context;
  b.classList.toggle('hidden', !c || !!ui.group);
  if (!c) return;
  const exact = localStorage.getItem('cw_context_exact') === '1';
  const pct = c.window ? Math.min(100, Math.round((c.used / c.window) * 100)) : null;
  b.setAttribute('aria-pressed', String(exact));
  b.dataset.level = pct == null ? '' : pct >= 90 ? 'full' : pct >= 70 ? 'high' : '';
  b.querySelector('.ctx-fill').style.strokeDasharray = `${pct ?? 0} 100`;
  b.querySelector('.ctx-label').textContent = pct == null || exact ? (c.window ? `${shortTokens(c.used)} / ${shortTokens(c.window)}` : shortTokens(c.used)) : `${pct}%`;
  const who = agentLabel(ui.agent);
  const n = (v) => v.toLocaleString();
  b.title = c.window
    ? `Context: ${n(c.used)} of ${n(c.window)} tokens (${pct}%). ${who} summarizes older messages when it fills up${ui.agent === 'claude' ? '; /compact does it now' : ''}.`
    : `Context: ${n(c.used)} tokens. The window size shows after the next reply here.`;
  b.setAttribute('aria-label', b.title);
}

$('context').addEventListener('click', () => {
  localStorage.setItem('cw_context_exact', localStorage.getItem('cw_context_exact') === '1' ? '0' : '1');
  renderContext();
});

// ---------- background tasks ----------

// Shells, monitors and subagents the agent left running while it carries on.
// They live in the agent's process, which stays open after the reply until
// they finish (two hours at most); the agent is told when each one does.
const TASK_TYPES = { local_bash: 'Shell', monitor: 'Monitor', local_agent: 'Agent', remote_agent: 'Agent', local_workflow: 'Workflow' };

function renderTasks() {
  const box = $('tasks');
  box.innerHTML = '';
  if (!ui.tasks.length) return;
  const head = el('div', 'queue-head', `IN THE BACKGROUND · ${ui.tasks.length}`);
  head.title = 'The turn waits for these, up to two hours; Stop ends them';
  box.appendChild(head);
  for (const t of ui.tasks) {
    const row = el('div', 'queued task');
    row.appendChild(el('span', 'task-type', TASK_TYPES[t.type] || t.type || 'Task'));
    row.appendChild(el('div', 'queued-text', t.description || t.id));
    const stop = el('button', '', 'Stop');
    stop.type = 'button';
    stop.title = 'Stop this task; the turn goes on';
    stop.onclick = () => {
      stop.disabled = true;
      api('/api/stop-task', { key: ui.key, id: t.id }).catch((err) => {
        stop.disabled = false;
        alert(err.message);
      });
    };
    row.appendChild(stop);
    box.appendChild(row);
  }
}

async function unqueue(m, edit) {
  // A waiting chat with nothing left to send stops waiting and is gone.
  const after = !ui.running && ui.queue.length === 1 ? ui.after : null;
  try {
    const message = await api('/api/unqueue', { key: ui.key, id: m.id });
    if (after) backToDraft(after);
    if (edit) restoreToComposer([message]);
  } catch (err) {
    alert(err.message);
  }
}

// Puts messages taken out of the queue back into the composer, after
// whatever is already typed there.
function restoreToComposer(messages) {
  const texts = messages.map((m) => m.text).filter(Boolean);
  if (texts.length) input.value = [input.value.trim(), ...texts].filter(Boolean).join('\n\n');
  for (const m of messages) {
    for (const img of m.images || []) if (attachments.length < MAX_ATTACH) attachments.push(img);
  }
  renderAttachments();
  autosize();
  input.focus();
}

// ---------- agent & options ----------

function fillSelect(sel, entries, value) {
  sel.innerHTML = '';
  for (const [v, label] of entries) {
    const o = document.createElement('option');
    o.value = v;
    o.textContent = label;
    sel.appendChild(o);
  }
  sel.value = value;
  if (sel.value !== value) sel.value = entries[0]?.[0] ?? '';
}

// A searchable picker over a native <select> of folders. The select stays
// the source of truth (hidden): code keeps reading and setting its value and
// listening for `change`, and the picker follows it. An option with value ''
// is the placeholder the button shows when nothing is picked; '__other__'
// (Other folder…) stays at the bottom whatever is typed. An option's
// data-label and data-meta, when set, are its name and a muted note.
function searchablePicker(sel, { placeholder = 'Search…', noun = 'folder' } = {}) {
  const id = sel.id + '-pick';
  const wrap = el('div', 'picker');
  const trigger = el('button', 'picker-trigger');
  trigger.type = 'button';
  trigger.id = id;
  trigger.setAttribute('aria-haspopup', 'listbox');
  trigger.setAttribute('aria-expanded', 'false');
  const triggerLabel = el('span', 'picker-label');
  const triggerMeta = el('span', 'picker-meta');
  const chevron = el('span', 'picker-chevron');
  chevron.setAttribute('aria-hidden', 'true');
  trigger.append(triggerLabel, triggerMeta, chevron);

  const pop = el('div', 'picker-pop');
  pop.id = id + '-pop';
  if (pop.showPopover) pop.popover = 'manual';
  const search = el('input', 'picker-search');
  Object.assign(search, { type: 'search', placeholder, autocomplete: 'off', spellcheck: false });
  search.setAttribute('role', 'combobox');
  search.setAttribute('aria-expanded', 'true');
  search.setAttribute('aria-autocomplete', 'list');
  search.setAttribute('aria-controls', id + '-list');
  const list = el('div', 'picker-list');
  list.id = id + '-list';
  list.setAttribute('role', 'listbox');
  const status = el('div', 'sr-only');
  status.setAttribute('aria-live', 'polite');
  pop.append(search, list, status);

  sel.classList.add('picker-native');
  sel.tabIndex = -1;
  sel.setAttribute('aria-hidden', 'true');
  sel.after(wrap);
  wrap.append(sel, trigger, pop);
  const label = sel.id && document.querySelector(`label[for="${sel.id}"]`);
  if (label) label.htmlFor = id;
  else if (sel.getAttribute('aria-label')) trigger.setAttribute('aria-label', sel.getAttribute('aria-label'));
  sel.focus = (opts) => trigger.focus(opts);

  const nameOf = (o) => o.dataset.label || o.textContent.trim();

  function sync() {
    const o = sel.selectedOptions[0];
    const picked = o && o.value !== '';
    triggerLabel.textContent = o ? nameOf(o) : '';
    triggerLabel.classList.toggle('muted', !picked);
    triggerMeta.textContent = picked ? o.dataset.meta || '' : '';
    trigger.title = (picked && (o.title || o.value)) || '';
    trigger.disabled = sel.disabled;
    if (isOpen()) render();
  }
  // Code sets the value directly, which fires no event; follow it anyway.
  const valueProp = Object.getOwnPropertyDescriptor(HTMLSelectElement.prototype, 'value');
  Object.defineProperty(sel, 'value', {
    configurable: true,
    get() { return valueProp.get.call(this); },
    set(v) { valueProp.set.call(this, v); sync(); },
  });
  new MutationObserver(sync).observe(sel, { childList: true, subtree: true, characterData: true, attributes: true, attributeFilter: ['disabled'] });

  let shown = []; // options listed, in order
  let active = -1;

  // Name prefix first, then anywhere in the name, then anywhere in the path;
  // within each, the order the select already has (recent activity).
  function matches(q) {
    const opts = [...sel.options].filter((o) => o.value !== '' && o.value !== '__other__');
    const other = [...sel.options].find((o) => o.value === '__other__');
    let hits = opts;
    if (q) {
      const rank = (o) => {
        const n = nameOf(o).toLowerCase();
        if (n.startsWith(q)) return 0;
        if (n.includes(q)) return 1;
        if (o.value.toLowerCase().includes(q) || (o.title || '').toLowerCase().includes(q)) return 2;
        return 3;
      };
      hits = opts.map((o) => [o, rank(o)]).filter(([, r]) => r < 3).sort((a, b) => a[1] - b[1]).map(([o]) => o);
    }
    return { hits, other };
  }

  function highlight(text, q) {
    const i = q ? text.toLowerCase().indexOf(q) : -1;
    if (i < 0) return [text];
    return [text.slice(0, i), el('mark', '', text.slice(i, i + q.length)), text.slice(i + q.length)];
  }

  function row(o, q, extra) {
    const r = el('div', 'picker-option' + (extra ? ' ' + extra : ''));
    r.id = `${id}-o${shown.length}`;
    r.setAttribute('role', 'option');
    const isSel = o.value === sel.value;
    r.setAttribute('aria-selected', String(isSel));
    if (isSel) r.classList.add('selected');
    const name = el('span', 'picker-option-name');
    name.append(...highlight(nameOf(o), q));
    r.append(name);
    if (o.dataset.meta) r.append(el('span', 'picker-option-meta', o.dataset.meta));
    if (o.title && o.title !== nameOf(o)) r.title = o.title;
    const idx = shown.length;
    r.addEventListener('click', () => pick(shown[idx]));
    r.addEventListener('pointermove', () => { if (active !== idx) setActive(idx, false); });
    shown.push(o);
    return r;
  }

  function render() {
    const q = search.value.trim().toLowerCase();
    const { hits, other } = matches(q);
    shown = [];
    list.replaceChildren();
    for (const o of hits) list.append(row(o, q));
    if (!hits.length) {
      const empty = el('div', 'picker-empty');
      empty.append(q ? `No ${noun} matches “${search.value.trim()}”.` : `No ${noun}s yet.`);
      if (other) empty.append(el('span', 'muted', ' Pick one by its path below.'));
      list.append(empty);
    }
    if (other) list.append(row(other, '', 'picker-other'));
    status.textContent = q ? `${hits.length} ${hits.length === 1 ? 'match' : 'matches'}` : '';
    // Start on the current pick when it's listed, else the best match.
    const cur = shown.findIndex((o) => o.value === sel.value);
    setActive(!q && cur >= 0 ? cur : shown.length ? 0 : -1, true);
  }

  function setActive(i, scroll) {
    active = i;
    [...list.querySelectorAll('.picker-option')].forEach((r, j) => r.classList.toggle('active', j === i));
    const r = i >= 0 ? list.querySelectorAll('.picker-option')[i] : null;
    if (r) {
      search.setAttribute('aria-activedescendant', r.id);
      if (scroll) r.scrollIntoView({ block: 'nearest' });
    } else search.removeAttribute('aria-activedescendant');
  }

  function place() {
    const r = trigger.getBoundingClientRect();
    const vw = document.documentElement.clientWidth;
    const vh = window.innerHeight;
    const width = Math.min(Math.max(r.width, 280), vw - 16);
    const left = Math.max(8, Math.min(r.left, vw - width - 8));
    const below = vh - r.bottom - 12;
    const above = r.top - 12;
    const up = below < 240 && above > below;
    pop.style.width = width + 'px';
    pop.style.left = left + 'px';
    pop.style.top = up ? '' : r.bottom + 6 + 'px';
    pop.style.bottom = up ? vh - r.top + 6 + 'px' : '';
    pop.style.setProperty('--picker-room', Math.max(160, Math.min(up ? above : below, 420)) + 'px');
    pop.classList.toggle('up', up);
  }

  const isOpen = () => wrap.classList.contains('open');

  function open() {
    if (isOpen() || sel.disabled) return;
    search.value = '';
    wrap.classList.add('open');
    trigger.setAttribute('aria-expanded', 'true');
    if (pop.showPopover) pop.showPopover();
    place();
    render();
    search.focus({ preventScroll: true });
    document.addEventListener('pointerdown', outside, true);
    window.addEventListener('resize', place);
    window.addEventListener('scroll', onScroll, true);
  }

  function close(refocus) {
    if (!isOpen()) return;
    wrap.classList.remove('open');
    trigger.setAttribute('aria-expanded', 'false');
    if (pop.hidePopover) pop.hidePopover();
    document.removeEventListener('pointerdown', outside, true);
    window.removeEventListener('resize', place);
    window.removeEventListener('scroll', onScroll, true);
    if (refocus) trigger.focus();
  }

  function pick(o) {
    if (!o) return;
    close(true);
    if (o.value === sel.value) return; // like a native select: no change, no event
    sel.value = o.value;
    sel.dispatchEvent(new Event('change', { bubbles: true }));
  }

  const outside = (e) => { if (!wrap.contains(e.target)) close(false); };
  const onScroll = (e) => { if (!pop.contains(e.target)) place(); };

  // Clicks in the list keep focus in the search box.
  pop.addEventListener('pointerdown', (e) => { if (e.target !== search) e.preventDefault(); });
  trigger.addEventListener('click', () => (isOpen() ? close(true) : open()));
  trigger.addEventListener('keydown', (e) => {
    if (e.key === 'ArrowDown' || e.key === 'ArrowUp') {
      e.preventDefault();
      open();
    }
  });
  search.addEventListener('input', render);
  search.addEventListener('keydown', (e) => {
    if (e.key === 'ArrowDown' || e.key === 'ArrowUp') {
      e.preventDefault();
      if (!shown.length) return;
      const step = e.key === 'ArrowDown' ? 1 : -1;
      setActive((active + step + shown.length) % shown.length, true);
    } else if (e.key === 'Home' || e.key === 'End') {
      if (!shown.length || search.value) return; // in text, they move the caret
      e.preventDefault();
      setActive(e.key === 'Home' ? 0 : shown.length - 1, true);
    } else if (e.key === 'Enter') {
      e.preventDefault();
      pick(shown[active]);
    } else if (e.key === 'Escape') {
      // Only the picker closes, not the dialog or sidebar around it.
      e.preventDefault();
      e.stopPropagation();
      close(true);
    } else if (e.key === 'Tab') {
      close(false);
    }
  });
  wrap.addEventListener('focusout', (e) => {
    if (isOpen() && !wrap.contains(e.relatedTarget) && e.relatedTarget) close(false);
  });
  sync();
}

searchablePicker($('project'), { placeholder: 'Search workspaces…', noun: 'workspace' });
searchablePicker($('move-to'), { placeholder: 'Search workspaces…', noun: 'workspace' });
searchablePicker($('folder-add'), { placeholder: 'Search projects…', noun: 'project' });

async function loadOptions(agent) {
  if (!ui.options.has(agent)) ui.options.set(agent, api('/api/options?agent=' + encodeURIComponent(agent)));
  try {
    return await ui.options.get(agent);
  } catch (err) {
    ui.options.delete(agent);
    throw err;
  }
}

// Makes the composer offer `agent`'s modes, models and efforts. The agent can
// only be changed for a new conversation.
async function selectAgent(agent) {
  if (!ui.agents.some((a) => a.id === agent)) agent = ui.agents[0]?.id || 'claude';
  ui.agent = agent;
  hideCommandMenu();
  $('agent').value = agent;
  $('agent').disabled = !!ui.key;
  $('input').placeholder = composerPlaceholder(ui.running, ui.running && !ui.waiting);
  let o;
  try {
    o = await loadOptions(agent);
  } catch (err) {
    if (ui.agent !== agent) return;
    $('status').classList.add('status-error');
    $('status').setAttribute('role', 'alert');
    $('status').textContent = `${agentLabel(agent)} is unavailable: ${err.message}`;
    return;
  }
  if (ui.agent !== agent) return;
  $('status').classList.remove('status-error');
  $('status').removeAttribute('role');
  if (!ui.running) $('status').textContent = '';
  fillPickers();
  $('toggle-usage').classList.toggle('hidden', !o.usage);
  if (!o.usage) $('usage').classList.add('hidden');
  else if (!$('usage').classList.contains('hidden')) loadUsage();
}

// An open chat keeps the model, effort and mode stored for it on the server,
// so every device continues it the same way. A new chat starts with the ones
// last picked for a new chat in this browser.
function picked() {
  if (ui.key) return ui.settings || { model: null, effort: null, mode: null };
  const get = (k) => localStorage.getItem(`cw_${k}:${ui.agent}`) || null;
  // A new chat in the Chat workspace starts in Chat mode.
  return { model: get('model'), effort: get('effort'), mode: inChat() ? CHAT_MODE : get('mode') };
}

const PICKS = ['model', 'effort', 'mode'];
const samePick = (a, b) => PICKS.every((k) => (a?.[k] || null) === (b?.[k] || null));
const currentPick = () => ({ model: $('model').value || null, effort: $('effort').value || null, mode: $('mode').value || null, dirs: chatDirs() });

async function fillPickers() {
  const agent = ui.agent;
  const o = await loadOptions(agent);
  if (ui.agent !== agent) return;
  // A running turn reports the mode it is actually in. Chat mode is offered
  // in the Chat workspace, and kept by a chat that has it anywhere.
  const mode = ui.mode || picked().mode || o.defaultMode;
  const modes = o.modes.filter((m) => m.value !== CHAT_MODE || inChat() || mode === CHAT_MODE);
  fillSelect($('mode'), modes.map((m) => [m.value, m.label]), mode);
  fillSelect(
    $('model'),
    [['', o.defaultModel ? `Default (${o.defaultModel})` : 'Default model'], ...o.models.map((m) => [m.value, m.label])],
    picked().model || '',
  );
  await fillEfforts();
}

// Some agents have efforts per model, so this follows the model picker.
async function fillEfforts() {
  const agent = ui.agent;
  const o = await loadOptions(agent);
  if (ui.agent !== agent) return;
  const model = o.models.find((m) => m.value === $('model').value) || o.models.find((m) => m.label === o.defaultModel);
  const efforts = model?.efforts ? model.efforts.map((v) => [v, `${v[0].toUpperCase()}${v.slice(1)} effort`]) : o.efforts.map((e) => [e.value, e.label]);
  fillSelect(
    $('effort'),
    [['', o.defaultEffort ? `Default (${o.defaultEffort})` : 'Default effort'], ...efforts],
    picked().effort || '',
  );
  $('effort').classList.toggle('hidden', !efforts.length);
}

$('agent').addEventListener('change', () => {
  localStorage.setItem('cw_agent', $('agent').value);
  selectAgent($('agent').value);
});

// A model or effort change applies from the next message; a mode change also
// to a running turn. In an open chat it is stored for the chat, and other
// devices showing it follow along; otherwise it is remembered in this browser
// for new chats.
async function pickChanged(before = ui.settings) {
  const next = currentPick();
  if (!ui.key) {
    // The mode picked in the Chat workspace stays there: new chats start in
    // Chat mode, and projects never offer it.
    for (const k of PICKS) if (k !== 'mode' || !inChat()) localStorage.setItem(`cw_${k}:${ui.agent}`, next[k] || '');
    return;
  }
  if (samePick(next, before)) return;
  ui.settings = next;
  settingsNotice('Switched to', next.mode === before?.mode ? 'from the next message' : 'mode applies now');
  if (ui.sessionId) {
    api('/api/settings', { agent: ui.agent, sessionId: ui.sessionId, dir: ui.dir, ...next }).catch((err) => alert(err.message));
  }
}

// A line in the transcript so a switch is never silent.
function settingsNotice(prefix, suffix) {
  const label = (id) => $(id).selectedOptions[0]?.textContent || '';
  const parts = [label('model')];
  if (!$('effort').classList.contains('hidden')) parts.push(label('effort'));
  parts.push(label('mode'));
  upsert({ id: 'settings-' + randomId(), kind: 'notice', text: `${prefix} ${parts.filter(Boolean).join(' · ')} (${suffix})` });
}

// ---------- folders ----------

// Folders the chat may work in besides its own (see lib/folders.mjs). An open
// chat keeps them with its settings on the server; a new chat starts with
// none, plus any picked before its first message. A message naming another
// project also offers to add it, as a prompt on the server's side.
const chatDirs = () => (ui.key ? ui.settings?.dirs : ui.draftDirs) || [];
const folderName = (d) => d.split('/').filter(Boolean).pop() || d;
const sameDirs = (a, b) => (a || []).join('\n') === (b || []).join('\n');

function renderFolders() {
  const dirs = chatDirs();
  const b = $('folders');
  b.textContent = dirs.length ? `📁 ${folderName(dirs[0])}${dirs.length > 1 ? ` +${dirs.length - 1}` : ''}` : '📁 Folders';
  b.classList.toggle('on', dirs.length > 0);
  b.title = dirs.length ? `Also works in:\n${dirs.join('\n')}` : 'Let this chat work in other folders too';
  if ($('folder-dialog').open) renderFolderEditor();
}

// ---------- memory ----------

// What chats remember across conversations (lib/memory.mjs): a file every
// new chat starts knowing, edited here.
let memoryDirty = false;
async function openMemory() {
  memoryDirty = false;
  $('memory-error').textContent = '';
  $('memory-text').value = '';
  $('memory-dialog').showModal();
  try {
    const r = await api('/api/memory');
    $('memory-text').value = r.text;
    $('memory-text').maxLength = r.max;
    $('memory-file').textContent = r.file.replace(/^\/Users\/[^/]+/, '~');
    memoryCount();
  } catch (err) {
    $('memory-error').textContent = err.message;
  }
}

function memoryCount() {
  const t = $('memory-text').value;
  const notes = t.split('\n').filter((l) => l.trim()).length;
  $('memory-count').textContent = notes ? `${notes} ${notes === 1 ? 'note' : 'notes'} · ${t.length.toLocaleString()} characters` : 'Nothing remembered';
  $('memory-clear').disabled = !t.trim();
}

$('memory').addEventListener('click', openMemory);
$('memory-text').addEventListener('input', () => {
  memoryDirty = true;
  memoryCount();
});
$('memory-clear').addEventListener('click', () => {
  if (!confirm('Forget everything? Every new chat will start knowing nothing. You can still Cancel after this.')) return;
  $('memory-text').value = '';
  memoryCount();
  $('memory-text').focus();
});
$('memory-cancel').addEventListener('click', () => $('memory-dialog').close());

// ---------- private chats ----------

// A private chat (lib/private.mjs) gets no memory and keeps none, isn't
// listed, and is deleted from its agent's store when this page leaves it:
// for another conversation, a new one, or by closing.
function renderPrivate() {
  const b = $('private');
  b.classList.toggle('hidden', !inChat() || !!ui.key || !!ui.group || ui.ask);
  b.classList.toggle('on', ui.private);
  b.setAttribute('aria-pressed', String(ui.private));
  $('end-private').classList.toggle('hidden', !ui.isPrivate || !(ui.key || ui.group));
  $('memory').classList.toggle('hidden', !inChat() || showingPrivate());
  // Shown in the same cases, give or take a private chat.
  renderAfterPick();
}

// The private sessions open now: the chat's, or every member's of a group.
function privateSessions() {
  if (!ui.isPrivate) return [];
  const list = ui.group ? groupMembers().map((m) => ({ agent: m.agent, sessionId: m.sessionId })) : [{ agent: ui.agent, sessionId: ui.sessionId }];
  return list.filter((x) => x.sessionId).map((x) => ({ ...x, dir: ui.group?.dir || ui.dir }));
}

function endPrivateChat() {
  const open = privateSessions();
  ui.isPrivate = false;
  for (const x of open) api('/api/private/end', x).catch(() => {});
}

$('private').addEventListener('click', () => {
  ui.private = !ui.private;
  renderPrivate();
  renderEmptyState();
  $('subtitle').textContent = subtitleFor();
  $('input').focus();
});

$('end-private').addEventListener('click', () => {
  if (!confirm(ui.group ? 'End these private chats? They are deleted now.' : 'End this private chat? It is deleted now.')) return;
  newConversation();
});

// Closing the page ends it too; the request has to outlive the page.
addEventListener('pagehide', () => {
  for (const x of privateSessions()) navigator.sendBeacon('/api/private/end', new Blob([JSON.stringify(x)], { type: 'application/json' }));
});
$('memory-form').addEventListener('submit', async (e) => {
  e.preventDefault();
  $('memory-save').disabled = true;
  try {
    await api('/api/memory', { text: $('memory-text').value });
    $('memory-dialog').close();
  } catch (err) {
    $('memory-error').textContent = err.message;
  } finally {
    $('memory-save').disabled = false;
  }
});

function renderFolderEditor() {
  const dirs = chatDirs();
  $('folder-own').textContent = ui.dir ? folderName(ui.dir) : 'its own folder';
  const cur = $('folder-current');
  cur.innerHTML = '';
  if (!dirs.length) cur.appendChild(el('span', 'muted', 'No other folders yet'));
  for (const d of dirs) {
    const row = el('div', 'folder-row');
    const rm = el('button', 'tag-forget', '×');
    rm.type = 'button';
    rm.title = 'Remove';
    rm.setAttribute('aria-label', `Remove ${folderName(d)}`);
    rm.onclick = () => setDirs(dirs.filter((x) => x !== d));
    row.append(el('span', 'folder-name', folderName(d)), el('span', 'muted folder-path', d), rm);
    cur.appendChild(row);
  }
  // The projects under the project roots; any other folder by path.
  const projects = ui.projects.filter((p) => p.inRoot && p.dir !== ui.dir && !dirs.includes(p.dir));
  fillSelect($('folder-add'), [['', 'Add a project…'], ...projects.map((p) => [p.dir, p.name]), ['__other__', 'Other folder…']], '');
}

// A transcript line, so a change is never silent.
function folderNotice(suffix) {
  const dirs = chatDirs();
  const text = dirs.length ? `Also working in ${dirs.map(folderName).join(', ')}` : `Working in ${folderName(ui.dir || '')} only`;
  upsert({ id: 'folders-' + randomId(), kind: 'notice', text: suffix ? `${text} (${suffix})` : text });
}

// Applies from the next message. In an open chat it is saved for the chat
// right away, like the pickers, and put back if the server refuses it.
function setDirs(dirs) {
  if (!ui.key) {
    ui.draftDirs = dirs;
    renderFolders();
    return;
  }
  const before = ui.settings;
  ui.settings = { ...ui.settings, dirs };
  renderFolders();
  folderNotice('from the next message');
  if (!ui.sessionId) return;
  api('/api/settings', { agent: ui.agent, sessionId: ui.sessionId, dir: ui.dir, ...currentPick() }).catch((err) => {
    alert(err.message);
    if (ui.settings?.dirs === dirs) {
      ui.settings = before;
      renderFolders();
    }
  });
}

$('folders').addEventListener('click', () => {
  renderFolderEditor();
  $('folder-dialog').showModal();
});

$('folder-add').addEventListener('change', () => {
  let d = $('folder-add').value;
  if (d === '__other__') d = prompt('Absolute path of the folder on the host:', '')?.trim().replace(/(.)\/+$/, '$1');
  if (d && d !== ui.dir && !chatDirs().includes(d)) setDirs([...chatDirs(), d]);
  else renderFolderEditor();
});

$('folder-form').addEventListener('submit', (e) => {
  e.preventDefault();
  $('folder-dialog').close();
});

$('model').addEventListener('change', async () => {
  const before = ui.settings;
  // Keeps the effort if the new model offers it; fillEfforts falls back otherwise.
  if (ui.key) ui.settings = { ...ui.settings, model: $('model').value || null };
  await fillEfforts();
  pickChanged(before);
});
$('effort').addEventListener('change', () => pickChanged());

// ---------- composer ----------

const input = $('input');
function autosize() {
  input.style.height = 'auto';
  input.style.height = Math.min(input.scrollHeight, window.innerHeight * 0.4) + 'px';
}
input.addEventListener('input', autosize);
input.addEventListener('keydown', (e) => {
  if (commandMenuKey(e)) return;
  if (e.key === 'Enter' && !e.shiftKey && !e.isComposing && !matchMedia('(pointer: coarse)').matches) {
    e.preventDefault();
    $('composer').requestSubmit();
  }
  // Backspace in an empty box takes back the last quote.
  if (e.key === 'Backspace' && !input.value && input.selectionStart === 0 && quotes.length) {
    e.preventDefault();
    removeQuote(quotes.length - 1);
  }
});

// ---------- quoting ----------

// Selecting text anywhere in the conversation shows a Quote button beside
// the selection; a reply can also be quoted whole from its own button. Quotes
// wait above the message box and go out as Markdown blockquotes ahead of
// what was typed, which every agent reads as quoted text. They stay put
// across chats like the typed text does, and are cleared once sent.
const quotes = [];
const QUOTE_ICON = '<svg viewBox="0 0 24 24" width="14" height="14" fill="currentColor" aria-hidden="true"><path d="M7.2 6C4.9 7.3 3.5 9.6 3.5 12.6V18h6v-6H6.6c0-1.9.9-3.3 2.6-4.3zm10 0c-2.3 1.3-3.7 3.6-3.7 6.6V18h6v-6h-2.9c0-1.9.9-3.3 2.6-4.3z"/></svg>';

const quoteLines = (text) => text.split('\n').map((l) => (l.trim() ? '> ' + l : '>')).join('\n');

// The message as sent: each quote as its own blockquote, then the typed text.
function composedText() {
  return [...quotes.map(quoteLines), input.value.trim()].filter(Boolean).join('\n\n');
}

function addQuote(text) {
  const q = text.replace(/\r/g, '').replace(/[ \t]+\n/g, '\n').replace(/\n{3,}/g, '\n\n').trim();
  if (!q) return;
  quotes.push(q);
  renderQuotes();
  $('announcement').textContent = 'Quoted in your message';
  input.focus({ preventScroll: true });
}

function removeQuote(i) {
  quotes.splice(i, 1);
  renderQuotes();
  input.focus({ preventScroll: true });
}

function clearQuotes() {
  quotes.length = 0;
  renderQuotes();
}

function renderQuotes() {
  const box = $('quotes');
  box.replaceChildren();
  box.classList.toggle('hidden', !quotes.length);
  quotes.forEach((q, i) => {
    const chip = el('div', 'quote-chip');
    const mark = el('span', 'quote-chip-mark');
    mark.innerHTML = QUOTE_ICON;
    const text = el('blockquote', 'quote-chip-text', q);
    const rm = el('button', 'quote-chip-remove', '×');
    rm.type = 'button';
    rm.title = 'Remove quote';
    rm.setAttribute('aria-label', `Remove quote ${i + 1}: ${q.slice(0, 60)}`);
    rm.addEventListener('click', () => removeQuote(i));
    chip.append(mark, text, rm);
    box.appendChild(chip);
  });
}

// The floating Quote button follows a selection inside the conversation.
const quoteSel = el('button', 'quote-selection hidden');
quoteSel.type = 'button';
quoteSel.innerHTML = `${QUOTE_ICON}<span>Quote</span>`;
quoteSel.title = 'Quote the selected text in your message';
document.body.appendChild(quoteSel);
// Keeps the selection (and the page's focus) while the button is pressed.
quoteSel.addEventListener('pointerdown', (e) => e.preventDefault());
quoteSel.addEventListener('click', () => {
  const text = selectedQuote();
  hideQuoteSel();
  if (!text) return;
  getSelection().removeAllRanges();
  addQuote(text);
});

// The selected text when the selection lies in the conversation, else ''.
function selectedQuote() {
  const sel = getSelection();
  if (!sel || sel.isCollapsed || !sel.rangeCount) return '';
  const box = $('messages');
  const inside = (n) => n && box.contains(n.nodeType === 1 ? n : n.parentElement);
  if (!inside(sel.anchorNode) || !inside(sel.focusNode)) return '';
  return sel.toString().trim();
}

function hideQuoteSel() {
  quoteSel.classList.add('hidden');
}

let quoteSelRaf = 0;
function placeQuoteSel() {
  quoteSelRaf ||= requestAnimationFrame(() => {
    quoteSelRaf = 0;
    if (!selectedQuote()) return hideQuoteSel();
    const range = getSelection().getRangeAt(0);
    const rects = [...range.getClientRects()].filter((r) => r.width || r.height);
    if (!rects.length) return hideQuoteSel();
    const area = $('messages').getBoundingClientRect();
    // Phones draw their own menu above a selection, so this one goes below.
    const below = matchMedia('(pointer: coarse)').matches;
    const edge = below ? rects[rects.length - 1] : rects[0];
    quoteSel.classList.remove('hidden');
    const w = quoteSel.offsetWidth;
    const h = quoteSel.offsetHeight;
    let top = below ? edge.bottom + 10 : edge.top - h - 8;
    // Off the visible part of the conversation: keep it at the nearer edge.
    top = Math.max(area.top + 6, Math.min(top, area.bottom - h - 6));
    const left = Math.max(8, Math.min(edge.left + edge.width / 2 - w / 2, innerWidth - w - 8));
    quoteSel.style.transform = `translate(${Math.round(left)}px, ${Math.round(top)}px)`;
  });
}

document.addEventListener('selectionchange', placeQuoteSel);
// Captured, so the columns of a several-agent chat move it too.
document.addEventListener('scroll', () => {
  if (!quoteSel.classList.contains('hidden')) placeQuoteSel();
}, { capture: true, passive: true });
addEventListener('resize', () => {
  if (!quoteSel.classList.contains('hidden')) placeQuoteSel();
});
document.addEventListener('keydown', (e) => {
  if (e.key === 'Escape' && !quoteSel.classList.contains('hidden')) hideQuoteSel();
});

// A user message shows quoted lines (`> …`) as quotes, the rest as typed.
function userText(text) {
  const frag = document.createDocumentFragment();
  let run = [];
  let quoted = null;
  const flush = () => {
    const body = run.join('\n').replace(/^\n+|\n+$/g, '');
    if (body) frag.appendChild(el(quoted ? 'blockquote' : 'div', quoted ? 'msg-quote' : 'msg-text', body));
    run = [];
  };
  for (const line of text.split('\n')) {
    const m = /^>(?: |$)(.*)$/.exec(line);
    if (!!m !== quoted) {
      flush();
      quoted = !!m;
    }
    run.push(m ? m[1] : line);
  }
  flush();
  return frag;
}

// ---------- voice input ----------

// The microphone button dictates into the message box through the browser's
// own speech recognition. Chrome and Safari send the audio to Google or
// Apple for that; Firefox has no recognition, so it never shows the button.
// Browsers only open the microphone on https:// or localhost, so over plain
// http the button explains that instead of listening. Words appear as they
// are recognised, after whatever was already typed, and nothing is sent
// until Send is pressed.
const Recognition = window.SpeechRecognition || window.webkitSpeechRecognition;
const voice = { rec: null, base: '', finals: '' }; // rec is set while listening

function voiceNote(text) {
  $('voice-note').textContent = text;
  $('voice-note').classList.toggle('hidden', !text);
  if (text) $('announcement').textContent = text;
}

function setListening(on) {
  $('mic').setAttribute('aria-pressed', String(on));
  $('mic').title = on ? 'Stop dictating' : 'Dictate (your browser recognises the speech)';
  if (on) input.placeholder = 'Listening…';
  else if (input.placeholder === 'Listening…') input.placeholder = composerPlaceholder(ui.running, ui.running && !ui.waiting);
}

const VOICE_ERRORS = {
  'not-allowed': "Microphone access was blocked. Allow it for this site in the browser's settings, then try again.",
  'service-not-allowed': "This browser doesn't allow speech recognition here.",
  'audio-capture': 'No microphone was found.',
  network: 'Speech recognition needs the internet: the browser sends the audio to its vendor to recognise it.',
};

function startVoice() {
  if (!window.isSecureContext) {
    voiceNote('Voice input needs HTTPS: browsers only open the microphone on a secure page. Open agentdeck through `tailscale serve` (see docs/REFERENCE.md, Voice input).');
    return;
  }
  voiceNote('');
  const rec = new Recognition();
  rec.lang = navigator.language || 'en-US';
  rec.continuous = true;
  rec.interimResults = true;
  voice.rec = rec;
  voice.base = input.value && !/\s$/.test(input.value) ? input.value + ' ' : input.value;
  voice.finals = '';
  setListening(true);
  rec.onresult = (e) => {
    if (voice.rec !== rec) return;
    // Rebuilt from the whole list every time: Safari re-sends earlier
    // results, Chrome only the changed tail, and both keep the list whole.
    let finals = '';
    let interim = '';
    for (const r of e.results) {
      if (r.isFinal) finals += r[0].transcript;
      else interim += r[0].transcript;
    }
    voice.finals = finals;
    input.value = voice.base + finals + interim;
    autosize();
    input.scrollTop = input.scrollHeight;
  };
  rec.onerror = (e) => {
    if (voice.rec !== rec) return;
    if (e.error === 'no-speech' || e.error === 'aborted') return;
    voiceNote(VOICE_ERRORS[e.error] || `Voice input failed (${e.error}).`);
  };
  rec.onend = () => {
    if (voice.rec !== rec) return;
    voice.rec = null;
    input.value = voice.base + voice.finals;
    autosize();
    setListening(false);
    input.focus({ preventScroll: true });
  };
  try {
    rec.start();
  } catch (err) {
    voice.rec = null;
    setListening(false);
    voiceNote(`Voice input failed (${err.message}).`);
  }
}

// `keep` leaves the box as it is (words recognised but not yet final
// included), for when the message is being sent right now.
function stopVoice({ keep = false } = {}) {
  const rec = voice.rec;
  if (!rec) return;
  if (keep) {
    voice.rec = null;
    setListening(false);
    rec.abort();
  } else rec.stop();
}

if (Recognition) {
  $('mic').classList.remove('hidden');
  $('mic').addEventListener('click', () => (voice.rec ? stopVoice() : startVoice()));
  window.addEventListener('pagehide', () => stopVoice({ keep: true }));
}

// ---------- skills and commands ----------

// Typing `/` at the start of a message lists the agent's skills and slash
// commands for this folder; picking one puts `/name ` in the box, and the
// agent runs it when the message is sent (see lib/commands.mjs). Lists are
// cached per agent and folder for a minute, like the server's.
const commandLists = new Map(); // 'agent\ndir' -> { at, promise, list, error }
const cmdMenu = { query: null, shown: [], active: 0, dismissed: null };

// A list that failed to load is asked for again after a few seconds.
function loadCommands(agent, dir) {
  const k = agent + '\n' + dir;
  const hit = commandLists.get(k);
  if (hit && Date.now() - hit.at < 60_000) return hit;
  const entry = { at: Date.now(), list: hit?.list || null, error: null };
  entry.promise = api(`/api/commands?agent=${encodeURIComponent(agent)}&dir=${encodeURIComponent(dir)}`).then(
    (list) => (entry.list = list),
    (err) => {
      entry.at = Date.now() - 55_000;
      entry.error = err.message;
      return (entry.list ||= []);
    },
  );
  commandLists.set(k, entry);
  return entry;
}

// The name being typed after a leading `/`, or null when the caret isn't in
// a message's first word or that word doesn't start with `/`.
function typedCommand() {
  if (input.selectionStart !== input.selectionEnd) return null;
  const m = /^\/([^\s/]*)$/.exec(input.value.slice(0, input.selectionStart));
  return m ? m[1] : null;
}

// Names (and aliases) that start with what's typed come first, then ones
// that contain it, then ones whose description does.
function matchCommands(list, q) {
  const s = q.toLowerCase();
  const names = (c) => [c.name, ...(c.aliases || [])].map((n) => n.toLowerCase());
  const starts = list.filter((c) => names(c).some((n) => n.startsWith(s)));
  const contains = list.filter((c) => !starts.includes(c) && names(c).some((n) => n.includes(s)));
  const described = s.length < 3 ? [] : list.filter((c) => !starts.includes(c) && !contains.includes(c) && c.description.toLowerCase().includes(s));
  return [...starts, ...contains, ...described];
}

async function updateCommandMenu() {
  const q = typedCommand();
  if (q !== cmdMenu.dismissed) cmdMenu.dismissed = null;
  if (q === null || q === cmdMenu.dismissed || !ui.dir || !ui.agent) return hideCommandMenu();
  const agent = ui.agent;
  const dir = ui.dir;
  const entry = loadCommands(agent, dir);
  if (!entry.list) {
    cmdMenu.query = null;
    showCommandMenu();
    $('command-menu').replaceChildren(el('div', 'cmd-empty', 'Loading skills…'));
    await entry.promise;
    if (ui.agent === agent && ui.dir === dir) updateCommandMenu();
    return;
  }
  if (q === cmdMenu.query && !$('command-menu').classList.contains('hidden')) return;
  cmdMenu.query = q;
  cmdMenu.shown = matchCommands(entry.list, q);
  cmdMenu.active = 0;
  if (cmdMenu.shown.length) {
    showCommandMenu();
    renderCommandMenu();
  } else if (!entry.list.length && !q) {
    showCommandMenu();
    const why = entry.error ? `Could not load skills: ${entry.error}` : `${agentLabel(agent)} has no skills or commands here.`;
    $('command-menu').replaceChildren(el('div', 'cmd-empty', why));
  } else {
    hideCommandMenu();
  }
}

function showCommandMenu() {
  $('command-menu').classList.remove('hidden');
  input.setAttribute('aria-expanded', 'true');
}

function hideCommandMenu() {
  cmdMenu.query = null;
  cmdMenu.shown = [];
  $('command-menu').classList.add('hidden');
  input.setAttribute('aria-expanded', 'false');
  input.removeAttribute('aria-activedescendant');
}

function renderCommandMenu() {
  const box = $('command-menu');
  box.replaceChildren();
  cmdMenu.shown.forEach((c, i) => {
    const row = el('div', 'cmd' + (i === cmdMenu.active ? ' active' : ''));
    row.id = 'cmd-' + i;
    row.setAttribute('role', 'option');
    row.setAttribute('aria-selected', String(i === cmdMenu.active));
    const head = el('div', 'cmd-head');
    head.appendChild(el('span', 'cmd-name', '/' + c.name));
    if (c.hint) head.appendChild(el('span', 'cmd-hint', c.hint));
    row.appendChild(head);
    if (c.description) {
      const desc = el('div', 'cmd-desc', c.description);
      desc.title = c.description;
      row.appendChild(desc);
    }
    // Keeps the caret in the message box.
    row.addEventListener('mousedown', (e) => e.preventDefault());
    row.addEventListener('click', () => pickCommand(c));
    box.appendChild(row);
  });
  input.setAttribute('aria-activedescendant', 'cmd-' + cmdMenu.active);
  box.children[cmdMenu.active]?.scrollIntoView({ block: 'nearest' });
}

// Replaces the first word with `/name ` and leaves the caret after it, for
// the arguments.
function pickCommand(c) {
  const rest = input.value.slice(input.selectionStart).replace(/^\S*\s*/, '');
  input.value = `/${c.name} ${rest}`;
  const caret = c.name.length + 2;
  input.setSelectionRange(caret, caret);
  hideCommandMenu();
  autosize();
  input.focus();
}

// Arrow keys move through the open menu, Enter or Tab picks, Escape closes it
// until the typed name changes. Returns whether the key was used.
function commandMenuKey(e) {
  if ($('command-menu').classList.contains('hidden') || e.isComposing) return false;
  const n = cmdMenu.shown.length;
  if (e.key === 'Escape') {
    cmdMenu.dismissed = typedCommand();
    hideCommandMenu();
  } else if (!n) {
    return false;
  } else if (e.key === 'ArrowDown' || e.key === 'ArrowUp') {
    cmdMenu.active = (cmdMenu.active + (e.key === 'ArrowDown' ? 1 : -1) + n) % n;
    renderCommandMenu();
  } else if ((e.key === 'Enter' && !e.shiftKey) || e.key === 'Tab') {
    pickCommand(cmdMenu.shown[cmdMenu.active]);
  } else {
    return false;
  }
  e.preventDefault();
  e.stopPropagation();
  return true;
}

input.addEventListener('input', updateCommandMenu);
input.addEventListener('click', updateCommandMenu);
input.addEventListener('keyup', (e) => {
  if (['ArrowLeft', 'ArrowRight', 'Home', 'End'].includes(e.key)) updateCommandMenu();
});
document.addEventListener('pointerdown', (e) => {
  if (!$('composer').contains(e.target)) hideCommandMenu();
});

// ---------- image attachments ----------

const MAX_EDGE = 1568; // larger images are downscaled; the API resizes them anyway
const MAX_BYTES = 3 * 1024 * 1024;
const MAX_ATTACH = 10;
// { mediaType, data (base64) }, plus, once marked up, `original` (the image
// before any marks) and `marks` (so the marks stay editable).
const attachments = [];

const dataUrl = (img) => `data:${img.mediaType};base64,${img.data}`;

const PEN_ICON = '<svg viewBox="0 0 24 24" width="12" height="12" fill="none" stroke="currentColor" stroke-width="2.2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M4 20c2.5-.2 4-1.2 5.2-2.4L19 7.8a2.1 2.1 0 0 0-3-3L6.2 14.6C5 15.8 4.2 17.4 4 20Z"/></svg>';

function renderAttachments() {
  const box = $('attachments');
  box.innerHTML = '';
  box.classList.toggle('hidden', !attachments.length);
  attachments.forEach((a, i) => {
    const wrap = el('div', 'attachment');
    const open = el('button', 'attachment-open');
    open.type = 'button';
    const marked = !!a.marks?.length;
    open.title = marked ? 'Edit marks' : 'Mark up';
    open.setAttribute('aria-label', `${marked ? 'Edit marks on' : 'Mark up'} image ${i + 1}`);
    const img = el('img');
    img.src = dataUrl(a);
    img.alt = '';
    const chip = el('span', 'attachment-mark' + (marked ? ' marked' : ''));
    chip.innerHTML = PEN_ICON;
    open.append(img, chip);
    open.addEventListener('click', () => openMarkup(a));
    const rm = el('button', 'attachment-remove', '×');
    rm.type = 'button';
    rm.title = 'Remove';
    rm.setAttribute('aria-label', `Remove image ${i + 1}`);
    rm.addEventListener('click', () => {
      attachments.splice(i, 1);
      renderAttachments();
    });
    wrap.append(open, rm);
    box.appendChild(wrap);
  });
}

// ---------- marking up an attached image ----------
// Marks are kept as shapes in the image's own pixels and drawn over it on a
// canvas; Done flattens them into the attachment, keeping the original and
// the shapes so the marks can be edited again before sending.

const MARK_COLORS = [
  { name: 'Red', value: '#f03e3e' },
  { name: 'Yellow', value: '#ffd43b' },
  { name: 'Blue', value: '#2f80ed' },
  { name: 'White', value: '#ffffff' },
  { name: 'Black', value: '#1b1e28' },
];
const MARK_HINTS = {
  pen: 'Drag to draw',
  box: 'Drag to frame an area',
  arrow: 'Drag from the tail to the tip',
  text: 'Tap where the label goes',
};
const mk = {
  tool: 'pen',
  color: MARK_COLORS[0].value,
  target: null, // the attachment being marked up
  base: null, // its original image, decoded
  marks: [],
  start: [], // `marks` as the editor opened, to tell whether anything changed
  history: [], // earlier `marks` arrays, for Undo
  draft: null, // the shape being drawn
  pointer: null,
  textAt: null, // where a label being typed goes, in image pixels
  frame: 0,
};
const mkCanvas = $('markup-canvas');
const mkCtx = mkCanvas.getContext('2d');

// Stroke width and label size follow the image, so marks look the same on a
// phone screenshot and a large one, but never get thinner or smaller on
// screen than is comfortable to see while drawing (a label at least the 16px
// its text box needs, so what you type is the size it comes out).
const shownScale = () => mkCanvas.getBoundingClientRect().width / mkCanvas.width || 1;
const markWidth = () => Math.max(3, Math.round(Math.max(mkCanvas.width, mkCanvas.height) / 260), Math.round(2.5 / shownScale()));
const labelSize = () => Math.max(16, Math.round(Math.max(mkCanvas.width, mkCanvas.height) / 34), Math.ceil(16 / shownScale()));
// The thin outline that keeps a mark readable on light and dark images.
const haloFor = (color) => (color === '#ffffff' || color === '#ffd43b' ? 'rgba(20, 22, 30, .55)' : 'rgba(255, 255, 255, .75)');

function tracePen(ctx, pts) {
  ctx.beginPath();
  ctx.moveTo(pts[0].x, pts[0].y);
  if (pts.length === 1) ctx.lineTo(pts[0].x + 0.01, pts[0].y);
  for (let i = 1; i < pts.length - 1; i++) {
    const mid = { x: (pts[i].x + pts[i + 1].x) / 2, y: (pts[i].y + pts[i + 1].y) / 2 };
    ctx.quadraticCurveTo(pts[i].x, pts[i].y, mid.x, mid.y);
  }
  if (pts.length > 1) ctx.lineTo(pts.at(-1).x, pts.at(-1).y);
}

function traceArrow(ctx, m) {
  const ang = Math.atan2(m.y1 - m.y0, m.x1 - m.x0);
  const head = Math.min(m.w * 4.5, Math.hypot(m.x1 - m.x0, m.y1 - m.y0) * 0.6);
  ctx.beginPath();
  ctx.moveTo(m.x0, m.y0);
  ctx.lineTo(m.x1, m.y1);
  for (const side of [-1, 1]) {
    ctx.moveTo(m.x1, m.y1);
    ctx.lineTo(m.x1 - head * Math.cos(ang + side * 0.5), m.y1 - head * Math.sin(ang + side * 0.5));
  }
}

function drawMark(ctx, m) {
  ctx.lineCap = 'round';
  ctx.lineJoin = 'round';
  if (m.type === 'text') {
    ctx.font = `700 ${m.size}px -apple-system, BlinkMacSystemFont, "Segoe UI", sans-serif`;
    ctx.textBaseline = 'middle';
    ctx.lineWidth = Math.max(3, m.size / 5);
    ctx.strokeStyle = haloFor(m.color);
    ctx.strokeText(m.text, m.x, m.y);
    ctx.fillStyle = m.color;
    ctx.fillText(m.text, m.x, m.y);
    return;
  }
  const trace = () => {
    if (m.type === 'pen') tracePen(ctx, m.pts);
    else if (m.type === 'arrow') traceArrow(ctx, m);
    else {
      ctx.beginPath();
      ctx.roundRect(Math.min(m.x0, m.x1), Math.min(m.y0, m.y1), Math.abs(m.x1 - m.x0), Math.abs(m.y1 - m.y0), m.w);
    }
  };
  trace();
  ctx.strokeStyle = haloFor(m.color);
  ctx.lineWidth = m.w + Math.max(2, m.w * 0.7);
  ctx.stroke();
  ctx.strokeStyle = m.color;
  ctx.lineWidth = m.w;
  ctx.stroke();
}

function renderMarks(ctx, marks) {
  ctx.clearRect(0, 0, ctx.canvas.width, ctx.canvas.height);
  ctx.drawImage(mk.base, 0, 0, ctx.canvas.width, ctx.canvas.height);
  for (const m of marks) drawMark(ctx, m);
}

function redrawMarkup() {
  cancelAnimationFrame(mk.frame);
  mk.frame = requestAnimationFrame(() => renderMarks(mkCtx, mk.draft ? [...mk.marks, mk.draft] : mk.marks));
}

function syncMarkupControls() {
  $('markup-undo').disabled = !mk.history.length;
  $('markup-clear').disabled = !mk.marks.length;
  $('markup-hint').textContent = MARK_HINTS[mk.tool];
  for (const b of document.querySelectorAll('.markup-tool')) b.setAttribute('aria-pressed', String(b.dataset.tool === mk.tool));
  for (const b of $('markup-colors').children) b.setAttribute('aria-pressed', String(b.dataset.color === mk.color));
}

function commitMarks(next) {
  mk.history.push(mk.marks);
  mk.marks = next;
  syncMarkupControls();
  redrawMarkup();
}

// Sizes the canvas on screen to fit the space between the two bars.
function fitMarkupCanvas() {
  const stage = $('markup-stage');
  const scale = Math.min(1, (stage.clientWidth - 16) / mkCanvas.width, (stage.clientHeight - 16) / mkCanvas.height);
  mkCanvas.style.width = `${Math.max(1, Math.floor(mkCanvas.width * scale))}px`;
  mkCanvas.style.height = `${Math.max(1, Math.floor(mkCanvas.height * scale))}px`;
  if (mk.textAt) placeTextInput();
}
new ResizeObserver(() => $('markup').open && fitMarkupCanvas()).observe($('markup-stage'));

function toImagePoint(e) {
  const r = mkCanvas.getBoundingClientRect();
  return {
    x: Math.max(0, Math.min(mkCanvas.width, ((e.clientX - r.left) / r.width) * mkCanvas.width)),
    y: Math.max(0, Math.min(mkCanvas.height, ((e.clientY - r.top) / r.height) * mkCanvas.height)),
  };
}

async function openMarkup(att) {
  const src = att.original || att;
  const img = new Image();
  img.src = dataUrl(src);
  try {
    await img.decode();
  } catch {
    alert("Couldn't open that image for marking up.");
    return;
  }
  const marks = att.marks ? [...att.marks] : [];
  Object.assign(mk, { target: att, base: img, marks, start: marks, history: [], draft: null, pointer: null });
  mkCanvas.width = img.naturalWidth;
  mkCanvas.height = img.naturalHeight;
  closeTextInput(false);
  $('markup').showModal();
  fitMarkupCanvas();
  syncMarkupControls();
  renderMarks(mkCtx, mk.marks);
  document.querySelector(`.markup-tool[data-tool="${mk.tool}"]`).focus();
}

const markupChanged = () => mk.marks !== mk.start;

function cancelMarkup() {
  if (markupChanged() && !confirm('Discard the changes to your marks?')) return;
  $('markup').close();
}

// Flattens the marks into the attachment. A JPEG stays a JPEG; anything else
// becomes a PNG unless that would be too large to send.
async function finishMarkup() {
  closeTextInput(true);
  const att = mk.target;
  const original = att.original || { mediaType: att.mediaType, data: att.data };
  if (!mk.marks.length) {
    Object.assign(att, original);
    delete att.original;
    delete att.marks;
  } else {
    $('markup-done').disabled = true;
    try {
      const out = document.createElement('canvas');
      out.width = mkCanvas.width;
      out.height = mkCanvas.height;
      const ctx = out.getContext('2d');
      let type = original.mediaType === 'image/jpeg' ? 'image/jpeg' : 'image/png';
      const encode = async (t) => {
        if (t === 'image/jpeg') {
          ctx.fillStyle = '#fff'; // JPEG has no transparency
          ctx.fillRect(0, 0, out.width, out.height);
          ctx.drawImage(mk.base, 0, 0);
          for (const m of mk.marks) drawMark(ctx, m);
        } else renderMarks(ctx, mk.marks);
        const blob = await new Promise((resolve) => out.toBlob(resolve, t, 0.9));
        if (!blob) throw new Error("Couldn't save the marked-up image.");
        return blob;
      };
      let blob = await encode(type);
      if (blob.size > MAX_BYTES && type === 'image/png') blob = await encode((type = 'image/jpeg'));
      Object.assign(att, { mediaType: type, data: (await readAsDataUrl(blob)).split(',')[1], original, marks: mk.marks });
    } catch (err) {
      alert(err.message);
      return;
    } finally {
      $('markup-done').disabled = false;
    }
  }
  $('markup').close();
  renderAttachments();
}

// ----- labels: an input over the image where the label will be drawn -----

function placeTextInput() {
  const t = $('markup-text');
  const r = mkCanvas.getBoundingClientRect();
  const s = $('markup-stage').getBoundingClientRect();
  const k = r.width / mkCanvas.width;
  const left = r.left - s.left + mk.textAt.x * k;
  t.style.fontSize = `${labelSize() * k}px`; // at least 16px, which keeps iOS from zooming
  t.style.color = mk.color;
  t.style.left = `${left}px`;
  t.style.top = `${r.top - s.top + mk.textAt.y * k}px`;
  // Stays inside the stage: a box past its edge would scroll the editor.
  t.style.width = `${Math.max(48, Math.min(s.width * 0.6, s.width - left - 8))}px`;
}

function openTextInput(at) {
  mk.textAt = at;
  const t = $('markup-text');
  t.value = '';
  t.classList.remove('hidden');
  placeTextInput();
  t.focus({ preventScroll: true });
}

function closeTextInput(commit) {
  const t = $('markup-text');
  const at = mk.textAt;
  mk.textAt = null;
  t.classList.add('hidden');
  const text = t.value.trim();
  t.value = '';
  if (commit && at && text) commitMarks([...mk.marks, { type: 'text', color: mk.color, x: at.x, y: at.y, size: labelSize(), text }]);
}

$('markup-text').addEventListener('keydown', (e) => {
  if (e.key === 'Enter' && !e.isComposing) {
    e.preventDefault();
    closeTextInput(true);
  } else if (e.key === 'Escape') {
    e.preventDefault();
    e.stopPropagation();
    closeTextInput(false);
  }
});
$('markup-text').addEventListener('blur', () => closeTextInput(true));

// ----- drawing -----

mkCanvas.addEventListener('pointerdown', (e) => {
  if (mk.pointer !== null || e.button > 0) return;
  e.preventDefault();
  if (mk.textAt) {
    closeTextInput(true);
    return;
  }
  const p = toImagePoint(e);
  if (mk.tool === 'text') {
    openTextInput(p);
    return;
  }
  mk.pointer = e.pointerId;
  mkCanvas.setPointerCapture(e.pointerId);
  const w = markWidth();
  mk.draft = mk.tool === 'pen' ? { type: 'pen', color: mk.color, w, pts: [p] } : { type: mk.tool, color: mk.color, w, x0: p.x, y0: p.y, x1: p.x, y1: p.y };
  redrawMarkup();
});
mkCanvas.addEventListener('pointermove', (e) => {
  if (e.pointerId !== mk.pointer || !mk.draft) return;
  const events = e.getCoalescedEvents?.() || [e];
  if (mk.draft.type === 'pen') for (const ce of events) mk.draft.pts.push(toImagePoint(ce));
  else Object.assign(mk.draft, (({ x, y }) => ({ x1: x, y1: y }))(toImagePoint(e)));
  redrawMarkup();
});
function endStroke(e) {
  if (e.pointerId !== mk.pointer) return;
  mk.pointer = null;
  const d = mk.draft;
  mk.draft = null;
  if (!d) return;
  // A box or arrow too small to see is a stray tap; a tap with the pen is a dot.
  const k = mkCanvas.width / mkCanvas.getBoundingClientRect().width;
  if (e.type === 'pointercancel' || (d.type !== 'pen' && Math.hypot(d.x1 - d.x0, d.y1 - d.y0) < 6 * k)) redrawMarkup();
  else commitMarks([...mk.marks, d]);
}
mkCanvas.addEventListener('pointerup', endStroke);
mkCanvas.addEventListener('pointercancel', endStroke);

// ----- controls -----

for (const c of MARK_COLORS) {
  const b = el('button', 'markup-color');
  b.type = 'button';
  b.dataset.color = c.value;
  b.style.setProperty('--swatch', c.value);
  b.setAttribute('aria-label', c.name);
  b.title = c.name;
  $('markup-colors').appendChild(b);
}
$('markup-colors').addEventListener('click', (e) => {
  const b = e.target.closest('.markup-color');
  if (!b) return;
  mk.color = b.dataset.color;
  syncMarkupControls();
});
for (const b of document.querySelectorAll('.markup-tool')) {
  b.addEventListener('click', () => {
    closeTextInput(true);
    mk.tool = b.dataset.tool;
    syncMarkupControls();
  });
}
$('markup-undo').addEventListener('click', () => {
  if (!mk.history.length) return;
  mk.marks = mk.history.pop();
  syncMarkupControls();
  redrawMarkup();
});
$('markup-clear').addEventListener('click', () => {
  closeTextInput(false);
  if (mk.marks.length) commitMarks([]); // Undo brings them back
});
$('markup-cancel').addEventListener('click', cancelMarkup);
$('markup-done').addEventListener('click', finishMarkup);
$('markup').addEventListener('cancel', (e) => {
  e.preventDefault(); // Escape asks before throwing marks away
  cancelMarkup();
});
$('markup').addEventListener('close', () => {
  cancelAnimationFrame(mk.frame);
  closeTextInput(false);
  Object.assign(mk, { target: null, base: null, marks: [], history: [], draft: null, pointer: null });
});
$('markup').addEventListener('keydown', (e) => {
  if (e.target === $('markup-text')) return;
  if ((e.metaKey || e.ctrlKey) && e.key.toLowerCase() === 'z' && !e.shiftKey) {
    e.preventDefault();
    $('markup-undo').click();
    return;
  }
  if (e.metaKey || e.ctrlKey || e.altKey) return;
  const tool = { p: 'pen', b: 'box', a: 'arrow', t: 'text' }[e.key.toLowerCase()];
  if (tool) document.querySelector(`.markup-tool[data-tool="${tool}"]`).click();
});

function readAsDataUrl(blob) {
  return new Promise((resolve, reject) => {
    const r = new FileReader();
    r.onload = () => resolve(r.result);
    r.onerror = () => reject(r.error);
    r.readAsDataURL(blob);
  });
}

// Keeps small supported images as they are; otherwise redraws through a canvas.
async function prepareImage(file) {
  const supported = ['image/png', 'image/jpeg', 'image/gif', 'image/webp'].includes(file.type);
  const bitmap = await createImageBitmap(file).catch(() => null);
  if (supported && file.size <= MAX_BYTES && (!bitmap || Math.max(bitmap.width, bitmap.height) <= MAX_EDGE)) {
    bitmap?.close();
    return { mediaType: file.type, data: (await readAsDataUrl(file)).split(',')[1] };
  }
  if (!bitmap) throw new Error(`Can't read ${file.name || 'that file'} as an image`);
  const scale = Math.min(1, MAX_EDGE / Math.max(bitmap.width, bitmap.height));
  const canvas = document.createElement('canvas');
  canvas.width = Math.round(bitmap.width * scale);
  canvas.height = Math.round(bitmap.height * scale);
  const ctx = canvas.getContext('2d');
  ctx.fillStyle = '#fff'; // JPEG has no transparency
  ctx.fillRect(0, 0, canvas.width, canvas.height);
  ctx.drawImage(bitmap, 0, 0, canvas.width, canvas.height);
  bitmap.close();
  const out = await new Promise((resolve) => canvas.toBlob(resolve, 'image/jpeg', 0.88));
  return { mediaType: 'image/jpeg', data: (await readAsDataUrl(out)).split(',')[1] };
}

// Puts `text` at the cursor, with a space on either side where needed.
function insertAtCursor(text) {
  const { selectionStart: a, selectionEnd: b, value } = input;
  const before = a && !/\s$/.test(value.slice(0, a)) ? ' ' : '';
  const after = /^\s/.test(value.slice(b)) ? '' : ' ';
  input.setRangeText(before + text + after, a, b, 'end');
  input.dispatchEvent(new Event('input'));
}

// Copies a file to the host and puts its path there in the message.
async function uploadFile(file) {
  const placeholder = `[uploading ${file.name}…]`;
  insertAtCursor(placeholder);
  try {
    const res = await fetch('/api/upload?name=' + encodeURIComponent(file.name), { method: 'POST', body: file });
    const data = await res.json().catch(() => ({}));
    if (!res.ok) throw new Error(data.error || res.statusText);
    input.value = input.value.replace(placeholder, data.path);
  } catch (err) {
    input.value = input.value.replace(placeholder + ' ', '').replace(placeholder, '');
    alert(`Couldn't upload ${file.name}: ${err.message}`);
  }
  input.dispatchEvent(new Event('input'));
}

// Images become attachments; any other file, or an image for an agent that
// can't take them, is uploaded and named by path.
async function addFiles(files) {
  files = [...files];
  const images = (await ui.options.get(ui.agent)?.catch(() => null))?.images ? files.filter((f) => f.type.startsWith('image/')) : [];
  await Promise.all(files.filter((f) => !images.includes(f)).map(uploadFile));
  for (const f of images) {
    if (attachments.length >= MAX_ATTACH) {
      alert(`At most ${MAX_ATTACH} images per message.`);
      break;
    }
    try {
      attachments.push(await prepareImage(f));
    } catch (err) {
      alert(err.message);
    }
  }
  renderAttachments();
}

$('attach').addEventListener('click', () => $('file').click());
$('file').addEventListener('change', async () => {
  await addFiles($('file').files);
  $('file').value = '';
});
input.addEventListener('paste', (e) => {
  const files = [...(e.clipboardData?.files || [])];
  if (files.some((f) => f.type.startsWith('image/'))) {
    e.preventDefault();
    addFiles(files);
  }
});
$('composer').addEventListener('dragover', (e) => {
  if ([...(e.dataTransfer?.types || [])].includes('Files')) {
    e.preventDefault();
    $('composer').classList.add('drag');
  }
});
$('composer').addEventListener('dragleave', () => $('composer').classList.remove('drag'));
$('composer').addEventListener('drop', (e) => {
  $('composer').classList.remove('drag');
  if (e.dataTransfer?.files?.length) {
    e.preventDefault();
    // Folders show up as files too, but can't be read.
    const folders = [...e.dataTransfer.items].filter((i) => i.webkitGetAsEntry?.()?.isDirectory).map((i) => i.getAsFile()?.name);
    if (folders.length) alert(`Folders can't be dropped: ${folders.join(', ')}`);
    addFiles([...e.dataTransfer.files].filter((f) => !folders.includes(f.name)));
  }
});
$('composer').addEventListener('submit', async (e) => {
  e.preventDefault();
  stopVoice({ keep: true });
  const text = composedText();
  if ((!text && !attachments.length) || !ui.dir || $('send').disabled) return;
  $('send').disabled = true;
  if (ui.ask && !ui.key) {
    // "Just ask": the project comes from the message. Images alone say
    // nothing about it, so a message needs text.
    let routed = false;
    if (text) routed = await routeToProject(text).catch(() => false);
    else alert('Describe the task in words so a project can be picked.');
    if (!routed) {
      $('send').disabled = false;
      return;
    }
  }
  if (ui.group || ui.draftAgents.length > 1) {
    // Several agents at once: one send per member (see sendToGroup).
    try {
      await sendToGroup(text, attachments.map(({ mediaType, data }) => ({ mediaType, data })));
      input.value = '';
      clearQuotes();
      hideCommandMenu();
      attachments.length = 0;
      renderAttachments();
      autosize();
    } catch (err) {
      alert(err.message);
    } finally {
      $('send').disabled = false;
    }
    return;
  }
  const images = attachments.map(({ mediaType, data }) => ({ mediaType, data }));
  const isNew = !ui.key;
  const dirs = chatDirs();
  const after = isNew && canWait() ? ui.afterPick : null;
  if (isNew) {
    // Our own temp key, so events sent before the reply already reach us.
    ui.key = 'new-' + randomId();
    ui.settings = { ...currentPick(), dirs };
    ui.isPrivate = ui.private && inChat();
    $('agent').disabled = true;
    // Named after what was typed, not the quote ahead of it.
    $('title').textContent = (input.value.trim() || quotes[0] || '').split('\n')[0].slice(0, 80) || '(image)';
    renderPrivate();
  }
  try {
    const r = await api('/api/send', {
      agent: ui.agent,
      sessionId: ui.sessionId,
      // A new chat whose first turn is still starting is found by its temp key.
      key: ui.key.startsWith('new-') ? ui.key : undefined,
      dir: ui.dir,
      text,
      images,
      mode: $('mode').value,
      model: $('model').value || undefined,
      effort: $('effort').value || undefined,
      dirs,
      private: isNew && ui.isPrivate,
      after: after?.key,
    });
    if (isNew) loadSessions();
    if (isNew) ui.afterPick = null;
    // Waiting for another chat: its status may still be on the way.
    if (r.waiting && !ui.after && !ui.running) {
      ui.after = after;
      renderWaiting();
    }
    // A chat paused at a limit, or waiting for another chat, only queued it.
    setRunning(ui.running || !(r.waiting || ui.after || ui.resume));
    input.value = '';
    clearQuotes();
    hideCommandMenu();
    attachments.length = 0;
    renderAttachments();
    autosize();
  } catch (err) {
    if (isNew) {
      ui.key = null;
      ui.isPrivate = false;
      $('agent').disabled = false;
      renderPrivate();
    }
    alert(err.message);
  } finally {
    $('send').disabled = false;
  }
});

// Stopping also clears the queue; its messages come back into the composer.
$('stop').addEventListener('click', async () => {
  if (ui.group) return stopGroup();
  try {
    const r = await api('/api/interrupt', { key: ui.key });
    if (r.dropped?.length) restoreToComposer(r.dropped);
  } catch {}
});

$('mode').addEventListener('change', () => {
  // The live conversation, if any, switches right away.
  if (ui.key) api('/api/mode', { key: ui.key, mode: $('mode').value }).catch(() => {});
  pickChanged();
});

// ---------- usage ----------

// A reset time as ms: the agents send seconds, ms or an ISO string.
function resetMs(at) {
  if (at == null) return null;
  const t = typeof at === 'number' ? (at < 1e12 ? at * 1000 : at) : new Date(at).getTime();
  return Number.isFinite(t) ? t : null;
}

// How much of a limit an even pace would have used by now: the share of its
// window that has gone by. Null when the window or its reset is unknown.
function expectedPercent(resetsAt, windowMs, now = Date.now()) {
  const end = resetMs(resetsAt);
  if (!end || !windowMs) return null;
  return Math.max(0, Math.min(100, (1 - (end - now) / windowMs) * 100));
}

// Ahead of an even pace by more than this many points reads as a warning.
const PACE_SLACK = 10;

function usageRow({ label, percent, resetsAt, windowMs }) {
  const row = el('div', 'u-row');
  row.appendChild(el('span', 'u-label', label));
  const bar = el('div', 'u-bar');
  const fill = el('div', 'u-fill');
  const v = Math.max(0, Math.min(100, percent ?? 0));
  const expected = expectedPercent(resetsAt, windowMs);
  fill.style.width = v + '%';
  if (v >= 90) fill.classList.add('hot');
  else if (expected != null && v > expected + PACE_SLACK) fill.classList.add('ahead');
  bar.appendChild(fill);
  let pace = '';
  if (expected != null) {
    const mark = el('div', 'u-pace');
    mark.style.left = expected + '%';
    bar.appendChild(mark);
    pace = ` · ${Math.round(expected)}% expected`;
    bar.title = `${Math.round(v)}% used. Spread evenly over the window, you'd be at ${Math.round(expected)}% by now.`;
  }
  bar.setAttribute('role', 'img');
  bar.setAttribute('aria-label', `${label}: ${Math.round(v)}% used${expected != null ? `, ${Math.round(expected)}% expected at an even pace` : ''}`);
  row.appendChild(bar);
  const end = resetMs(resetsAt);
  const reset = end ? ' · resets ' + new Date(end).toLocaleString([], { weekday: 'short', month: 'short', day: 'numeric', hour: 'numeric', minute: '2-digit' }) : '';
  row.appendChild(el('span', 'u-pct', Math.round(v) + '%' + pace + reset));
  return row;
}

async function loadUsage() {
  const box = $('usage');
  box.textContent = 'Loading usage…';
  try {
    const u = await api('/api/usage?agent=' + encodeURIComponent(ui.agent));
    box.innerHTML = '';
    // An agent may have plan limits without naming its plan (Gemini).
    const plan = u.plan ? ' · Plan: ' + u.plan : u.limits.length ? '' : ' · API key / no plan limits';
    box.appendChild(el('div', 'u-head', agentLabel(ui.agent) + plan));
    for (const l of u.limits) box.appendChild(usageRow(l));
    if (!u.limits.length) box.appendChild(el('div', 'muted', 'Plan rate limits are not available for this login.'));
    if ((await loadOptions(ui.agent).catch(() => null))?.resumes) box.appendChild(await autoResumeToggle());
  } catch (err) {
    box.textContent = 'Could not load usage: ' + err.message;
  }
}

// The switch for continuing chats by themselves when a plan limit resets.
// It is the server's, so it holds for every device.
async function autoResumeToggle() {
  const { enabled } = await api('/api/auto-resume').catch(() => ({ enabled: true }));
  const label = el('label', 'u-toggle');
  const box = document.createElement('input');
  box.type = 'checkbox';
  box.id = 'auto-resume';
  box.checked = enabled;
  box.onchange = async () => {
    box.disabled = true;
    try {
      box.checked = (await api('/api/auto-resume', { enabled: box.checked })).enabled;
    } catch (err) {
      box.checked = !box.checked;
      alert('Could not change it: ' + err.message);
    }
    box.disabled = false;
  };
  label.append(box, document.createTextNode(` Continue chats by themselves when a limit resets`));
  label.title = 'A chat that hits a usage limit waits for the reset, then carries on where it stopped';
  return label;
}

$('toggle-usage').addEventListener('click', () => {
  const box = $('usage');
  box.classList.toggle('hidden');
  if (!box.classList.contains('hidden')) loadUsage();
});

// A weekly limit of any agent that resets within a day with much of it
// unused gets a banner, until dismissed for that window.
const USAGE_ALERT_REFRESH = 15 * 60_000;

function dismissedAlerts() {
  try { return JSON.parse(localStorage.getItem('cw_usage_alerts_dismissed')) || {}; } catch { return {}; }
}

async function loadUsageAlerts() {
  const { alerts } = await api('/api/usage-alerts').catch(() => ({ alerts: [] }));
  const now = Date.now();
  const dismissed = Object.fromEntries(Object.entries(dismissedAlerts()).filter(([, until]) => until > now));
  localStorage.setItem('cw_usage_alerts_dismissed', JSON.stringify(dismissed));
  const box = $('usage-alerts');
  box.innerHTML = '';
  for (const a of alerts) {
    const id = `${a.agent}:${a.label}:${a.resetsAt}`;
    if (dismissed[id]) continue;
    const hours = Math.max(1, Math.round((a.resetsAt - now) / 3600_000));
    const row = el('div', 'usage-alert');
    row.appendChild(el('span', '', `${a.agentLabel} ${a.label} limit resets in ${hours}h with ${Math.round(100 - a.percent)}% still unused.`));
    const close = el('button', '', '×');
    close.type = 'button';
    close.setAttribute('aria-label', 'Dismiss');
    close.addEventListener('click', () => {
      localStorage.setItem('cw_usage_alerts_dismissed', JSON.stringify({ ...dismissedAlerts(), [id]: a.resetsAt }));
      row.remove();
    });
    row.appendChild(close);
    box.appendChild(row);
  }
}

function startUsageAlerts() {
  loadUsageAlerts();
  setInterval(() => {
    if (document.visibilityState === 'visible') loadUsageAlerts();
  }, USAGE_ALERT_REFRESH);
}

// ---------- quick actions ----------

// One-click buttons in the header. Restart is built in; the rest are shell
// commands from the Settings dialog, run on the host in the open workspace's
// folder. The list lives on the host, so every device shows the same buttons.
let actionState = { actions: [], supervised: false };
let actionRunning = null; // id of the action this device is running
let serverSince = null; // when the server started, to notice it came back

async function loadActions() {
  actionState = await api('/api/actions');
  renderActions();
}

// The header row and, for phones, the panel the ⚡ button opens show the
// same buttons; the stylesheet decides which is visible.
function renderActions() {
  for (const box of [$('actions'), $('actions-panel')]) {
    box.innerHTML = '';
    for (const a of actionState.actions) {
      const b = el('button', 'action-button' + (a.icon ? ' has-icon' : ''));
      b.type = 'button';
      b.title = a.builtin ? 'Restart agentdeck' : a.command + (a.restart ? '\nThen restart agentdeck' : '');
      b.setAttribute('aria-label', a.builtin ? 'Restart agentdeck' : a.label);
      if (a.icon) b.appendChild(el('span', 'action-icon', a.icon));
      b.appendChild(el('span', 'action-label', a.label));
      b.disabled = !!actionRunning;
      b.classList.toggle('running', actionRunning === a.id);
      b.onclick = () => runAction(a);
      box.appendChild(b);
    }
  }
  $('actions-toggle').classList.toggle('hidden', actionState.actions.length < 2);
}

$('actions-toggle').addEventListener('click', () => {
  const open = $('actions-panel').classList.toggle('hidden');
  $('actions-toggle').setAttribute('aria-expanded', String(!open));
});

async function runAction(a, force = false) {
  if (actionRunning) return;
  actionRunning = a.id;
  $('actions-panel').classList.add('hidden');
  $('actions-toggle').setAttribute('aria-expanded', 'false');
  renderActions();
  try {
    const r = await api('/api/actions/run', { id: a.id, dir: ui.dir, force });
    if (a.command) showActionResult(a, r);
    if (r.restarting) awaitRestart();
  } catch (err) {
    actionRunning = null;
    renderActions();
    // A restart would stop running turns and lose chats waiting for
    // another one: the server refuses once, and asks.
    if (err.status === 409 && (err.data?.running || err.data?.waiting)) {
      if (confirm(`${err.message} ${a.label} anyway?`)) return runAction(a, true);
      return;
    }
    if (err.message !== 'not approved') alert(err.message);
    return;
  }
  actionRunning = null;
  renderActions();
}

// What a command printed, as a card above the composer on this device only.
// Running the same action again replaces its card.
function showActionResult(a, r) {
  const outcome = r.timedOut ? 'stopped after 60 s' : r.code === 0 ? 'done' : `failed (exit ${r.code})`;
  const note = r.restarting ? 'Restarting agentdeck…' : r.blocked ? `Not restarted: ${r.blocked}` : '';
  resultCard({ id: a.id, kicker: 'QUICK ACTION', label: a.label, title: `${a.label} · ${outcome} · ${(r.ms / 1000).toFixed(1)} s`,
    output: r.output, failed: r.code !== 0, note });
}

// The card itself; the project bar's Restart uses it too. `id` names what
// ran, so a new card for the same thing replaces the old one.
function resultCard({ id, kicker, label, title, output, failed, note, link, action }) {
  const box = $('action-results');
  for (const old of box.children) if (old.actionId === id) old.remove();
  const card = el('div', 'perm action-card' + (failed ? ' failed' : ''));
  card.actionId = id;
  card.tabIndex = -1;
  card.setAttribute('aria-label', `${label} result`);
  card.appendChild(el('div', 'perm-kicker', kicker));
  card.appendChild(el('h4', '', title));
  card.appendChild(el('pre', '', output || '(no output)'));
  if (note) card.appendChild(el('div', 'action-note', note));
  const row = el('div', 'row');
  if (link) {
    const a = el('a', 'action-button hub-button', link.text);
    a.href = link.href;
    a.target = '_blank';
    a.rel = 'noopener';
    row.appendChild(a);
  }
  if (action) {
    const b = el('button', 'primary', action.text);
    b.type = 'button';
    b.onclick = () => action.onclick(card);
    row.appendChild(b);
  }
  const close = el('button', '', 'Dismiss');
  close.type = 'button';
  close.onclick = () => card.remove();
  row.appendChild(close);
  card.appendChild(row);
  box.prepend(card);
  card.focus({ preventScroll: true });
}

// The server is going away: wait for it to come back, then reload so the
// page gets the new code too. The composer's text survives the reload.
let restartTimer = 0;

function awaitRestart() {
  if (restartTimer) return;
  const status = $('status');
  status.classList.remove('status-error');
  status.innerHTML = '';
  status.append(el('span', 'dot'), document.createTextNode('Restarting agentdeck…'));
  const started = Date.now();
  const check = async () => {
    try {
      const res = await fetch('/api/me', { cache: 'no-store' });
      const me = res.ok ? await res.json() : null;
      // Any answer from a new process (or a refusal, if this device was
      // removed meanwhile) means it's back. The old process answers until it exits.
      if (!res.ok || me.since !== serverSince) {
        // Quotes come back as `> ` lines in the box, which send the same way.
        if (composedText()) sessionStorage.setItem('cw_draft', composedText());
        return location.reload();
      }
    } catch {}
    if (Date.now() - started > 90_000) {
      restartTimer = 0;
      status.classList.add('status-error');
      status.setAttribute('role', 'alert');
      status.textContent = "agentdeck didn't come back. Start it again on the host.";
      return;
    }
    restartTimer = setTimeout(check, 700);
  };
  restartTimer = setTimeout(check, 1000);
}

// ---------- project bar ----------

// The open workspace's dev server, when Tool Hub (~/code/tool-hub) is running
// and knows the folder: a status dot, Open while it's up, Restart through the
// hub, and a link into the hub. Beside it, when the workspace is in
// feedback-loop (~/code/feedback-loop): its bug queue, linking to the
// feedback dashboard, and Report. Nothing shows when neither applies. Both
// are asked for when the workspace changes and every 30 s while the page is
// visible; the server keeps the hub's answer for 30 s and feedback-loop's
// for 60 s.
const HUB_REFRESH = 30_000;
let hubState = { dir: null, hub: null, tool: null, disabled: false };
let fbState = { dir: null, feedback: null, disabled: false };
let hubRestarting = false;

function loadProjectBar() {
  renderProjectBar(); // drops the last workspace's entries straight away
  loadHub().catch(() => {});
  loadFeedback().catch(() => {});
}

async function loadHub() {
  const dir = ui.dir;
  if (!dir || hubState.disabled || inChat()) return;
  const r = await api('/api/hub?dir=' + encodeURIComponent(dir));
  if (dir !== ui.dir) return;
  hubState = { dir, hub: r.hub, tool: r.tool || null, disabled: !!r.disabled };
  renderProjectBar();
}

async function loadFeedback() {
  const dir = ui.dir;
  if (!dir || fbState.disabled || inChat()) return;
  const r = await api('/api/feedback?dir=' + encodeURIComponent(dir));
  if (dir !== ui.dir) return;
  fbState = { dir, feedback: r.feedback || null, disabled: !!r.disabled };
  renderProjectBar();
}

function renderProjectBar() {
  const bar = $('project-bar');
  const tool = hubState.dir === ui.dir ? hubState.tool : null;
  const fb = fbState.dir === ui.dir ? fbState.feedback : null;
  bar.classList.toggle('hidden', !tool && !fb);
  if (!tool && !fb) {
    bar.classList.remove('open');
    $('project-bar-toggle').setAttribute('aria-expanded', 'false');
    return;
  }
  // Without a tool there's no server to show, so no dot: the toggle is a 🐞.
  bar.classList.toggle('fl-only', !tool);
  bar.classList.toggle('running', !!tool?.running);
  const name = tool ? `${tool.emoji ? tool.emoji + ' ' : ''}${tool.name}` : fb.target;
  for (const n of bar.querySelectorAll('.hub-name')) n.textContent = name;
  for (const id of ['hub-open', 'hub-restart', 'hub-link']) $(id).classList.toggle('hidden', !tool);
  if (tool) {
    const state = tool.running ? 'running' : 'stopped';
    bar.querySelector('.project-bar-label').title = `${tool.name}: ${state}`;
    $('project-bar-toggle').setAttribute('aria-label', `${tool.name}: ${state}. Project menu`);
    $('hub-open').classList.toggle('hidden', !tool.running || !tool.url);
    $('hub-open').href = tool.url || '#';
    $('hub-open').title = tool.url ? `Open ${tool.url}` : '';
    $('hub-restart').disabled = hubRestarting;
    $('hub-restart').classList.toggle('running', hubRestarting);
    $('hub-restart').title = tool.self ? 'Restart agentdeck' : `Restart ${tool.name} through Tool Hub`;
    $('hub-link').href = hubState.hub.url;
    $('hub-link').title = 'Open in Tool Hub';
  } else {
    $('project-bar-toggle').setAttribute('aria-label', `${fb.target}: bug reports. Project menu`);
  }
  renderFeedback(fb);
  fitProjectBar();
}

// On a wide screen the bar is laid out in full while the chat's title keeps
// room beside it; a crowded header (a long name, quick actions, Tool Hub and
// feedback-loop together) folds it into the phone's menu. The title takes
// whatever the rest leaves, so its width changing is the cue to look again.
const PHONE = matchMedia('(max-width: 760px)');
const TITLE_ROOM = 160;

function fitProjectBar() {
  const bar = $('project-bar');
  const wasCompact = bar.classList.contains('compact');
  bar.classList.remove('compact');
  if (PHONE.matches || bar.classList.contains('hidden')) return;
  const compact = document.querySelector('.topbar .title').clientWidth < TITLE_ROOM;
  bar.classList.toggle('compact', compact);
  if (wasCompact && !compact) {
    bar.classList.remove('open');
    $('project-bar-toggle').setAttribute('aria-expanded', 'false');
  }
}

new ResizeObserver(() => requestAnimationFrame(fitProjectBar)).observe(document.querySelector('.topbar .title'));

// The queue as its most pressing number (what waits on you, then what's
// moving, then what's queued); the tooltip has the rest. `counts` is null
// until feedback-loop has answered once.
function renderFeedback(fb) {
  $('fl-queue').classList.toggle('hidden', !fb);
  $('fl-report').classList.toggle('hidden', !fb);
  $('project-bar').classList.remove('fl-attention');
  if (!fb) return;
  const c = fb.counts;
  const waiting = c ? c.needsYou + c.needsInfo : 0;
  const parts = c ? [
    waiting && `${waiting} need${waiting === 1 ? 's' : ''} you`,
    c.inProgress && `${c.inProgress} fixing`,
    c.prReady && `${c.prReady} PR${c.prReady === 1 ? '' : 's'}`,
    c.agentReady + c.reproduced && `${c.agentReady + c.reproduced} queued`,
  ].filter(Boolean) : [];
  const q = $('fl-queue');
  q.replaceChildren(`🐞 ${parts[0] || (c ? 'No bugs' : 'Bugs')}`);
  q.classList.toggle('attention', waiting > 0);
  $('project-bar').classList.toggle('fl-attention', waiting > 0);
  if (fb.dashboard) {
    const arrow = el('span', '', '↗');
    arrow.setAttribute('aria-hidden', 'true');
    q.href = fb.dashboard;
    q.append(' ', arrow);
  } else q.removeAttribute('href');
  q.title = [`feedback-loop${fb.repo ? ' · ' + fb.repo : ''}`, parts.join(' · ') || (c ? 'No open bugs' : ''), fb.dashboard && 'Open the dashboard']
    .filter(Boolean).join('\n');
  $('fl-report').title = `File a bug${fb.repo ? ' in ' + fb.repo : ''} through feedback-loop`;
}

$('project-bar-toggle').addEventListener('click', () => {
  const open = $('project-bar').classList.toggle('open');
  $('project-bar-toggle').setAttribute('aria-expanded', String(open));
});
// A pick closes the phone menu.
$('project-bar-menu').addEventListener('click', () => {
  $('project-bar').classList.remove('open');
  $('project-bar-toggle').setAttribute('aria-expanded', 'false');
});

$('hub-restart').addEventListener('click', async () => {
  const { tool, dir } = hubState;
  if (!tool || hubRestarting) return;
  // agentdeck itself restarts the built-in way, which keeps every page in step.
  if (tool.self) {
    const restart = actionState.actions.find((a) => a.builtin);
    if (restart) runAction(restart);
    return;
  }
  if (!confirm(`Restart ${tool.name} through Tool Hub?`)) return;
  hubRestarting = true;
  renderProjectBar();
  try {
    const r = await api('/api/hub/restart', { dir });
    resultCard({ id: 'hub:' + tool.id, kicker: 'PROJECT', label: tool.name, title: `${tool.name} · restart`, output: r.message,
      failed: /crash|missing|not running|not set up|in use/i.test(r.message) });
  } catch (err) {
    if (err.message !== 'not approved') resultCard({ id: 'hub:' + tool.id, kicker: 'PROJECT', label: tool.name, title: `${tool.name} · restart`, output: err.message, failed: true });
  }
  hubRestarting = false;
  renderProjectBar();
  loadHub().catch(() => {});
});

// Report: a bug filed through feedback-loop against the open workspace. The
// form keeps what was typed until it's filed, so Cancel loses nothing.
$('fl-report').addEventListener('click', () => {
  const fb = fbState.dir === ui.dir ? fbState.feedback : null;
  if (!fb) return;
  $('report-repo').textContent = fb.repo || fb.target;
  $('report-sub').textContent = fb.sub ? `, noting the folder ${fb.sub}` : '';
  $('report-error').textContent = '';
  $('report-dialog').showModal();
  $('report-title').focus();
});

$('report-cancel').addEventListener('click', () => $('report-dialog').close());

$('report-form').addEventListener('submit', async (e) => {
  e.preventDefault();
  const dir = ui.dir;
  const fb = fbState.dir === dir ? fbState.feedback : null;
  const ready = $('report-ready').checked;
  $('report-error').textContent = '';
  $('report-submit').disabled = true;
  $('report-submit').textContent = 'Filing…';
  try {
    const r = await api('/api/feedback/report', {
      dir,
      title: $('report-title').value,
      body: $('report-body').value,
      severity: $('report-severity').value,
      ready,
    });
    $('report-dialog').close();
    $('report-form').reset();
    resultCard({ id: `report:${r.number}`, kicker: 'FEEDBACK LOOP', label: `Issue #${r.number}`,
      title: `Filed #${r.number}${fb?.repo ? ' in ' + fb.repo : ''}`,
      output: ready ? 'Cleared for the agent: the loop can pick it up and open a pull request.' : 'Waiting for you to clear it for the agent, from the dashboard or GitHub.',
      link: r.url && { href: r.url, text: 'Open issue' } });
    loadFeedback().catch(() => {});
  } catch (err) {
    if (err.message !== 'not approved') $('report-error').textContent = err.message;
  }
  $('report-submit').disabled = false;
  $('report-submit').textContent = 'File';
});

function startHubPolling() {
  setInterval(() => {
    if (document.visibilityState === 'visible') loadProjectBar();
  }, HUB_REFRESH);
  document.addEventListener('visibilitychange', () => {
    if (document.visibilityState === 'visible') loadProjectBar();
  });
}

// Settings dialog: the custom actions are edited as a draft and saved together.
let draftActions = [];

function renderActionEditor() {
  const list = $('action-list');
  list.innerHTML = '';
  const restart = actionState.actions.find((a) => a.builtin);
  if (restart) {
    const fixed = el('div', 'action-row action-fixed');
    fixed.append(el('span', 'action-icon', restart.icon), el('span', '', `${restart.label} — restarts agentdeck (built in)`));
    list.appendChild(fixed);
  }
  const field = (cls, value, placeholder, maxLength, label) => {
    const input = el('input', cls);
    Object.assign(input, { type: 'text', value, placeholder, maxLength, autocomplete: 'off', spellcheck: false });
    input.setAttribute('aria-label', label);
    return input;
  };
  draftActions.forEach((a, i) => {
    const row = el('div', 'action-row');
    const icon = field('action-icon-input', a.icon, '🔧', 8, `Icon of action ${i + 1}`);
    icon.oninput = () => (a.icon = icon.value);
    const label = field('action-label-input', a.label, 'Label', 24, `Label of action ${i + 1}`);
    label.oninput = () => (a.label = label.value);
    const rm = el('button', 'action-remove', '×');
    rm.type = 'button';
    rm.setAttribute('aria-label', `Remove action ${a.label || i + 1}`);
    rm.onclick = () => {
      draftActions.splice(i, 1);
      renderActionEditor();
    };
    const command = field('action-command', a.command, 'Shell command, e.g. git pull', 1000, `Command of action ${i + 1}`);
    command.oninput = () => (a.command = command.value);
    const restartLabel = el('label', 'action-restart');
    const restartBox = el('input');
    restartBox.type = 'checkbox';
    restartBox.checked = a.restart;
    restartBox.onchange = () => (a.restart = restartBox.checked);
    restartLabel.append(restartBox, document.createTextNode('Restart agentdeck when it succeeds'));
    row.append(icon, label, rm, command, restartLabel);
    list.appendChild(row);
  });
}

function openSettings() {
  draftActions = actionState.actions.filter((a) => !a.builtin).map((a) => ({ ...a }));
  $('settings-error').textContent = '';
  renderActionEditor();
  $('settings-dialog').showModal();
}

$('open-settings').addEventListener('click', openSettings);

$('action-add').addEventListener('click', () => {
  draftActions.push({ icon: '', label: '', command: '', restart: false });
  renderActionEditor();
  $('action-list').querySelector('.action-row:last-child .action-label-input')?.focus();
});

$('settings-cancel').addEventListener('click', () => $('settings-dialog').close());

$('settings-form').addEventListener('submit', async (e) => {
  e.preventDefault();
  $('settings-error').textContent = '';
  try {
    actionState = await api('/api/actions', { actions: draftActions });
    renderActions();
    $('settings-dialog').close();
  } catch (err) {
    if (err.message === 'not approved') return;
    $('settings-error').textContent = err.message;
  }
});

// ---------- devices ----------

// Browsers waiting for approval show up as cards on every approved device,
// and the Devices dialog lists the approved ones.
let deviceState = { devices: [], waiting: [], current: null };
const heardRequests = new Set();

async function loadDevices() {
  deviceState = await api('/api/devices');
  const fresh = deviceState.waiting.filter((r) => !heardRequests.has(r.id));
  for (const r of fresh) heardRequests.add(r.id);
  if (fresh.length) {
    playChime('ask');
    announcePending(`${fresh.length === 1 ? 'A new device is' : `${fresh.length} new devices are`} waiting for approval.`);
  }
  renderDeviceRequests();
  if ($('device-dialog').open) renderDevices();
}

async function deviceAction(path, body) {
  try {
    await api(path, body);
  } catch (err) {
    if (err.message !== 'not approved') alert(err.message);
  }
  loadDevices().catch(() => {});
}

// Cards are kept across refreshes, so a code half typed into one survives
// another device arriving.
function renderDeviceRequests() {
  const box = $('device-requests');
  const existing = new Map([...box.children].map((card) => [card.requestId, card]));
  const cards = deviceState.waiting.map((r) => existing.get(r.id) || makeDeviceCard(r));
  for (const card of [...box.children]) if (!cards.includes(card)) card.remove();
  cards.forEach((card, i) => {
    if (box.children[i] !== card) box.insertBefore(card, box.children[i] || null);
  });
}

// The card doesn't show the code: only the device asking does, so approving
// means reading it off that device. A request nobody is looking at can't be
// approved by tapping through.
function makeDeviceCard(r) {
  const card = el('form', 'perm device-card');
  card.requestId = r.id;
  card.setAttribute('aria-label', 'New device');
  card.appendChild(el('div', 'perm-kicker', 'NEW DEVICE'));
  card.appendChild(el('h4', '', `${r.name}${r.machine ? ' · ' + r.machine : ''} wants to use agentdeck`));
  card.appendChild(el('div', 'muted', 'If you are adding it, type the code it shows:'));
  const row = el('div', 'row');
  const input = el('input', 'device-code');
  Object.assign(input, { type: 'text', placeholder: 'Code', autocomplete: 'off', spellcheck: false, maxLength: 7 });
  input.setAttribute('autocapitalize', 'characters');
  input.setAttribute('aria-label', `Code shown on ${r.name}`);
  const allow = el('button', 'primary', 'Approve');
  allow.type = 'submit';
  const deny = el('button', 'danger', 'Deny');
  deny.type = 'button';
  deny.onclick = () => deviceAction('/api/devices/deny', { id: r.id });
  row.append(input, allow, deny);
  const error = el('div', 'error');
  card.append(row, error);
  card.onsubmit = async (e) => {
    e.preventDefault();
    error.textContent = '';
    try {
      await api('/api/devices/approve', { id: r.id, code: input.value });
      loadDevices().catch(() => {});
    } catch (err) {
      error.textContent = err.message;
      input.select();
    }
  };
  return card;
}

function renderDevices() {
  const list = $('device-list');
  list.innerHTML = '';
  for (const d of deviceState.devices) {
    const me = d.id === deviceState.current;
    const row = el('div', 'device-row');
    const text = el('div', 'device-text');
    text.append(
      el('div', 'device-name', d.name),
      el('div', 'muted device-detail', [d.machine, me ? 'this device' : 'used ' + timeAgo(d.lastSeen)].filter(Boolean).join(' · ')),
    );
    const rm = el('button', 'danger device-remove', 'Remove');
    rm.type = 'button';
    rm.setAttribute('aria-label', `Remove ${d.name}${me ? ' (this device)' : ''}`);
    rm.onclick = () => {
      const what = me ? 'this device' : d.name;
      if (confirm(`Remove ${what}? It will have to be approved again to use agentdeck.`)) deviceAction('/api/devices/revoke', { id: d.id });
    };
    row.append(text, rm);
    list.appendChild(row);
  }
}

$('open-devices').addEventListener('click', () => {
  renderDevices();
  $('device-dialog').showModal();
  loadDevices().catch(() => {});
});

$('device-form').addEventListener('submit', (e) => {
  e.preventDefault();
  $('device-dialog').close();
});

// ---------- boot ----------

// ---------- several agents at once ----------

// A group (lib/groups.mjs): one conversation per agent, started from one
// message in the open workspace, shown as columns (tabs on a phone). Each
// member keeps its own items and elements, as `ui` does for one
// conversation. The composer at the bottom sends to every member; each
// column has a box of its own for a message to that agent alone. The server
// picks the mode: Chat in Chat, each agent's read-only mode in a project.

const groupMembers = () => ui.group?.members || [];
const memberByKey = (key) => groupMembers().find((m) => m.key === key);

// The sidebar lists a group once, as its first row.
function collapseGroups(list) {
  const seen = new Set();
  return list.filter((s) => {
    if (!s.group) return true;
    if (seen.has(s.group.id)) return false;
    seen.add(s.group.id);
    return true;
  });
}

function leaveGroup() {
  ui.group = null;
  $('messages').classList.remove('compare');
}

// The agent picker: the select for one agent, a chip naming several, and
// Compare… to pick them for a new conversation.
function renderAgentPicker() {
  const several = ui.draftAgents.length > 1 && !ui.key && !ui.group;
  $('agent').classList.toggle('hidden', ui.agents.length < 2 || several || !!ui.group);
  $('compare').classList.toggle('hidden', ui.agents.length < 2 || !!ui.key || !!ui.group || several);
  const chip = $('agents-chip');
  chip.classList.toggle('hidden', !several && !ui.group);
  const agents = ui.group ? ui.group.agents : ui.draftAgents;
  chip.textContent = agents.map(agentLabel).join(' + ');
  chip.title = ui.group ? 'The agents in this conversation' : 'Change which agents to ask';
  chip.disabled = !!ui.group;
  document.querySelector('.composer-options').classList.toggle('several', several || !!ui.group);
}

function chosenAgents() {
  return [...$('agents-list').querySelectorAll('input:checked')].map((i) => i.value);
}

function updateAgentsSubmit() {
  const n = chosenAgents().length;
  $('agents-submit').textContent = n > 1 ? `Ask ${n} agents` : n === 1 ? `Ask ${agentLabel(chosenAgents()[0])} only` : 'Pick agents';
  $('agents-submit').disabled = !n;
}

// Compare's tier and each agent's { model, effort, custom } in every tier
// (lib/compare.mjs), as GET /api/compare returns them; null until loaded.
let compareState = null;

const effortLabel = (v) => `${v[0].toUpperCase()}${v.slice(1)} effort`;

// The efforts an agent offers with `model` ('' for its default), as fillEfforts does.
function effortsFor(o, model) {
  const m = o.models.find((x) => x.value === model) || o.models.find((x) => x.label === o.defaultModel);
  return m?.efforts ? m.efforts.map((v) => [v, effortLabel(v)]) : o.efforts.map((e) => [e.value, e.label]);
}

// "Sonnet 5.5 · medium", for a column head or a tier hint.
function modelLabel(o, model, effort) {
  const name = o.models.find((m) => m.value === model)?.label || o.defaultModel || 'Default model';
  return effort ? `${name} · ${effort}` : name;
}

const TIER_HINTS = {
  fast: 'Each agent’s quickest model, at low effort.',
  balanced: 'Each agent’s everyday model, at medium effort.',
  best: 'Each agent’s strongest model, at high effort.',
};

function openAgentsDialog() {
  const list = $('agents-list');
  list.innerHTML = '';
  const chosen = new Set(ui.draftAgents.length ? ui.draftAgents : [ui.agent]);
  for (const a of ui.agents) {
    const row = el('div', 'agent-row');
    row.dataset.agent = a.id;
    const choice = el('label', 'agent-choice');
    const cb = el('input');
    cb.type = 'checkbox';
    cb.value = a.id;
    cb.checked = chosen.has(a.id);
    cb.onchange = () => {
      updateAgentsSubmit();
      for (const sel of row.querySelectorAll('select')) sel.disabled = !cb.checked;
    };
    choice.append(cb, el('span', '', a.label));
    const models = el('span', 'agent-models');
    models.appendChild(el('span', 'muted model-loading', 'Loading models…'));
    row.append(choice, models);
    list.appendChild(row);
  }
  updateAgentsSubmit();
  renderTierSwitch();
  $('agents-dialog').showModal();
  loadCompare().catch((err) => {
    $('agents-tier-hint').textContent = `Couldn’t load models (${err.message}). Each agent will use its default.`;
    for (const x of list.querySelectorAll('.model-loading')) x.remove();
  });
}

async function loadCompare() {
  compareState = await api('/api/compare');
  if (!$('agents-dialog').open) return;
  renderTierSwitch();
  for (const a of ui.agents) fillAgentModels(a.id);
}

function renderTierSwitch() {
  const box = $('agents-tier');
  box.innerHTML = '';
  const tier = compareState?.tier || 'balanced';
  for (const t of compareState?.tiers || [{ value: 'fast', label: 'Fast' }, { value: 'balanced', label: 'Balanced' }, { value: 'best', label: 'Best' }]) {
    const chip = el('label', 'tier-chip');
    const r = el('input');
    r.type = 'radio';
    r.name = 'compare-tier';
    r.value = t.value;
    r.checked = t.value === tier;
    r.disabled = !compareState;
    r.onchange = () => pickTier(t.value);
    chip.append(r, el('span', '', t.label));
    box.appendChild(chip);
  }
  $('agents-tier-hint').textContent = compareState ? TIER_HINTS[tier] || '' : 'Loading models…';
}

function pickTier(tier) {
  compareState.tier = tier;
  $('agents-tier-hint').textContent = TIER_HINTS[tier] || '';
  for (const a of ui.agents) fillAgentModels(a.id);
  api('/api/compare', { tier }).catch((err) => alert(err.message));
}

// A row's model and effort pickers, set to what the tier uses for the agent.
async function fillAgentModels(agent) {
  const row = $('agents-list').querySelector(`.agent-row[data-agent="${agent}"]`);
  if (!row || !compareState) return;
  let o;
  try {
    o = await loadOptions(agent);
  } catch {
    row.querySelector('.agent-models').replaceChildren(el('span', 'muted model-loading', 'Default model (list unavailable)'));
    return;
  }
  const tier = compareState.tier;
  const p = compareState.picks[tier]?.[agent] || { model: null, effort: null, custom: false };
  const box = row.querySelector('.agent-models');
  box.innerHTML = '';
  const name = agentLabel(agent);
  const off = !row.querySelector('input[type=checkbox]').checked;
  const model = el('select');
  model.setAttribute('aria-label', `${name} model`);
  fillSelect(model, [['', o.defaultModel ? `Default (${o.defaultModel})` : 'Default model'], ...o.models.map((m) => [m.value, m.label])], p.model || '');
  model.disabled = off;
  const effort = el('select');
  effort.setAttribute('aria-label', `${name} effort`);
  const fillEffort = (value) => {
    const efforts = effortsFor(o, model.value);
    fillSelect(effort, [['', o.defaultEffort ? `Default (${o.defaultEffort})` : 'Default effort'], ...efforts], value || '');
    effort.classList.toggle('hidden', !efforts.length);
  };
  fillEffort(p.effort);
  effort.disabled = off;
  // Shown while the pick differs from the tier's own.
  const reset = el('button', 'changed', 'Use tier’s');
  reset.type = 'button';
  reset.title = `Go back to the ${tier} tier’s model for ${name}`;
  reset.classList.toggle('hidden', !p.custom);
  // Said when this login offers no model of the tier's price class, so the
  // comparison isn't quite like with like (lib/compare.mjs).
  row.querySelector('.agent-note')?.remove();
  const note = el('p', 'agent-note muted');
  const showNote = (pick) => {
    const label = compareState.tiers.find((t) => t.value === tier)?.label || tier;
    note.textContent = pick.closest && !pick.custom ? `No ${label}-class model for ${name} on this login. This is the closest one it offers.` : '';
    note.classList.toggle('hidden', !note.textContent);
  };
  showNote(p);
  row.appendChild(note);
  const store = async (body) => {
    try {
      const r = await api('/api/compare', { tier, agent, ...body });
      compareState.picks[tier][agent] = r.pick;
      return r.pick;
    } catch (err) {
      alert(err.message);
    }
  };
  const save = async () => {
    const pick = await store({ model: model.value || null, effort: effort.value || null });
    if (!pick) return;
    reset.classList.toggle('hidden', !pick.custom);
    showNote(pick);
  };
  model.onchange = () => {
    fillEffort(effort.value);
    save();
  };
  effort.onchange = save;
  reset.onclick = async () => {
    const pick = await store({ reset: true });
    if (!pick) return;
    model.value = pick.model || '';
    fillEffort(pick.effort);
    reset.classList.add('hidden');
    showNote(pick);
    model.focus();
  };
  box.append(model, effort, reset);
}

// What each picked agent will run, read off the dialog's rows.
function dialogPicks(agents) {
  const picks = {};
  for (const a of agents) {
    const row = $('agents-list').querySelector(`.agent-row[data-agent="${a}"]`);
    const [model, effort] = row ? [...row.querySelectorAll('select')] : [];
    picks[a] = { model: model?.value || null, effort: (effort && !effort.classList.contains('hidden') && effort.value) || null };
  }
  return picks;
}

$('compare').addEventListener('click', openAgentsDialog);
$('agents-chip').addEventListener('click', () => {
  if (!ui.group) openAgentsDialog();
});
$('agents-cancel').addEventListener('click', () => $('agents-dialog').close());
$('agents-form').addEventListener('submit', (e) => {
  e.preventDefault();
  const chosen = chosenAgents();
  if (!chosen.length) return;
  $('agents-dialog').close();
  ui.draftAgents = chosen.length > 1 ? chosen : [];
  ui.draftPicks = chosen.length > 1 ? dialogPicks(chosen) : {};
  localStorage.setItem('cw_agent', chosen[0]);
  selectAgent(chosen[0]);
  renderAgentPicker();
  renderPrivate();
  renderEmptyState();
  setRunning(false);
  $('input').focus();
});

// `model` and `effort` are what the member's messages ask for (null: the
// agent's default), and `modelLabel` names them in its column.
function makeMember(agent, key, sessionId, { model = null, effort = null } = {}) {
  return { agent, key, sessionId, model, effort, modelLabel: '', items: new Map(), els: new Map(), dirty: new Set(), raf: 0,
    running: false, waiting: false, pending: [], queue: [], col: null, head: null, body: null, pendingBox: null, tab: null, input: null, send: null };
}

// One column per member, and a tab per member for phones.
function renderGroupView() {
  const box = $('messages');
  box.innerHTML = '';
  box.classList.add('compare');
  const tabs = el('div', 'col-tabs');
  tabs.setAttribute('role', 'tablist');
  const cols = el('div', 'cols');
  box.append(tabs, cols);
  for (const m of groupMembers()) {
    m.col = el('section', 'col');
    m.col.setAttribute('aria-label', agentLabel(m.agent));
    m.head = el('div', 'col-head');
    m.body = el('div', 'col-body');
    m.pendingBox = el('div', 'col-pending');
    m.col.append(m.head, m.body, m.pendingBox, memberComposer(m));
    cols.appendChild(m.col);
    m.tab = el('button', 'col-tab');
    m.tab.type = 'button';
    m.tab.setAttribute('role', 'tab');
    m.tab.onclick = () => activateMember(m);
    tabs.appendChild(m.tab);
    renderMemberHead(m);
    labelMember(m);
    if (!m.key) m.body.appendChild(el('div', 'col-empty', `${agentLabel(m.agent)} never started.`));
  }
  activateMember(groupMembers().find((m) => m.agent === ui.group.active) || groupMembers()[0]);
}

async function labelMember(m) {
  try {
    m.modelLabel = modelLabel(await loadOptions(m.agent), m.model, m.effort);
  } catch {
    return;
  }
  if (m.head) renderMemberHead(m);
}

// The column shown on a phone.
function activateMember(m) {
  ui.group.active = m.agent;
  for (const x of groupMembers()) {
    x.col.classList.toggle('active', x === m);
    x.tab.classList.toggle('active', x === m);
    x.tab.setAttribute('aria-selected', String(x === m));
  }
}

function renderMemberHead(m) {
  const h = m.head;
  h.innerHTML = '';
  const state = el('span', 'col-state');
  const dot = (cls) => el('span', 'dot' + (cls ? ' ' + cls : ''));
  if (m.pending.length) state.append(dot('decision'), `${m.pending.length === 1 ? 'A decision' : `${m.pending.length} decisions`} needed`);
  else if (m.running) state.append(dot(), m.waiting ? 'Waiting on background work…' : 'Working…');
  else if (m.queue.length) state.append(`${m.queue.length} queued`);
  h.append(el('span', 'col-name', agentLabel(m.agent)));
  if (m.modelLabel) {
    const model = el('span', 'col-model', m.modelLabel);
    model.title = `Model and effort ${agentLabel(m.agent)} answers with`;
    h.appendChild(model);
  }
  h.appendChild(state);
  // A private member opened on its own would end the group (endPrivateChat).
  if (m.sessionId && !ui.group.private) {
    const open = el('a', 'col-open', 'Open');
    open.href = `#dir=${encodeURIComponent(ui.group.dir)}&a=${m.agent}&s=${encodeURIComponent(m.sessionId)}`;
    open.title = 'Open this conversation on its own';
    open.onclick = (e) => {
      e.preventDefault();
      openConversation(m.agent, m.sessionId).catch((err) => alert(err.message));
    };
    h.appendChild(open);
  }
  m.tab.innerHTML = '';
  m.tab.append(el('span', '', agentLabel(m.agent)));
  if (m.pending.length) m.tab.appendChild(dot('decision'));
  else if (m.running) m.tab.appendChild(dot());
  if (m.input) {
    const queues = m.running && !m.waiting;
    m.input.placeholder = m.key ? (queues ? `Queue a message for ${agentLabel(m.agent)}…` : `Message ${agentLabel(m.agent)} only…`) : `${agentLabel(m.agent)} never started`;
    m.input.disabled = !m.key;
    m.send.firstChild.textContent = queues ? 'Queue ' : 'Send ';
    m.send.disabled = !m.key;
  }
}

// A column's own message box: text only (images go through the composer at
// the bottom), Enter sends as in the main one.
function memberComposer(m) {
  const form = el('form', 'col-composer');
  m.input = el('textarea', 'col-input');
  m.input.rows = 1;
  m.input.setAttribute('aria-label', `Message ${agentLabel(m.agent)} only`);
  m.input.addEventListener('input', () => {
    m.input.style.height = 'auto';
    m.input.style.height = Math.min(m.input.scrollHeight, 160) + 'px';
  });
  m.input.addEventListener('keydown', (e) => {
    if (e.key === 'Enter' && !e.shiftKey && !e.isComposing && !matchMedia('(pointer: coarse)').matches) {
      e.preventDefault();
      form.requestSubmit();
    }
  });
  m.send = el('button', 'col-send');
  m.send.type = 'submit';
  m.send.append('Send ', Object.assign(el('span', '', '↗'), { ariaHidden: 'true' }));
  form.append(m.input, m.send);
  form.addEventListener('submit', async (e) => {
    e.preventDefault();
    const text = m.input.value.trim();
    if (!text || m.send.disabled) return;
    m.send.disabled = true;
    try {
      await sendMember(m, text, []);
      m.input.value = '';
      m.input.style.height = 'auto';
    } catch (err) {
      alert(err.message);
    } finally {
      m.send.disabled = !m.key;
      setRunning(groupMembers().some((x) => x.running));
    }
  });
  return form;
}

// As upsert() and applyDelta(), for one member's column.
function memberUpsert(m, patch, streaming) {
  const item = { ...m.items.get(patch.id), ...patch };
  let old = m.els.get(item.id);
  if (item.replaces) {
    const draft = m.els.get(item.replaces);
    m.els.delete(item.replaces);
    m.items.delete(item.replaces);
    m.dirty.delete(item.replaces);
    if (draft && old) draft.remove();
    else if (draft) old = draft;
  }
  m.items.set(item.id, item);
  rememberImagePaths(item);
  const node = renderItem(item, streaming);
  const stick = m.body.scrollHeight - m.body.scrollTop - m.body.clientHeight < 120;
  if (old) {
    const card = (n) => (n.matches('.tool-wrap') ? n.firstChild : n);
    if (card(old).open) card(node).open = true;
    old.replaceWith(node);
  } else {
    m.body.querySelector('.col-empty')?.remove();
    m.body.appendChild(node);
  }
  m.els.set(item.id, node);
  if (stick) m.body.scrollTop = m.body.scrollHeight;
}

function memberDelta(m, id, text) {
  const item = m.items.get(id) || { id, kind: 'text', text: '' };
  item.text = (item.text || '') + text;
  m.items.set(id, item);
  m.dirty.add(id);
  m.raf ||= requestAnimationFrame(() => {
    m.raf = 0;
    for (const d of m.dirty) if (m.items.has(d)) memberUpsert(m, m.items.get(d), true);
    m.dirty.clear();
  });
}

function applyMemberStatus(m, st) {
  const was = m.running;
  m.running = !!st.running;
  m.waiting = !!st.waiting;
  m.pending = st.pending || [];
  m.queue = st.queue || [];
  renderMemberHead(m);
  m.pendingBox.innerHTML = '';
  for (const p of m.pending) m.pendingBox.appendChild(makePendingCard(p, m));
  // Watching a member finish counts as reading it (see markRead).
  if (was && !m.running && m.sessionId) api('/api/read', { key: m.key, agent: m.agent, sessionId: m.sessionId, dir: ui.group.dir }).catch(() => {});
  setRunning(groupMembers().some((x) => x.running));
}

function handleGroupEvent(ev) {
  const m = memberByKey(ev.key);
  if (!m) return;
  if (ev.type === 'item') memberUpsert(m, ev.item);
  else if (ev.type === 'delta') memberDelta(m, ev.id, ev.text);
  else if (ev.type === 'status') applyMemberStatus(m, ev);
}

// A member's agent reported its session id.
function groupBound(ev) {
  const m = ui.group && memberByKey(ev.oldKey);
  if (!m) return;
  m.key = ev.key;
  m.sessionId = ev.sessionId;
  renderMemberHead(m);
  writeHash();
}

async function openGroup(id) {
  stopVoice({ keep: true });
  voiceNote('');
  endPrivateChat();
  ui.private = false;
  const g = await api('/api/group?id=' + encodeURIComponent(id));
  if (g.dir !== ui.dir) {
    setProject(g.dir);
    await loadSessions();
  }
  ui.key = null;
  ui.sessionId = null;
  ui.settings = null;
  ui.ask = false;
  ui.draftAgents = [];
  $('just-ask').classList.remove('on');
  resetView();
  ui.group = { id, dir: g.dir, agents: g.agents, members: g.members.map((x) => makeMember(x.agent, x.key, x.sessionId, x)), active: g.agents[0] };
  selectAgent(g.agents[0]);
  renderAgentPicker();
  renderFolders();
  renderPrivate();
  $('title').textContent = g.members.find((m) => m.title)?.title || `${g.agents.length} agents`;
  $('subtitle').textContent = `${subtitleFor()} · ${g.agents.length} agents`;
  renderGroupView();
  renderSessions();
  writeHash();
  await Promise.all(ui.group.members.map(async (m) => {
    if (!m.key) return;
    const data = await api(`/api/sessions/${m.agent}/${encodeURIComponent(m.sessionId || m.key)}?dir=${encodeURIComponent(g.dir)}`);
    if (ui.group?.id !== id) return;
    for (const item of data.items) memberUpsert(m, item);
    if (data.live) {
      for (const item of data.live.items) memberUpsert(m, item);
      applyMemberStatus(m, data.live);
    }
    m.body.scrollTop = m.body.scrollHeight;
  }));
  if (ui.group?.id === id) setRunning(groupMembers().some((m) => m.running));
}

// One message to one member, with the model and effort picked for it in the
// Compare dialog (or the chat's own since); the server forces the group's mode.
async function sendMember(m, text, images) {
  await api('/api/send', { agent: m.agent, sessionId: m.sessionId, key: m.sessionId ? undefined : m.key, dir: ui.group.dir, text, images,
    model: m.model || undefined, effort: m.effort || undefined, group: ui.group.id, private: !m.sessionId && ui.group.private });
  if (!m.running) {
    m.running = true;
    renderMemberHead(m);
  }
}

// Sends to every member. A new group gets an id here and a temp key per
// member, so events reach the columns before the replies; the server lists
// the members as their agents report session ids.
async function sendToGroup(text, images) {
  const isNew = !ui.group;
  if (isNew) {
    const agents = [...ui.draftAgents];
    const picks = ui.draftPicks || {};
    const isPrivate = ui.private && inChat();
    ui.group = { id: randomId(), dir: ui.dir, agents, members: agents.map((a) => makeMember(a, 'new-' + randomId(), null, picks[a])), active: agents[0], private: isPrivate };
    ui.isPrivate = isPrivate;
    ui.draftAgents = [];
    ui.draftPicks = {};
    renderPrivate();
    resetView();
    renderGroupView();
    renderAgentPicker();
    $('title').textContent = (input.value.trim() || quotes[0] || '').split('\n')[0].slice(0, 80) || '(image)';
    $('subtitle').textContent = `${subtitleFor()} · ${agents.length} agents`;
    writeHash();
  }
  const group = ui.group;
  const targets = groupMembers().filter((m) => m.key);
  const failed = [];
  for (const m of targets) {
    try {
      await sendMember(m, text, images);
    } catch (err) {
      failed.push(`${agentLabel(m.agent)}: ${err.message}`);
      memberUpsert(m, { id: 'fail-' + randomId(), kind: 'notice', text: `Not sent — ${err.message}`, error: true });
    }
  }
  if (isNew) loadSessions();
  setRunning(groupMembers().some((m) => m.running));
  if (failed.length && failed.length === targets.length) {
    if (isNew) {
      // Nothing started: back to the draft, with the agents still picked.
      const agents = group.agents;
      newConversation();
      ui.private = !!group.private;
      renderPrivate();
      ui.draftAgents = agents;
      ui.draftPicks = Object.fromEntries(group.members.map((m) => [m.agent, { model: m.model, effort: m.effort }]));
      renderAgentPicker();
      renderEmptyState();
      setRunning(false);
    }
    throw new Error(failed.join('\n'));
  }
}

// Stops every member's turn; their queued messages come back to the composer.
async function stopGroup() {
  const dropped = [];
  await Promise.all(groupMembers().filter((m) => m.running).map((m) =>
    api('/api/interrupt', { key: m.key }).then((r) => dropped.push(...(r.dropped || []))).catch(() => {})));
  if (dropped.length) restoreToComposer(dropped.slice(0, 1));
}

async function start() {
  const me = await api('/api/me');
  serverSince = me.since;
  $('app').classList.remove('hidden');
  loadDevices().catch(() => {}); // a device waiting for approval shouldn't wait for the rest
  loadActions().catch(() => {});
  $('host').textContent = 'Host: ' + me.host;
  // A message being typed when agentdeck restarted comes back.
  const draft = sessionStorage.getItem('cw_draft');
  if (draft) {
    sessionStorage.removeItem('cw_draft');
    if (!$('input').value) {
      $('input').value = draft;
      autosize();
    }
  }
  ui.agents = await api('/api/agents');
  const sel = $('agent');
  sel.innerHTML = '';
  for (const a of ui.agents) sel.appendChild(Object.assign(document.createElement('option'), { value: a.id, textContent: a.label }));
  sel.classList.toggle('hidden', ui.agents.length < 2);
  const projects = await loadProjects();
  const h = readHash();
  // A fresh page opens in the latest project; Chat is listed first but isn't one.
  const dir = h.dir || (projects.find((p) => !p.chat) || projects[0])?.dir;
  if (dir) setProject(dir);
  startHubPolling();
  startUsageAlerts();
  await loadSessions();
  if (h.g) await openGroup(h.g).catch(() => newConversation());
  else if (h.s) {
    await openConversation(h.agent, h.s);
    if (h.doc) openDoc(h.doc);
  } else {
    newConversation(); // rewrites the hash, so the prompt doesn't come back on reload
    if (h.prompt) {
      $('input').value = h.prompt;
      autosize();
      $('input').focus();
    }
  }
  connectEvents();
}

start().catch((err) => {
  if (err.message !== 'not approved') alert(err.message);
});
