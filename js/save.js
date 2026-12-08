/** Ben's Food Court - what is kept in localStorage (FOODCOURT-BUILD.md 7; docs/api/page.md).
 *
 *    bb-settings          one set for the whole court, version 3, through js/core/savefmt.js
 *    bb-court             stars, popularity, unlocks, tutorial flags, through js/core/court.js (BB.courtRules)
 *    bb-progress:<pack>   a restaurant's coins (js/core/progress.js)
 *    bb-shift:<pack>      the shift in progress there, saved as it is after every answer; a finished shift stays
 *                         saved until it has been counted (S.claim), so leaving from the receipt never loses it
 *    bb-seen              customer ids seen lately, oldest first, so the next shift starts with new faces
 *  Auto Scan, Scan Speed, the voice and Text to Speech belong to the Hub's shared managers and follow the player
 *  into every game, so they are not kept here. Storage can be missing or full; every call copes. A record from a
 *  newer game is read as defaults and never written over.
 */
(function () {
  'use strict';
  const F = BB.savefmt, R = BB.courtRules, PR = BB.progress, S = BB.shift;

  function read(key) { try { return localStorage.getItem(key); } catch (e) { return null; } }
  function write(key, value) { try { localStorage.setItem(key, value); return true; } catch (e) { return false; } }
  function remove(key) { try { localStorage.removeItem(key); } catch (e) { /* storage blocked */ } }
  function keys() { try { return Object.keys(localStorage); } catch (e) { return []; } }
  const packId = p => (p && typeof p === 'object' ? p.id : p);

  /* ── settings ── */
  const SKEY = F.key('settings', null);
  const got = F.read('settings', read(SKEY), null);
  const locked = !got.ok && got.keep;          // a save from a newer game: read as defaults, never written over
  let settings = got.ok ? got.data : Object.assign({}, F.DEFAULT_SETTINGS);
  // Values a migration took out of the save for the page to pass on once (settings 2 -> 3: graphics).
  let handoff = got.ok && got.handoff ? got.handoff : null;
  const listeners = [];
  function storeSettings() {
    if (locked || !F.canWrite('settings', read(SKEY))) return;
    write(SKEY, JSON.stringify(F.wrap('settings', null, settings)));
  }
  // An upgraded record is stored at once in the new version, so the hand-off never comes back.
  if (got.ok && handoff) storeSettings();

  /* ── the court ── */
  const CKEY = R.KEY;
  /** Every restaurant's old bb-progress data (the tutorial flags carry into the court's record). */
  function oldProgress() {
    const out = {};
    for (const k of keys()) {
      const m = /^bb-progress:(\w+)$/.exec(k);
      if (!m) continue;
      const r = F.read('progress', read(k), m[1]);
      if (r.ok) out[m[1]] = r.data;
    }
    return out;
  }
  let court = R.migrate(BBCourt, read(CKEY), { progress: oldProgress() });
  function storeCourt() {
    if (!R.canWrite(read(CKEY))) return;
    write(CKEY, JSON.stringify(R.record(court)));
  }

  /* ── a restaurant's progress: coins ── */
  const progress = {};
  function progressOf(pack) {
    const id = packId(pack);
    if (!progress[id]) {
      const r = F.read('progress', read(F.key('progress', pack)), pack);
      progress[id] = r.ok ? Object.assign(PR.create(pack), r.data) : PR.create(pack);
    }
    return progress[id];
  }
  function storeProgress(pack) {
    const key = F.key('progress', pack);
    if (!F.canWrite('progress', read(key))) return;
    write(key, JSON.stringify(F.wrap('progress', pack, progressOf(pack))));
  }

  /* ── the shift in progress, per restaurant ── */
  // Burrito pack 2 inserts a taco shell immediately after Style. Keep an old shift's customer, fillings,
  // gross-out, queue and earnings. Its tacos used a soft tortilla; their griddle setting no longer applies.
  function upgradeBurritoShift(pack, raw) {
    const old = F.read('shift', raw, Object.assign({}, pack, { version: 1 }));
    if (!old.ok) return null;
    const s = old.data, o = s.order;
    s.packVersion = pack.version;
    if (!o) return s;
    for (const spec of o.ticket.items) {
      if (spec.picks && spec.picks.style === 'tacos') {
        spec.picks.shell = 'softShell';
        delete spec.picks.toast;
      }
    }
    // Unfinished orders already start afresh on resume. A serve can also be saved after the bell was pressed
    // and before its score was banked; translate its answers once so it still pays out.
    if (o.phase !== 'served') {
      S.restartOrder(pack, s);
      return s;
    }
    const answerKey = key => key.replace(/^prep\.(\d+)$/, (oldKey, n) => +n ? 'prep.' + (+n + 1) : oldKey);
    o.items.forEach((item, i) => {
      item.spec = o.ticket.items[i];
      const answers = {};
      for (const [key, value] of Object.entries(item.answers)) answers[answerKey(key)] = value;
      const style = answers['prep.0'];
      if (style === 'tacos') answers['prep.1'] = 'softShell';
      if (style !== 'burrito') delete answers['griddle.0'];
      item.answers = answers;
      item.gross.forEach(g => { g.key = answerKey(g.key); });
    });
    return s;
  }

  const shift = {
    /** The saved shift of a restaurant (this pack and version), or null. Pass the merged pack. */
    load(pack) {
      const raw = read(F.key('shift', pack)), r = F.read('shift', raw, pack);
      if (r.reason === 'packVersion' && pack.id === 'burrito' && pack.version === 2) return upgradeBurritoShift(pack, raw);
      return r.ok ? r.data : null;
    },
    save(pack, s) {
      if (!s || s.tutorial) return;
      const key = F.key('shift', pack);
      if (!F.canWrite('shift', read(key))) return;
      write(key, JSON.stringify(F.wrap('shift', pack, s)));
    },
    clear(pack) { remove(F.key('shift', pack)); },
    /** Which loaded restaurants have a shift that can be carried on (the court's "shift in progress"). */
    savedIds() {
      const out = [];
      for (const id of BB.packs.ids()) {
        const v = BB.packs.get(id);
        if (!v) continue;
        const s = shift.load(v.pack);
        if (s && S.resumable(v.pack, s)) out.push(id);
      }
      return out;
    },
  };

  /* ── customers seen lately, across the whole court (the regulars at every restaurant are the same people) ── */
  const SEEN_KEY = 'bb-seen', SEEN_MAX = 40;
  let seenList = (() => {
    try { const v = JSON.parse(read(SEEN_KEY)); return Array.isArray(v) ? v.filter(x => typeof x === 'string').slice(-SEEN_MAX) : []; }
    catch (e) { return []; }
  })();

  BB.save = {
    /** Customer ids seen lately, oldest first (S.create's `recent`). */
    seen: () => seenList.slice(),
    /** A customer walked up: they go to the end of the list. */
    saw(id) {
      if (!id) return;
      seenList = seenList.filter(x => x !== id).concat([id]).slice(-SEEN_MAX);
      write(SEEN_KEY, JSON.stringify(seenList));
    },
    get: k => (settings[k] === undefined ? F.DEFAULT_SETTINGS[k] : settings[k]),
    set(k, v) {
      settings[k] = v; storeSettings();
      listeners.forEach(fn => { try { fn(k, v); } catch (e) { console.error(e); } });
    },
    all: () => Object.assign({}, settings),
    onChange(fn) { listeners.push(fn); },
    /** The one-time hand-off of a migrated settings value ({ graphics }), then nothing. */
    takeHandoff() { const h = handoff; handoff = null; return h; },
    /** The court's state (live: BB.courtRules changes it in place); saveCourt stores it. */
    court: () => court,
    saveCourt: storeCourt,
    progress: progressOf,
    saveProgress: storeProgress,
    shift,
    /** Reset Progress (spec 6.4): bb-court, every bb-progress:* and every bb-shift:*. Settings stay. */
    resetProgress() {
      F.resetKeys(keys()).forEach(remove);
      Object.keys(progress).forEach(k => { delete progress[k]; });
      court = R.create(BBCourt);
      storeCourt();
    },
  };
})();
