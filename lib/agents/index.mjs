// The coding agents this app can drive. Each backend adapts one agent to the
// same shape, so the server and the browser never deal with an agent's own
// message format:
//
//   id, label
//   available()             installed and usable on this machine
//   options()               what the composer offers:
//                             { modes, defaultMode, models, defaultModel,
//                               efforts, defaultEffort, images, usage, fork,
//                               readOnlyMode }
//                           modes/models/efforts are [{ value, label }]; a model
//                           may list its own `efforts` (value strings), and
//                           a mode that already allows everything is marked
//                           `unrestricted`. Every agent offers the `chat`
//                           mode (../chat-mode.mjs): a general assistant
//                           that answers in the chat, searches the web and
//                           reads dropped files, mapped onto what the agent
//                           has. `readOnlyMode` is the mode that reads but
//                           doesn't edit or run, for a conversation that is
//                           one of several agents asked the same thing in a
//                           project (../groups.mjs)
//   listSessions(dir?)      [{ id, dir, title, updatedAt, branch }]; every
//                           project's sessions when dir is omitted
//   history(id, dir)        the conversation as items (see ../items.mjs)
//   startTurn(turn)         runs one turn; returns
//                             { done: Promise<{ cost?, duration?, error?,
//                                               reported?, limited? }>,
//                               interrupt({ keepTasks }?), setMode?(mode),
//                               stopTask?(id), send?(message) }
//                           and reports through turn.bind / item / delta / ask
//                           / tasks / waiting (see ../hub.mjs); turn.tasks
//                           takes every background task still running, as
//                           [{ id, type, description }], each time that set
//                           changes. A backend that keeps its process open
//                           for those tasks after the reply calls
//                           turn.waiting(true, result) then, and
//                           turn.waiting(false) when the agent replies again;
//                           meanwhile send({ text, images, settings }) hands
//                           it a new message (false if it can't), and
//                           interrupt({ keepTasks: true }) stops a reply but
//                           not the tasks. `reported` means the last result
//                           already went to turn.waiting. `limited` means the
//                           turn ran into a plan limit: { resetsAt, label },
//                           resetsAt in ms and label ("5-hour limit") each
//                           null if the agent didn't say (the hub then asks
//                           usage()), and the chat
//                           continues by itself once it resets (../hub.mjs).
//                           turn.instructions is extra
//                           text for the agent's instructions (the workspace
//                           index, see ../workspace-index.mjs) or null, and
//                           turn.settings is { mode, model, effort, dirs },
//                           `dirs` being folders the chat may work in
//                           besides turn.dir (see ../folders.mjs); turn.private
//                           is a private chat (../private.mjs): no memory in
//                           its instructions
//   lastSettings?(id, dir)  { model, effort, mode } (picker values, any may
//                           be null) a chat last used, for chats this app
//                           hasn't recorded
//   fork?(id, dir, itemId)  copies the conversation into a new session,
//                           keeping everything through the end of the turn
//                           the user message `itemId` started; returns
//                             { sessionId, whole }
//                           `whole` when the agent could only copy the whole
//                           conversation instead of stopping there
//   move?(id, from, to, backup)
//                           moves the chat from folder `from` to folder `to`,
//                           so it is listed and continued there; a copy of
//                           any file it rewrites goes in the folder `backup`
//                           first. Returns { sessionId } when the chat has a
//                           new id there (Codex), else nothing. Only ever on
//                           the user's say-so (see /api/move in ../../server.mjs)
//   delete?(id, dir)        removes the conversation from the agent's own
//                           store, as far as it can: a private chat the user
//                           left (../private.mjs), or one the user deleted
//                           (/api/delete in ../../server.mjs)
//   context?(id, dir)       how full the conversation's context is, as
//                             { used, window } in tokens (window null if
//                             unknown), or null; startTurn reports the same
//                             live through turn.context({ used, window })
//   usage?()                plan limits, for agents that have them:
//                             { plan, limits: [{ label, percent, resetsAt, windowMs }] }
//                             windowMs: how long the window runs, for
//                             the even-pace marker, or null
//   commands?(dir)          the skills and slash commands a chat in `dir` can
//                           use, for the composer's `/` menu:
//                             [{ name, description, hint, aliases? }]
//                           `hint` describes the arguments. startTurn runs a
//                           message that starts with `/name` as that one
//                           (see ../commands.mjs)

import claude from './claude.mjs';
import codex from './codex.mjs';
import opencode from './opencode.mjs';
import gemini from './gemini.mjs';

const all = [claude, codex, opencode, gemini];

export const backends = new Map(all.map((b) => [b.id, b]));

let availableCache = null;

export async function availableBackends() {
  availableCache ||= Promise.all(all.map(async (b) => ((await b.available().catch(() => false)) ? b : null))).then(
    (list) => list.filter(Boolean),
  );
  return availableCache;
}
