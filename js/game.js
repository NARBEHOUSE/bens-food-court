/** Ben's Food Court - a restaurant's shifts, between the rules and the screens (DESIGN.md "What the player
 *  sees"; FOODCOURT-BUILD.md 4, 5.5, 6.3; docs/api/page.md).
 *
 *  BB.shift (js/core/) is the whole shift as plain JSON; this file plays it out at the restaurant the player
 *  entered (enter(packId)): a customer walks up and orders, the ticket goes up on the wheel, the food comes down
 *  the line one step at a time, the review, the serve, the customer's reaction and the receipt, then the results
 *  and the court's rules. Speech never gets cut off by the next scene: every playout waits for its line to end
 *  (BB.audio.say resolves then), and the scan is suspended while anything plays. The run counter (spec 6.3) is
 *  bumped by enter(), begin(), pause(), leaveToCourt(), quit() and resume(): every playout checks it after each
 *  await and stops if it changed, so a Pause never has a stale scene talking under it.
 */
(function () {
  'use strict';
  const W = BB.words, L = BB.line, S = BB.shift, SC = BB.script, R = BB.courtRules, PR = BB.progress;
  const C = () => window.BBCourt;
  const wait = ms => new Promise(r => setTimeout(r, ms));
  const reduced = () => document.body.dataset.motion === 'reduced';

  let pack = null, script = null, POSE = null, MPOSE = null;   // the restaurant the player is in (merged)
  let s = null;                             // the shift
  let busy = false;                         // a playout is running
  let screen = 'none';                      // arrive | line | review | receipt
  let paused = false, blurred = false;
  let run = 0;                              // the run counter (spec 6.3)
  let used = new Set();                     // the lines said this shift (no repeats)
  let spotted = new Set();                  // gross-outs Mitch has already pointed at
  let joked = false;                        // one joke per customer at most
  let talked = false;                       // smalltalk (or a mention): once per order
  let mentioned = false;                    // a mention of another restaurant: once per shift
  let lastReview = [];                      // what the customer said about the last order (Hear It Again)
  let lastResult = null;
  let finishing = null;                     // the claimed results while the results card is on its way
  let clock = null, clockAt = 0;
  const uniformSaid = new Set();            // restaurants where Mitch's uniform joke has been said this session

  const rnd = () => Math.random();          // which variant of a line: presentation only; the rules keep their own rng
  const person = id => (pack ? (pack.manager.id === id ? pack.manager : pack.regulars.find(c => c.id === id) || null) : null);
  const isManager = id => !!pack && id === pack.manager.id;
  const courtState = () => BB.save.court();
  const voicesOff = () => BB.save.get('characterVoices') === 'off';
  const managerSays = kind => {
    if (s && s.tutorial) return true;
    const m = BB.save.get('manager');
    return m !== 'off' && (kind !== 'joke' || m === 'hintsJokes');
  };
  function settings() {
    const a = BB.save.all();
    return { cooking: a.cooking, speed: a.speed, orders: a.orders, shiftLength: +a.shiftLength };
  }
  /** The shift as it is (a finished one too, until it has been counted). Tutorials and counted shifts are never saved. */
  const save = () => { if (s && pack && !s.tutorial && !s.counted) BB.save.shift.save(pack, s); };
  const token = () => run;
  const stale = t => t !== run;
  const eventName = () => (s && s.event && pack.events && pack.events[s.event] ? pack.events[s.event].name : '');

  /* ── characters speak ───────────────────────────────────────────────────── */
  /** A line for a moment, in a speaker's voice. */
  function lineFor(who, moment, vars) {
    return SC.pick(pack, script, who, moment, vars || {}, used, rnd, isManager(who) ? null : 'customer');
  }
  /** Show and say it: the pose, the bubble, the voice. Resolves once it has been said. essential: a tutorial
   *  line or warning, said in the game's own voice when Character Voices is Off (spec 6.1). */
  async function speakAs(who, text, clip, pose, parts, essential) {
    const P = person(who);
    if (!P || !text) return;
    if (voicesOff() && !essential) return;
    if (isManager(who)) BB.stage.mitch(pose || MPOSE.talk);
    else if (pose) BB.stage.customer(P.art, pose);
    BB.stage.bubble(isManager(who) ? 'mitch' : 'customer', P.name, text);
    await BB.audio.say({ who, text, clip, parts, essential: !!essential });
    BB.stage.bubble(null);
  }
  async function talk(who, moment, vars, pose, essential) {
    const l = lineFor(who, moment, vars);
    if (l) { await speakAs(who, l.text, l.clip, pose, null, essential); return l; }
    return null;
  }
  /** The game's own voice (the scan voice), for the ticket: waits for it to finish. The voice manager settles its
   *  ticket at its 10 s cap ('timeout') while a long ticket is still being read; past that the engine's own `speaking`
   *  says when the words end (two minutes at most, as js/ui.js holdFor), so the next step never cuts them off. */
  function narrate(text) {
    const v = window.NarbeVoiceManager;
    if (!v || !v.getSettings().ttsEnabled) return wait(400);
    const t = v.speak(text), r0 = run;
    return Promise.resolve(t.finished).then(r => {
      if (!r || r.reason !== 'timeout') return r;
      const ss = window.speechSynthesis, stop = performance.now() + 120000;
      return new Promise(res => {
        const look = () => (run === r0 && ss && ss.speaking && performance.now() < stop ? setTimeout(look, 250) : res(r));
        look();
      });
    }, () => null);
  }
  /** The ticket going up: the diner's flip where it exists, else the shared swoosh, softly. */
  const ticketSound = () => BB.audio.sfx(BB.audio.sound('flip') ? 'flip' : 'swoosh', 0.25);

  /* ── entering a restaurant (spec 6.3) ───────────────────────────────────── */
  /** Enter a restaurant (the court has zoomed into its storefront): its look, food and sounds, then the first-visit
   *  offer, a saved shift, the event card or a new shift. opts.tutorial: straight into the tutorial; opts.again: no
   *  first-visit offer (Another Shift, Skip It). */
  function enter(id, opts) {
    opts = opts || {};
    const v = BB.packs.use(id);
    if (!v) return;
    run++;
    stopClock(); BB.audio.stop();
    s = null; busy = false; screen = 'none'; paused = false; finishing = null;
    pack = v.pack; script = v.script; POSE = pack.poses.customer; MPOSE = pack.poses.manager;
    BB.ui.suspend(); BB.ui.closeCard();
    BB.stage.usePack(pack);
    BB.world.usePack(pack);
    BB.audio.use(pack);
    hud();
    if (opts.tutorial) return startTutorial();
    const st = courtState(), front = R.storefront(C(), st, id);
    if (front && !front.tutorialDone && !opts.again) {
      BB.stage.setScene('counter', () => BB.world.showCounter([]));
      BB.ui.openCard('tutorialOffer', { pack });
      return;
    }
    const saved = BB.save.shift.load(pack);
    if (saved && saved.done) { const res = S.claim(saved); if (res) count(res); BB.save.shift.clear(pack); }   // finished, never counted
    else if (saved && S.resumable(pack, saved)) return begin(saved, true);
    if (R.eventDue(C(), st, id)) {
      BB.stage.setScene('counter', () => BB.world.showCounter([]));
      BB.ui.openCard('event', { pack });
      return;
    }
    startShift();
  }
  /** The first-visit card was answered: Play and Skip both set tutorialDone (spec 6.1). */
  function offer(choice) {
    if (!pack) return;
    if (choice === 'court') return leaveToCourt();
    R.setTutorialDone(C(), courtState(), pack.id);
    BB.save.saveCourt();
    if (choice === 'tutorial') return startTutorial();
    return enter(pack.id, { again: true });
  }
  /** A new shift at the restaurant's level (BB.courtRules.level); opts.event: the five-star event (when due). */
  function startShift(opts) {
    opts = opts || {};
    const st = courtState();
    const event = opts.event && R.eventDue(C(), st, pack.id) ? 'five' : undefined;
    BB.save.shift.clear(pack);
    begin(S.create(pack, { seed: (Date.now() % 1000000007) + 1, level: R.level(C(), st, pack.id), event, drawn: BB.packs.drawn(), settings: settings(),
      recent: BB.save.seen() }), false);
  }
  function startTutorial() {
    begin(S.create(pack, { seed: 1, tutorial: true, drawn: BB.packs.drawn(), settings: Object.assign(settings(), { cooking: 'simple' }) }), false);
  }
  /** Restart Shift: the only route that discards a shift (spec 4.2); in a tutorial it restarts the tutorial. */
  function restart() {
    if (!s) return;
    bank();                                                // a finished shift is counted before it starts again
    // A real shift starts again with the Settings as they are now (Cooking, Cooking Speed, Order Size, Shift Length);
    // the tutorial keeps its own (always Simple).
    const next = S.restart(pack, s, s.tutorial ? undefined : { settings: settings(), recent: BB.save.seen() });
    if (!s.tutorial) BB.save.shift.clear(pack);            // a tutorial never touches bb-shift (spec 4.2)
    begin(next, false);
  }
  /** Another Shift (the results card): a saved shift, the event card, or a new shift. */
  function again() { if (pack) enter(pack.id, { again: true }); }

  async function begin(shift, resumed) {
    const t = ++run;
    stopClock(); BB.audio.stop();
    s = shift; used = new Set(); spotted = new Set(); paused = false; busy = true; screen = 'arrive';
    if (!s.tutorial && s.settings) s.settings.speed = BB.save.get('speed');   // Cooking Speed applies at once (a saved shift too)
    mentioned = false; talked = false; joked = false; lastResult = null; lastReview = []; finishing = null;
    BB.ui.closeCard(); BB.ui.suspend(); BB.ui.context = 'none';
    BB.stage.receipt(null); BB.stage.ticket(null); BB.stage.gauge(null); BB.stage.clearControls();
    BB.stage.show('register', false); BB.stage.show('bell', false);
    await BB.stage.setScene('counter', () => { if (!stale(t)) BB.world.showCounter([]); });
    if (stale(t)) return;
    hud();
    if (!resumed) {
      if (s.tutorial) await talk(pack.manager.id, 'tutorial.intro', {}, MPOSE.teach, true);
      else {
        // Mitch's uniform joke: the first shift at a restaurant in a session.
        if (!uniformSaid.has(pack.id) && managerSays('joke')) {
          uniformSaid.add(pack.id);
          await talk(pack.manager.id, 'uniform', {}, MPOSE.talk);
          if (stale(t)) return;
        }
        // An event names itself when it starts (spec 6.3).
        if (s.event && managerSays('hint')) await talk(pack.manager.id, 'event.intro', { name: eventName() }, MPOSE.talk);
        else if (!s.event && managerSays('joke')) await talk(pack.manager.id, 'shift.start', {}, MPOSE.talk);
      }
      if (stale(t)) return;
    }
    BB.stage.mitch(null);
    busy = false;
    // A saved shift with an order left half made: that order starts over, the customer walks up and orders again;
    // the shift's earlier customers and coins stay.
    if (s.order && s.order.phase !== 'served') {
      if (resumed) { S.restartOrder(pack, s); return nextCustomer(); }
      return resumeOrder();
    }
    if (s.order && s.order.phase === 'served') return serveNow();
    nextCustomer();
  }
  /** Back to an order already on the line (a saved shift, or Pause during an arrival): the ticket is read
   *  again before the line (spec 4.2, 6.3). */
  async function resumeOrder() {
    if (!s) return;
    if (!s.order) return nextCustomer();
    const t = token();
    const o = s.order;
    busy = true; screen = 'arrive';
    BB.ui.suspend();
    BB.stage.receipt(null); BB.stage.show('register', false); BB.stage.show('bell', false);
    const q0 = S.question(pack, s);
    if (q0 && q0.station) { await BB.stage.setScene(q0.station, () => { if (!stale(t)) showStation(o, q0); }); if (stale(t)) return; }
    BB.stage.ticket(o, o.phase === 'line' ? o.at.item : -1, true);
    ticketSound();
    await narrate('Ticket. ' + W.ticket(pack, o.ticket));
    if (stale(t)) return;
    busy = false;
    step(true);
  }
  /** Redo Order: a mess-up on the line starts the whole order over. The food goes in the bin,
   *  the same ticket (and the same gross-out, as dealt) comes back blank, the ticket is read out in full, and the
   *  line opens at its first station with nothing made. The shift's earlier customers and coins stay. */
  function redoOrder() {
    if (!s || !s.order || s.order.phase !== 'line') return;
    run++;                                    // anything still playing out for the old attempt stops
    stopClock();
    BB.audio.sfx('toss', 0.4);
    S.restartOrder(pack, s);
    save();
    resumeOrder();
  }

  /* ── leaving (spec 4.2) ─────────────────────────────────────────────────── */
  /** Every route out: the shift is saved as it is, and the stage, food and sounds are let go. */
  function leave(keep) {
    run++;
    stopClock(); BB.audio.stop();
    if (keep !== false) { bank(); save(); }
    s = null; screen = 'none'; busy = false; paused = false; finishing = null;
    BB.ui.suspend(); BB.ui.closeCard();
    BB.stage.customer(null); BB.stage.mitch(null); BB.stage.bubble(null); BB.stage.receipt(null); BB.stage.ticket(null);
    BB.stage.gauge(null); BB.stage.clearControls(); BB.stage.show('register', false); BB.stage.show('bell', false);
    hud();
    pack = null; script = null; POSE = null; MPOSE = null;
    BB.packs.use(null);
    BB.stage.usePack(null); BB.world.goTo(null); BB.audio.use(null);
  }
  /** Food Court: the court zooms back out of this storefront and plays any news (js/court.js show()). */
  function leaveToCourt() { const from = pack ? pack.id : null; leave(); BB.court.show({ from }); }
  /** Main Menu: the main menu card over the court, out of focus again (js/court.js menu()). */
  function quit() { leave(); BB.court.menu(); }
  /** Exit Game from inside a restaurant: the shift is saved (a finished one counted), then the hub. */
  function exitGame() { bank(); save(); BB.ui.exitGame(); }
  /** A finished shift the player left from its last receipt (Pause, then Food Court, Main Menu, Exit Game or Restart
   *  Shift; or the hub closing): it is counted now, and the court plays its news (stars, an opening, the gold sign) on
   *  the way back. A tutorial never counts. */
  function bank() {
    if (!s || !pack || s.tutorial || !s.done || s.counted || finishing) return;
    const res = S.claim(s);
    if (res) count(res);
    BB.save.shift.clear(pack);
  }
  /** After Reset Progress: a shift in progress is dropped (its save is gone) and the main menu opens. */
  function afterReset() {
    if (!s) return false;
    leave(false);
    BB.court.menu();
    return true;
  }
  function hud() {
    if (!s) { BB.stage.hud(''); return; }
    BB.stage.hud(s.tutorial ? 'Tutorial' : (s.event ? eventName() + ' · ' : '') + 'Customer ' + Math.min(s.n + 1, s.length) + ' of ' + s.length + ' · ' + s.coins + ' coins');
  }

  /* ── a customer walks up ────────────────────────────────────────────────── */
  async function nextCustomer() {
    if (!s) return;
    if (s.done) return finish();
    const t = token();
    busy = true; screen = 'arrive'; joked = false; talked = false; spotted = new Set(); lastResult = null; lastReview = [];
    BB.ui.suspend();
    S.next(pack, s);
    save();
    hud();
    const o = s.order, P = person(o.ticket.customer.id);
    if (!s.tutorial) BB.save.saw(o.ticket.customer.id);
    BB.stage.receipt(null); BB.stage.clearControls(); BB.stage.ticket(null);
    BB.stage.show('register', false); BB.stage.show('bell', false);
    await BB.stage.setScene('counter', () => { if (!stale(t)) BB.world.showCounter([]); });
    if (stale(t)) return;
    // They speak once they can be seen: on a slow connection their picture may take a moment (never more than 3 s).
    await Promise.all([Promise.race([BB.stage.customer(P.art, POSE.arrive), wait(3000)]), wait(reduced() ? 100 : 450)]);
    if (stale(t)) return;
    // A visitor announces themselves before the greeting (spec 4.4).
    if (o.ticket.visitor) { await talk(P.id, 'visitor.arrive', {}, POSE.order); if (stale(t)) return; }
    const g = lineFor(P.id, 'greet');
    if (g) { await speakAs(P.id, g.text, g.clip, POSE.order); if (stale(t)) return; }
    if (o.ticket.odd && SC.candidates(script, P.id, 'order.odd.' + o.ticket.odd, 'customer').length) {
      // A ridiculous order: said their way; the ticket is the plain, complete one.
      await talk(P.id, 'order.odd.' + o.ticket.odd, {}, POSE.order);
    } else {
      // "The usual, hon": said when the order is exactly the usual. The ticket says the rest.
      const isUsual = P.usual && o.items.length === P.usual.length && o.items.every((it, i) => it.spec.recipe === P.usual[i].recipe) &&
        SC.candidates(script, P.id, 'order.usual', null).length;
      if (isUsual) await talk(P.id, 'order.usual', {}, POSE.order);
      else {
        // The customer leads in, in their own voice ("Here's the play."); the ticket read-out below then says the
        // order itself, in the game's voice (voice pass, 2026-11-11: no order said in recorded parts).
        await talk(P.id, 'order.intro', {}, POSE.order);
        if (stale(t)) return;
        // Something this customer never takes was left off: they may say why, in their own words.
        const disliked = (P.dislikes || []).find(d => o.items.some(it => (it.spec.holds || []).includes(d)));
        if (disliked && SC.candidates(script, P.id, 'order.dislike', null).length) await talk(P.id, 'order.dislike', { ing: disliked }, POSE.order);
      }
    }
    if (stale(t)) return;
    if (o.items.length > 1 && JSON.stringify(o.items[0].spec) === JSON.stringify(o.items[1].spec)) { await talk(P.id, 'order.twin', {}, POSE.order); if (stale(t)) return; }
    // Their running gag (spec 5.5): a local at home says it after an order of their own (a ridiculous order is
    // already the joke), and whoever orders the event's finale says theirs ("for the team": the group is spoken
    // of, never shown, spec 4.4).
    const gag = (BB.cast.isLocalHere(P) && !o.ticket.odd) || !!o.ticket.finale;
    if (gag && SC.candidates(script, P.id, 'order.gag', null).length) { await talk(P.id, 'order.gag', {}, POSE.order); if (stale(t)) return; }
    BB.stage.customer(P.art, POSE.arrive);
    // The ticket goes up on the wheel, which hangs in the kitchen: over to the line's first station,
    // and the order comes round the wheel from the left while it is read out.
    const q0 = S.question(pack, s);
    if (q0 && q0.station) { await BB.stage.setScene(q0.station, () => { if (!stale(t)) showStation(o, q0); }); if (stale(t)) return; }
    BB.stage.ticket(o, 0, true);
    ticketSound();
    await narrate('Ticket. ' + W.ticket(pack, o.ticket));
    if (stale(t)) return;
    if (s.tutorial) { await talk(pack.manager.id, 'tutorial.ticket', {}, MPOSE.teach, true); if (stale(t)) return; }
    BB.stage.mitch(null);
    busy = false;
    step(true);
  }

  /* ── the line ───────────────────────────────────────────────────────────── */
  /** Draw the current step on its station and hand it to the scan. */
  async function step(forceFresh) {
    if (!s || !s.order) return;
    const t = token();
    const o = s.order, q = S.question(pack, s);
    if (!q) return;
    if (q.kind === 'review') return review(q, forceFresh);
    screen = 'line';
    busy = true;
    BB.ui.suspend();
    BB.stage.receipt(null); BB.stage.show('register', false); BB.stage.show('bell', false);
    await BB.stage.setScene(q.station, () => { if (!stale(t)) showStation(o, q); });
    if (stale(t)) return;
    BB.stage.ticket(o, q.item);
    if (s.tutorial) { await tutorialIntro(q); if (stale(t)) return; }
    if (q.gross && !spotted.has(q.key + ':' + q.gross.event)) { await spotGross(q); if (stale(t)) return; }
    BB.stage.mitch(null);
    if (q.kind === 'cook' && q.timed) startClock(); else stopClock();
    busy = false;
    present(q);
  }

  /** What the station shows for a step: the 3D food (docs/api/world.md), the Timed gauge, the fly's buzz. */
  function showStation(o, q) {
    BB.stage.gauge(null);
    const made = q.item !== undefined && q.item !== null ? L.made(pack, o, q.item) : null;
    BB.world.showStep(q, made);
    if (q.kind === 'cook' && q.timed) gauge(q);
    if (q.gross && q.gross.event === 'fly') BB.audio.sfx('buzz', 0.25);
  }
  /** The stages of a cook step: its stage set (q.set), else its ingredient's. */
  function stageList(q) {
    const set = q.set ? pack.stageSets[q.set] : null;
    if (set) return set.stages;
    const I = pack.ingredients[q.ing];
    return I && I.stages && pack.stageSets[I.stages] ? pack.stageSets[I.stages].stages : [];
  }
  const stageIdx = (q, stage) => Math.max(0, stageList(q).indexOf(stage));
  function gauge(q) {
    const list = stageList(q).slice(1);
    const want = L.expected(pack, s.order.items[q.item], q.station, q.step);
    BB.stage.gauge(list, list.indexOf(q.stage), want);
  }

  /** The scan's items for a step: its answers on the station's real objects, the ticket, Redo Order, Pause.
   *  Every step opens on the blank: the next ingredient is said, and Space goes to the first
   *  answer, so a double press or a bounce on Enter never adds or skips the next ingredient as well. */
  function present(q) {
    const o = s.order;
    const entries = q.options.map(opt => entryOf(q, opt));
    const draw = () => BB.stage.controls(entries.map(e => control(q, e)), q.kind === 'cook' && q.timed);
    const root = rootContext('line:' + o.ticket.customer.id + ':' + s.n + ':' + q.item + ':' + q.station, entries, draw, null, false, true);
    BB.ui.line(root, true, W.prompt(pack, q, o));
  }
  /** One answer as a scan entry; a More… row gets its rowItems (the values inside, drawn in place of the answers). */
  function entryOf(q, opt) {
    const w = W.option(pack, q, opt, s.order);
    const ref = Object.assign({ kind: 'answer' }, opt);
    if (opt.row) ref.rowItems = () => rowEntries(q, opt.row);
    const e = { id: opt.id, say: w.say, label: w.label, ref, opt };
    // Timed: "Take it off. Medium" names the stage showing when it is said, not the one when the step opened.
    if (q.kind === 'cook' && q.timed && opt.id === 'takeOff') {
      Object.defineProperty(e, 'say', { enumerable: true, get() {
        const now = s && s.order ? S.question(pack, s) : null;
        return W.option(pack, now && now.kind === 'cook' && now.station === q.station ? now : q, opt, s ? s.order : null).say;
      } });
    }
    return e;
  }
  function rowEntries(q, row) {
    const list = row.map(opt => entryOf(q, opt));
    const els = BB.stage.controls(list.map(e => control(q, e)));
    return list.map(e => ({ id: e.id, label: () => e.say, element: els[e.id], ref: e.ref }));
  }
  /** How an answer looks: an enamel button, a dial plate, the station's tool, a tile, a slip. */
  function control(q, e) {
    const id = e.id;
    if (q.kind === 'add') return { id, kind: 'btn', cls: id, label: e.label, icon: id === 'add' ? '＋' : id === 'swap' ? '♻' : '✕' };
    if (q.kind === 'cook' && q.timed) return { id, kind: 'tool', prop: pack.stations[q.station].tool, label: e.label };
    if (q.kind === 'cook') {
      const k = stageIdx(q, e.opt.value);
      return { id, kind: 'plate', label: e.label, marks: BB.world.marksOf(q.ing, k), swatch: BB.world.colourOf(q.ing, k) };
    }
    if (id === 'add') return { id, kind: 'btn', cls: 'add', label: e.label, icon: '＋' };     // a picked value that came down bad
    if (id === 'swap') return { id, kind: 'btn', cls: 'swap', label: e.label, icon: '♻' };
    if (id === 'done') return { id, kind: 'btn', cls: 'skip', label: e.label, icon: '✓' };
    const bad = q.gross && q.gross.value !== undefined && e.opt.value === q.gross.value;
    return { id, kind: 'tile', cls: e.opt.row ? 'more' : bad ? 'bad' : '', label: e.label };
  }
  /** A line context: the step's entries, then Ticket and Pause on their real objects (Ticket: the order on
   *  the kitchen's wheel, or at the counter the order's slip, which the step's draw puts on the panel). redo: a
   *  kitchen step, where Redo Order (the button beside the Back in 5 sign) comes just before Pause. */
  function rootContext(key, entries, draw, extra, noTicket, redo) {
    const wheel = document.getElementById('wheel'), back5 = document.getElementById('back5');
    wheel.dataset.id = noTicket ? '' : 'ticket'; back5.dataset.id = 'pause';
    const items = [];
    const root = { key, items };
    const fill = els => {
      items.length = 0;
      entries.forEach(e => items.push({ id: e.id, label: () => e.say, element: (extra && extra[e.id]) || els[e.id], ref: e.ref }));
      if (!noTicket) items.push({ id: 'ticket', label: () => 'Ticket', element: els.ticket || BB.stage.ticketEl(), ref: { kind: 'ticket' } });
      if (redo) items.push({ id: 'redoOrder', label: () => 'Redo order', element: document.getElementById('redoOrder'), ref: { kind: 'redoOrder' } });
      items.push({ id: 'pause', label: () => 'Pause', element: back5, ref: { kind: 'pause' } });
    };
    fill(draw());
    root.redraw = () => { const els = draw(); items.forEach(it => { if (els[it.id]) it.element = els[it.id]; }); };
    return root;
  }

  /* ── Mitch: gross-outs and the tutorial ─────────────────────────────────── */
  const grossVars = q => (q.kind === 'add' ? { ing: q.ing } : { slot: q.slot, value: q.gross.value });
  async function spotGross(q) {
    spotted.add(q.key + ':' + q.gross.event);
    if (!managerSays('hint')) return;
    const t = token();
    BB.stage.mitch(MPOSE.grossSpot);
    await wait(reduced() ? 50 : 250);
    if (stale(t)) return;
    await talk(pack.manager.id, 'gross.' + q.gross.event, grossVars(q), MPOSE.grossNasty);
    if (stale(t)) return;
    if (s.tutorial) await talk(pack.manager.id, 'tutorial.gross', {}, MPOSE.teach, true);
  }
  /** The tutorial reaches a station (tutorial.<station>) and its cooking (tutorial.cook.<station>): once each. */
  async function tutorialIntro(q) {
    const t = token();
    const moments = ['tutorial.' + q.station].concat(q.kind === 'cook' ? ['tutorial.cook.' + q.station] : []);
    for (const moment of moments) {
      if (used.has('tutorial:' + moment)) continue;
      used.add('tutorial:' + moment);
      await talk(pack.manager.id, moment, {}, MPOSE.teach, true);
      if (stale(t)) return;
    }
  }
  /** The tutorial caught a mistake before it landed: Mitch says what is wrong, the step asks again. */
  async function warn(w) {
    const t = token();
    busy = true;
    BB.ui.suspend();
    const map = { tooMany: 'tutorial.warn.tooMany', tooFew: 'tutorial.warn.tooFew', extra: 'tutorial.warn.extra', missing: 'tutorial.warn.missing',
      done: 'tutorial.warn.done', gross: 'tutorial.warn.gross', grossSkip: 'tutorial.warn.grossSkip', pick: 'tutorial.warn.pick' };
    // An extra she never mentioned is "not on the ticket", not "she said no".
    const moment = w.kind === 'extra' && !w.held ? 'tutorial.warn.unasked' : map[w.kind] || 'tutorial.warn.pick';
    await talk(pack.manager.id, moment, w, MPOSE.teach, true);
    if (stale(t)) return;
    BB.stage.mitch(null);
    busy = false;
    step(false);
  }

  /* ── answering ──────────────────────────────────────────────────────────── */
  async function onChoice(ref) {
    if (busy || !s) return;
    if (ref.kind === 'pause') return pause();
    if (ref.kind === 'redoOrder') return redoOrder();
    if (ref.kind === 'ticket') {
      const o = s.order || (s.last && s.last.order);
      BB.stage.ticket(o, s.order && s.order.phase === 'line' ? s.order.at.item : -1, true);
      // The highlight goes back to the blank, as after Add or Skip: the next Space is the
      // step's first answer again, not the one after Ticket.
      BB.ui.fromBlank();
      // Heard in full and locked: no press can move the scan or cut it off until it ends.
      if (o) BB.ui.readTicket('Ticket. ' + W.ticket(pack, o.ticket) + ticketCheck(o));
      return;
    }
    if (ref.kind === 'next') { BB.audio.sfx('ding', 0.4); return nextCustomer(); }
    if (ref.kind === 'again') return hearAgain();
    if (ref.kind === 'receiptPage') return BB.stage.turnReceiptPage();
    const q = S.question(pack, s);
    const r = S.answer(pack, s, ref.id);
    if (r.refused) return;
    if (r.warn) return warn(r.warn);
    const t = token();
    busy = true;
    BB.ui.suspend();
    stopClock();
    await playout(r.events, q);
    if (stale(t)) return;
    save();
    busy = false;
    if (s.order.phase === 'served') return serveNow();
    step(false);
  }

  /** Is this step the last one its station asks this item (so a pick's sound is the station's done)? */
  function lastAsked(q) {
    const steps = pack.stations[q.station].steps, food = L.preparationSpec(pack, s.order.items[q.item]);
    return !steps.some((st, i) => i > q.step && st.kind !== 'auto' && L.applies(st, food));
  }
  /** What an answer looks like happening (docs/api/world.md outcome) and sounds like (docs/api/audio.md 5.2),
   *  every sound inside onApply. q: the question that was answered (its station). Skipped with Motion Reduced. */
  async function playout(events, q) {
    const t = token();
    let sid = q ? q.station : null;
    const timed = s.settings.cooking === 'timed';
    for (const e of events) {
      if (stale(t)) return;
      if (e.type === 'phase' || e.type === 'redo') { sid = e.station; continue; }
      const made = e.item !== undefined && e.item !== null && s.order ? L.made(pack, s.order, e.item) : null;
      const st = e.station ? pack.stations[e.station] : null;
      let heard = false;
      const once = fn => () => { if (heard) return; heard = true; fn(); };
      if (e.type === 'added') {
        const I = pack.ingredients[e.ing] || {};
        // A sauce bottle's squirt lives in the diner's sound folder; any restaurant's sauces play it (integrate-2b).
        const onApply = once(() => { if (I.sauce) BB.audio.sfx('diner:squirt', 0.3); else BB.audio.station(sid, 'add'); });
        await BB.world.outcome(e, made, { onApply });
        onApply();
      } else if (e.type === 'skipped') { BB.audio.sfx('swoosh', 0.3); await BB.world.outcome(e, made); }
      else if (e.type === 'swapped') { BB.audio.sfx('toss', 0.4); await BB.world.outcome(e, made); }
      else if (e.type === 'picked') {
        // No hook for picks: the station's done sound when the pick is its last step (the pour, the cut), else a soft plop.
        const done = q && q.kind === 'pick' && lastAsked(q) && pack.stations[sid].sounds && pack.stations[sid].sounds.done;
        const onApply = once(() => { if (done) BB.audio.station(sid, 'done'); else BB.audio.sfx('plop', 0.3); });
        await BB.world.outcome(e, made, { onApply });
        onApply();
      } else if (e.type === 'cooked') {
        // The tutorial (always Simple) never asks a station that cooks by itself (the Cafe's pour, the sushi mat), so
        // Mitch explains it as it cooks: tutorial.<station> and tutorial.cook.<station>, once each (integrate-2b).
        if (e.auto && s.tutorial && sid) { await tutorialIntro({ station: sid, kind: 'cook' }); if (stale(t)) return; BB.stage.mitch(null); }
        const simple = !timed || e.auto;
        if (simple) BB.audio.station(sid, 'cook'); else BB.audio.station(sid, 'done');   // Simple: onto the heat now; Timed: it comes off now
        await BB.world.outcome(e, made, { ms: timed && !e.auto ? 700 : 1800 });
        if (stale(t)) return;
        if (simple) BB.audio.station(sid, 'done');
      } else if (e.type === 'cooking') BB.audio.station(sid, 'cook');                    // Timed: the clock starts
      else if (e.type === 'auto') {
        // An auto step may name its own sound (`sound`: the burrito's burst); else the station's auto hook.
        const own = st && (st.steps || []).find(x => x.kind === 'auto' && x.id === e.id && x.sound);
        const onApply = once(() => (own ? BB.audio.sfx(own.sound) : BB.audio.station(e.station, 'auto')));
        await BB.world.outcome(e, made, { onApply });
        onApply();
      } else if (e.type === 'phaseDone') {
        const cap = !!(st && st.builds && st.builds.cap);
        if (cap) BB.audio.sfx('plop', 0.4);
        await BB.world.outcome(e, made);
        if (cap) await wait(reduced() ? 0 : 300);
      }
    }
  }

  /* ── Timed cooking: the clock (it never touches the scan) ───────────────── */
  function startClock() {
    stopClock();
    clockAt = performance.now();
    clock = setInterval(() => {
      const now = performance.now(), dt = (now - clockAt) / 1000;
      clockAt = now;
      // Frozen while Pause, Settings or a card is open, the window is hidden or has lost focus, and while a
      // switch is down (spec 0.7): Take It Off takes the stage that was showing when the press began.
      if (!s || !s.order || paused || blurred || busy || document.hidden || BB.ui.context !== 'line') return;
      const ev = S.tick(pack, s, dt, BB.ui.heldKeys());
      for (const e of ev) {
        if (e.type === 'stage') {
          const q = S.question(pack, s);
          BB.world.cookStage(e);
          gauge(q);
          BB.audio.station(q.station, 'stage');
          // On Take It Off its own label says the stage ("Take it off. Medium"); elsewhere the stage, then what is lit.
          BB.ui.announce(BB.ui.litId() === 'takeOff' ? '' : W.stage(pack, e.stage));
        } else if (e.type === 'nearly' && managerSays('hint')) nearly(e);
      }
    }, 250);
  }
  function stopClock() { clearInterval(clock); clock = null; }
  /** Mitch's heads-up: spoken only when recorded (it never cuts off the scan's own speech);
   *  otherwise a caption with his worried pose. */
  function nearly(e) {
    const l = lineFor(pack.manager.id, 'nearly', { want: e.stage, name: s.order.ticket.customer.name });
    if (!l) return;
    BB.stage.mitch(MPOSE.nearly);
    BB.stage.bubble('mitch', pack.manager.name, l.text);
    const recorded = BB.audio.recorded(l.clip, l.text);
    const done = () => { BB.stage.bubble(null); BB.stage.mitch(null); };
    if (recorded) BB.audio.say({ who: pack.manager.id, text: l.text, clip: l.clip }).then(done);
    else setTimeout(done, 3500);
  }

  /* ── the review ─────────────────────────────────────────────────────────── */
  /** Smalltalk (or, at most once a shift, a mention of another open restaurant): once an order, after the last
   *  station and before the review. Skipped with Character Voices Off (spec 5.5) and in the tutorial. */
  async function chat() {
    if (talked || !s || s.tutorial) return;
    talked = true;
    if (voicesOff()) return;
    const P = person(s.order.ticket.customer.id);
    if (!mentioned && rnd() < 0.35) {
      const st = courtState();
      const said = {};
      C().restaurants.forEach(r => { said[r.pack] = r.said; });
      const m = SC.pickMention(pack, script, P.id, { here: pack.id, open: R.openShops(C(), st).map(r => r.pack), said }, used, rnd);
      if (m) { mentioned = true; await speakAs(P.id, m.text, m.clip, POSE.order); return; }
    }
    await talk(P.id, 'smalltalk', {}, POSE.order);
  }
  async function review(q, forceFresh) {
    const t = token();
    screen = 'review';
    busy = true;
    BB.ui.suspend();
    stopClock();
    const o = s.order, P = person(o.ticket.customer.id);
    BB.stage.gauge(null); BB.stage.clearControls();           // the last station's answers stay in the kitchen
    await BB.stage.setScene('counter', () => { if (!stale(t)) BB.world.showCounter(o.items.map((it, i) => L.made(pack, o, i))); });
    if (stale(t)) return;
    BB.stage.ticket(o, -1);
    BB.stage.customer(P.art, POSE.wait);
    await chat();
    if (stale(t)) return;
    BB.stage.customer(P.art, POSE.wait);
    const register = BB.stage.show('register', true);
    register.dataset.id = 'serve';
    if (s.tutorial && !used.has('tutorial:review')) { used.add('tutorial:review'); await talk(pack.manager.id, 'tutorial.review', {}, MPOSE.teach, true); if (stale(t)) return; }
    BB.stage.mitch(null);
    busy = false;
    const said = o.items.map((it, i) => W.made(pack, L.made(pack, o, i), it.spec)).join(' ');
    const entries = q.options.map(opt => entryOf(q, opt));
    // The wheel stays in the kitchen: here the Ticket is the order's slip, on the panel under the redo slips.
    const draw = () => BB.stage.controls(entries.filter(e => e.id !== 'serve').map(e => ({ id: e.id, kind: 'slip', label: e.label, cls: e.opt.row ? 'more' : '' }))
      .concat([{ id: 'ticket', kind: 'slip', cls: 'ticketSlip', label: 'Ticket' }]));
    const root = rootContext('review:' + s.n + ':' + o.items.length, entries, draw, { serve: register });
    BB.ui.line(root, q.fresh || forceFresh, 'Here it is. ' + said, { narrate: true });
  }

  /* ── the serve ──────────────────────────────────────────────────────────── */
  async function serveNow() {
    const t = token();
    busy = true;
    screen = 'receipt';
    BB.ui.suspend();
    BB.stage.clearControls();
    BB.audio.sfx('kaching', 0.45);
    await BB.world.serveOut();
    if (stale(t)) return;
    const r = s.order && s.order.phase === 'served' ? S.serve(pack, s) : lastResult;
    if (!r) return nextCustomer();
    lastResult = r;
    save();
    hud();
    const P = person(r.customer);
    const grossM = r.mistakes.find(m => m.kind === 'gross');
    const pose = grossM ? POSE.gross : r.stars === 3 ? (r.favourite ? POSE.favourite : POSE.stars3) : r.stars === 2 ? POSE.stars2 : POSE.stars1;
    BB.stage.customer(P.art, pose);
    lastReview = [];
    const sayIt = async (moment, vars) => { const l = await talk(P.id, moment, vars, pose); if (l) lastReview.push(l); };
    // The reaction, then the customer's own complaint, which names no food (voicecut, 2026-11-10); Mitch reads what
    // the mistake was (SC.fill reads it: {ings}, {want}, {wanted}). The receipt lists every mistake in text.
    if (grossM) {
      BB.audio.sfx('ew', 0.4);
      await sayIt('react.gross', {});
      if (stale(t)) return;
      await sayIt('complain.gross.' + grossM.event, {});
    } else if (r.stars === 3 && r.favourite && SC.candidates(script, P.id, 'react.favourite', null).length) await sayIt('react.favourite', {});
    else await sayIt('react.' + r.stars, {});
    if (stale(t)) return;
    const rest = r.mistakes.filter(m => m !== grossM);
    if (rest.length && !grossM) { await sayIt('complain', {}); if (stale(t)) return; }
    if (rest.length && managerSays('hint')) {
      const most = grossM ? 1 : 2;
      for (const m of rest.slice(0, most)) { await talk(pack.manager.id, mistakeMoment(m), m, MPOSE.bad || MPOSE.talk); if (stale(t)) return; }
      if (rest.length > most) { await talk(pack.manager.id, 'mistake.more', {}, MPOSE.bad || MPOSE.talk); if (stale(t)) return; }
      BB.stage.mitch(null);
    }
    // Goodbye: after the reaction and complaints, before the receipt (skipped with Character Voices Off).
    if (!voicesOff()) { await talk(P.id, 'goodbye', {}, pose); if (stale(t)) return; }
    // Mitch has his say before the receipt comes down, so nothing covers him or it.
    if (s.tutorial) await talk(pack.manager.id, 'tutorial.serve', {}, MPOSE.good, true);
    else if (!joked && managerSays('joke') && (grossM || r.stars === 1 || (r.stars === 3 && rnd() < 0.5))) {
      joked = true;
      await talk(pack.manager.id, grossM ? 'after.gross' : 'after.' + (r.stars === 3 ? 3 : 1), {}, grossM ? MPOSE.shrug : r.stars === 3 ? MPOSE.good : MPOSE.bad);
    }
    if (stale(t)) return;
    BB.stage.mitch(null);
    BB.stage.ticket(null);
    BB.stage.receipt(r);
    BB.audio.sfx('stars', 0.35);
    busy = false;
    receiptChoices(true);
  }
  /** Mitch's readout of one served mistake (mistake.*). */
  function mistakeMoment(m) {
    if (m.kind === 'count') return m.want > m.got ? 'mistake.tooFew' : 'mistake.tooMany';
    // "The ticket said no onions." only when they did; otherwise "Nobody ordered onions."
    if (m.kind === 'extra' && !m.held) return 'mistake.unasked';
    return 'mistake.' + m.kind;
  }
  /** After the serve: the bell, Hear It Again, a page control on long receipts, and Pause. */
  const receiptPage = document.getElementById('receiptPage');
  let hasReceiptPage = false;
  // Window or text-size changes can make the same receipt scrollable or fully visible.
  new MutationObserver(() => {
    if (s && screen === 'receipt' && !busy && !paused && lastResult && hasReceiptPage !== !receiptPage.hidden) receiptChoices(false);
  }).observe(receiptPage, { attributes: true, attributeFilter: ['hidden'] });

  function receiptChoices(fresh) {
    screen = 'receipt';
    const bell = BB.stage.show('bell', true);
    bell.dataset.id = 'next';
    const last = s.done;
    const entries = [
      { id: 'next', say: last ? (s.tutorial ? 'Finish the tutorial' : 'Shift results') : 'Next customer', ref: { kind: 'next' } },
      { id: 'again', say: 'Hear it again', label: 'Hear It Again', ref: { kind: 'again' } },
    ];
    const draw = () => BB.stage.controls([{ id: 'again', kind: 'slip', label: 'Hear It Again' }]);
    bell.querySelector('.lb').textContent = last ? (s.tutorial ? 'Finish' : 'Results') : 'Next Customer';
    const root = rootContext('receipt:' + s.n, entries, draw, { next: bell }, true);
    hasReceiptPage = !receiptPage.hidden;
    if (hasReceiptPage) root.items.splice(-1, 0, {
      id: 'receiptPage', label: () => receiptPage.textContent, element: receiptPage, ref: { kind: 'receiptPage' },
    });
    const r = lastResult;
    BB.ui.line(root, fresh, r ? r.stars + (r.stars === 1 ? ' star.' : ' stars.') + ' Tip, ' + r.tip + ' coins.' : '');
  }
  async function hearAgain() {
    if (!lastResult) return;
    const t = token();
    busy = true;
    BB.ui.suspend();
    const P = person(lastResult.customer);
    for (const l of lastReview) { await speakAs(P.id, l.text, l.clip, null); if (stale(t)) return; }
    const lines = lastResult.mistakes.map(m => W.mistake(pack, m));
    await narrate(lastResult.stars + (lastResult.stars === 1 ? ' star. ' : ' stars. ') + (lines.length ? lines.join('. ') : 'Everything as ordered') + '.');
    if (stale(t)) return;
    busy = false;
    receiptChoices(false);
  }

  /* ── the end of the shift (spec 4.1, 6.3) ───────────────────────────────── */
  /** Count a finished shift once: the court's rules, then the restaurant's coins. */
  function count(res) {
    const out = R.addShift(C(), courtState(), pack.id, res);
    PR.addShift(pack, BB.save.progress(pack), res);
    BB.save.saveCourt();
    BB.save.saveProgress(pack);
    return out;
  }
  /** Mitch signs off (said in full first, so the results board's own announcement never cuts him off), then the
   *  results board says the stars gained, any restaurant opened, the gold sign and the celebration. */
  async function finish() {
    const t = token();
    stopClock();
    busy = true;
    BB.ui.suspend();
    const tut = s.tutorial, id = pack.id;
    if (!finishing) {
      const res = S.claim(s);
      finishing = { res: res || S.results(s), out: res ? count(res) : null };
      if (!tut) BB.save.shift.clear(pack);                   // a tutorial never touches bb-shift (spec 4.2)
    }
    const { res, out } = finishing;
    BB.stage.show('bell', false); BB.stage.show('register', false); BB.stage.receipt(null); BB.stage.clearControls();
    BB.stage.customer(null);
    const ev = out ? out.event : null;
    if (ev === 'won' && managerSays('hint')) await talk(pack.manager.id, 'event.celebrate', { name: eventName() }, MPOSE.good);
    else if (ev === 'failed' && managerSays('hint')) await talk(pack.manager.id, 'event.again', { name: eventName() }, MPOSE.shrug);
    else if (!tut && !ev && managerSays('joke')) await talk(pack.manager.id, 'shift.end', {}, MPOSE.good);
    if (stale(t)) return;
    BB.stage.mitch(null);
    const name = eventName();
    s = null; screen = 'none'; busy = false; finishing = null;
    BB.ui.openCard('results', Object.assign({ tutorial: tut, words: out ? R.shiftWords(C(), id, out) : [], event: ev, eventName: name }, res));
  }

  /* ── Pause (spec 6.3) ───────────────────────────────────────────────────── */
  /** Pause: the clock stops, Mitch and the customer fall silent, a playout under way stops at its next await. */
  function pause() {
    if (!s) return;
    run++;
    paused = true; busy = false;
    stopClock(); BB.audio.stop();
    BB.stage.bubble(null); BB.stage.mitch(null);
    BB.ui.openCard('pause');
  }
  /** Continue: the current screen starts again. An interrupted arrival reads the ticket and starts the line. */
  function resume() {
    if (!s) return leaveToCourt();
    paused = false;
    run++;
    BB.ui.closeCard();
    if (screen === 'receipt') return lastResult ? receiptChoices(true) : serveNow();
    if (screen === 'arrive') return resumeOrder();
    if (screen === 'review') { const q = S.question(pack, s); return q && q.kind === 'review' ? review(q, true) : step(true); }
    return step(true);
  }
  function help() {
    if (pack && pack.help) return pack.help;
    return 'Follow the ticket: add what is on it and skip what is not. If something looks nasty, choose Swap It for a fresh one. ' +
      'At the end, check the order, redo anything that is wrong, then ring it up.';
  }
  /** The order, for Pause's Ticket item (null between shifts and before the first order). */
  function ticketWords() {
    if (!s || !pack) return null;
    const o = s.order || (s.last && s.last.order);
    return o ? 'Ticket. ' + W.ticket(pack, o.ticket) + ticketCheck(o) : null;
  }
  /** After the ticket, how the order is going: what is wrong so far and how to fix it, or what
   *  it still needs. Only for the order being made (not one already served). -> ' ...' or '' */
  function ticketCheck(o) {
    if (!s || o !== s.order || o.phase === 'served') return '';
    const words = W.check(pack, o, BB.judge.soFar(pack, o), L.ahead(pack, o, settings()));
    return words ? ' ' + words : '';
  }

  BB.game = {
    enter, offer, startShift, startTutorial, restart, again, quit, leaveToCourt, exitGame, afterReset, resume, pause, redoOrder, help, ticketWords, onChoice,
    inShift: () => !!s,
    inTutorial: () => !!(s && s.tutorial),
    /** Every order of this shift has been served (Pause at its last receipt). */
    shiftDone: () => !!(s && s.done && !s.tutorial),
    blur() { blurred = true; },
    focus() { blurred = false; },
    /** For the jsdom checks. */
    shift: () => s, pack: () => pack, get busy() { return busy; }, get screen() { return screen; }, get paused() { return paused; }, get run() { return run; },
  };
  window.addEventListener('focus', () => { blurred = false; });
  // The hub closing the game (or the tab going): the shift is saved as it is (spec 4.2).
  const keep = () => { bank(); save(); };
  window.addEventListener('pagehide', keep);
  window.addEventListener('beforeunload', keep);
  // Cooking Speed changed mid-shift (Pause, Settings): the clock reads it on its next tick.
  BB.save.onChange(k => { if (k === 'speed' && s && !s.tutorial && s.settings) s.settings.speed = BB.save.get('speed'); });
})();
