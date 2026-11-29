// The agents' chat listings (backend.listSessions), shared for a moment.
//
// Every open page refetches its sidebar at the same time (each one gets the
// same `sessions_changed`), and a listing is costly: Claude reads hundreds of
// transcripts, Codex's app-server walks its threads. So callers asking at
// once share one listing, and a finished one is kept for TTL, after which the
// next caller lists again. That bounds how stale a chat changed by another
// app (Claude Code or Codex outside agentdeck) can look here.
//
// Changes agentdeck makes itself clear the cache (invalidateListings, called
// from lib/hub.mjs whenever the sidebars are told to refresh), so a page that
// refetches after such an event never gets a listing from before it.
//
// Only the raw listing is kept: run state, unread, tags, groups and stages
// are added per request by server.mjs. The cached arrays and objects are
// shared between callers, so they must be copied, never changed in place.

const TTL = 2000;

// `${agent}\0${dir}` -> { promise, at }; `at` is null while it lists.
const entries = new Map();

export function listSessions(backend, dir) {
  const key = `${backend.id}\0${dir}`;
  const hit = entries.get(key);
  if (hit && (hit.at == null || Date.now() - hit.at < TTL)) return hit.promise;
  const entry = { at: null, promise: null };
  entry.promise = Promise.resolve()
    .then(() => backend.listSessions(dir))
    .then(
      (list) => {
        entry.at = Date.now();
        return list;
      },
      (err) => {
        // A failed listing isn't kept; the next caller tries again.
        if (entries.get(key) === entry) entries.delete(key);
        throw err;
      },
    );
  entries.set(key, entry);
  return entry.promise;
}

// The listings may have changed. Listings still running finish for the
// callers already waiting on them; later callers list afresh.
export function invalidateListings() {
  entries.clear();
}
