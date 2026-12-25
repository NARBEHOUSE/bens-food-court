/** Ben's Food Court - switch input, the scan, and the menu boards (docs/api/page.md).
 *
 *  Input contexts (ACCESSIBILITY.md §4):
 *    card   CHOICE. A menu board: the main menu, How to Play, Settings, the court's Pause and a restaurant's, the
 *           first-visit offer, the event card, results, confirmations. Every card opens at -1, returns from Back
 *           and Cancel included (spec 0.8); only rows restore by id.
 *    line   CHOICE. One step of the line: its answers on real objects, then Ticket, Redo Order, Pause. Timed cooking is
 *           a choice scan over a slowly changing world.
 *    court  CHOICE. The storefronts on the court picture (js/court.js: a root of kind 'court' with onChoice, onPause
 *           and direct), the Back in 5 sign last.
 *    (playout: not scanned. A short animation or a character speaking; the scan resumes.)
 *  Everything runs on the hub's shared choice scanner (NarbeChoiceScanAdapter): the blank -1, Auto Scan, parking,
 *  the Space brake and Wait for Speech come from the player's Hub Settings. Every row (a More… row, a Redo… row,
 *  a part of the court) is entered with enterGroup({wrap:true, backStop:true}).
 *
 *  Every step of the line opens fresh on the blank: the next ingredient is said and Space goes
 *  to the first answer, so a double press never adds or skips the next ingredient too. The Hub owns taps
 *  and this file handles native releases, hold-Space-to-scan-backwards and the 5-second Enter hold that opens
 *  Pause (inside a restaurant, playouts included; on the court once its scan is live). The Timed clock reads
 *  heldKeys() and stands still while either switch is down (spec 0.7).
 */
(function () {
  'use strict';
  const $ = id => document.getElementById(id);
  const vm = () => window.NarbeVoiceManager || null;
  const sm = () => window.NarbeScanManager || null;
  const esc = s => String(s == null ? '' : s).replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');
  const G = () => BB.game;
  const F = () => BB.savefmt;

  /* Tuning. Never quoted to the player. */
  const SCAN_BACK_HOLD = 3000, PAUSE_HOLD_SHOW = 2000, PAUSE_HOLD_MS = 5000, GHOST_MS = 380;

  let ctx = 'none';                          // none | card | line | court
  let choice = null, openedAt = 0, lastLit = null, litEl = null, lastCtxKey = null;
  let card = null, cardName = '', cardOpts = {};
  let lineRoot = null;                       // the line's (or the court's) root context, for coming back from a row
  const down = { Space: false, Enter: false }, downAt = { Space: 0, Enter: 0 };
  const ignore = { Space: false, Enter: false };
  let backHold = null, backRepeat = null, didBack = false, braking = false, pauseWatch = null;

  const isAuto = () => !!(sm() && sm().getSettings().autoScan);
  const interval = () => (sm() ? sm().getScanInterval() : 2000);
  const speak = text => (vm() ? vm().speak(text) : null);
  /** Help, as in every hub game: "I need help" on the speaker chosen in Hub Settings
   *  (NarbeCommunicationSpeech), or in the game's own voice where none is set up. */
  const callHelp = () => (window.NarbeCommunicationSpeech ? window.NarbeCommunicationSpeech.help(() => narrate('I need help')) : narrate('I need help'));
  const sfx = (n, v) => BB.audio && BB.audio.sfx(n, v);

  /* ══ the hub's choice scanner ═══════════════════════════════════════════ */
  function initChoice() {
    if (!window.NarbeChoiceScanAdapter || !sm()) return;
    choice = NarbeChoiceScanAdapter.create({
      holdThreshold: SCAN_BACK_HOLD, stateHost: document.body, speak, statusHost: $('choiceStatus'),
      onContext(current) {
        // Called on every paint: act only when the context changes. Back from a row (its Back
        // stop, or a choice in it): the line's own answers come back on screen, and each root
        // item takes its new element before the highlight is painted.
        const key = current ? current.key : null;
        if (key === lastCtxKey) return;
        const wasRow = !!(lastCtxKey && lineRoot && lastCtxKey.startsWith(lineRoot.key + '>'));
        lastCtxKey = key;
        if (wasRow && lineRoot && key === lineRoot.key && lineRoot.redraw) lineRoot.redraw();
      },
      onHighlight(item, state, context) {
        movedAt = performance.now();
        if (!context || state.suspended) return;
        light(item ? item.element : null, !!state.braked);
        const id = item ? item.id : null;
        if (id !== null && id !== lastLit) sfx('tick', 0.12);
        lastLit = id;
      },
      onSelect(item, state, context) {
        if (!item || !item.ref) return;
        if (context.kind === 'card') {
          if (item.ref.items) { enterCardGroup(item.ref); return; }
          if (item.ref.action) item.ref.action();
          return;
        }
        if (item.ref.row) { enterRow(item.ref); return; }
        const fn = (lineRoot && lineRoot.onChoice) || G().onChoice;
        fn(item.ref);
      },
    });
  }
  /** The highlight: the element's own .lit outline, and the bracket frame around it. A part of the court (an element
   *  with data-members) also lights the storefronts in it (.litMember). */
  function light(el, braked) {
    document.querySelectorAll('.lit').forEach(e => { if (e !== el) e.classList.remove('lit', 'braked'); });
    const members = el && el.dataset && el.dataset.members ? el.dataset.members.split(' ') : [];
    document.querySelectorAll('.litMember').forEach(e => { if (!members.includes(e.dataset.pack)) e.classList.remove('litMember'); });
    members.forEach(p => { const m = document.querySelector('.store[data-pack="' + p + '"]'); if (m) m.classList.add('litMember'); });
    litEl = el || null;
    if (el) { el.classList.add('lit'); el.classList.toggle('braked', braked); }
    // Bring a new switch selection into view. Manual scrolling leaves the selection alone.
    if (el && el.scrollIntoView && el.closest && el.closest('.card .menu')) el.scrollIntoView({ block: 'nearest', inline: 'nearest' });
    frame();
  }
  function frame() {
    const f = $('scanFrame');
    if (!litEl || !litEl.isConnected || ctx === 'none') { f.classList.remove('on'); return; }
    // The order on the ticket wheel, mid-turn: the brackets come back when it stops at the front.
    if (document.body.classList.contains('wheelTurning') && litEl.closest && litEl.closest('#wheel')) { f.classList.remove('on'); return; }
    const r = litEl.getBoundingClientRect();
    if (!r.width && !r.height) { f.classList.remove('on'); return; }
    // The fixed brackets sit outside the scrolling list. Hide them when a swipe or wheel clips the lit row.
    const menu = litEl.closest && litEl.closest('.card .menu');
    if (menu) {
      const bounds = menu.getBoundingClientRect();
      if (r.top < bounds.top - 1 || r.bottom > bounds.bottom + 1) { f.classList.remove('on'); return; }
    }
    const pad = 10, w = Math.max(64, r.width + pad * 2), h = Math.max(64, r.height + pad * 2);
    Object.assign(f.style, { left: (r.left + r.width / 2 - w / 2) + 'px', top: (r.top + r.height / 2 - h / 2) + 'px', width: w + 'px', height: h + 'px' });
    f.classList.add('on');
  }
  setInterval(() => { frame(); keepScanning(); }, 200);

  /** One switch: Auto Scan must never stop by itself. The hub's scanner arms each step with a timer and a due
   *  time read from the clock, and drops a timer that wakes before its due time without arming another (a busy
   *  machine can do that), which leaves the highlight where it is until a switch is pressed. A scan that should be
   *  moving (live, not parked, braked, held, waiting for speech or suspended) but has not moved for a whole interval
   *  and more is given its clock back, the way a press and release would. */
  let movedAt = 0;
  function keepScanning(restartInterval = false) {
    const now = performance.now();
    if (!choice || !choice.active || !isAuto() || !choice.context || !choice.context.items.length) { movedAt = now; return; }
    const st = choice.getState();
    if (st.suspended || st.parked || st.braked || st.held || st.inputHeld || st.waitingForSpeech || down.Space || down.Enter) { movedAt = now; return; }
    if (!restartInterval && now - movedAt < interval() + 1500) return;
    movedAt = now;
    choice.setInputHeld(true);
    choice.setInputHeld(false);
  }

  /** Say a screen's title (or a step's prompt): the scanner owns this speech, so Auto Scan's
   *  first move waits for it under Wait for Speech; with parking on, "park" follows the blank. -> its speech ticket */
  function announce(text) {
    if (!choice || !choice.active) { return text ? speak(text) : null; }
    const st = choice.getState(), it = st.index >= 0 ? choice.context.items[st.index] : null;
    const parking = !it && isAuto() && sm().isParkingEnabled && sm().isParkingEnabled();
    const tail = it ? (typeof it.label === 'function' ? it.label() : it.label) : parking ? 'Park.' : '';
    // Words that end a sentence already ("...and ketchup.") are followed by the label without another full stop.
    const say = text && tail ? text + (/[.?!]\s*$/.test(text) ? ' ' : '. ') + tail : (text || tail);
    return say ? choice.announce(say, { parkingLabel: parking }) : null;
  }

  /* ══ long words on a card, heard in full under Auto Scan ════════════════ */
  // How to Play's text, the first-visit offer, the event card, a confirm's consequence, the results, and what Help and
  // Ticket say are heard in full under every scan setting (the game's rule: speech is never cut off by an automatic
  // step). Under Auto Scan the hub's scanner moves on after one interval (with Wait for Speech, once the words end,
  // but at most 10 s later: the voice manager's cap, which "settles the wait without itself cutting off long
  // narration"), and the next label it speaks cuts them off. So while they are read, the card's automatic scan
  // waits: the scanner's own input hold, as when a switch is down (shared/choice-scan.js setInputHeld; nothing in the
  // hub's shared code changes). A press still acts at once, as on every card, and may cut them; a press that does
  // nothing (Enter on the blank) leaves them be. Past the voice manager's cap, the engine's own `speaking` says when
  // they end (two minutes at most). Then a full scan interval, and the scan moves.
  //
  // The order Ticket (the line's Ticket and Pause's) goes further (a stray Space from the player could move the
  // scan on and cut the ticket off): it is LOCKED. While it is read, Space and Enter do nothing at all (their release
  // is swallowed), a click or tap does nothing, and the Timed clock stands still (heldKeys()), under every scan
  // setting. Only the deliberate 5 s Enter hold still opens Pause. The lock ends when the words do.
  let narration = null;
  /** Hold the card's automatic scan until this speech (a voice-manager ticket) has been heard. lock: no press may
   *  cut it (the order Ticket), with or without Auto Scan. */
  function holdFor(ticket, lock) {
    endNarration();
    if (!ticket || !choice || !choice.active || (!isAuto() && !lock)) return;
    const n = narration = { since: performance.now(), lock: !!lock };
    choice.setInputHeld(true);
    const done = () => { if (narration !== n) return; narration = null; if (choice) choice.setInputHeld(down.Space || down.Enter); };
    Promise.resolve(ticket.finished).then(r => {
      if (narration !== n) return;
      if (r && r.reason === 'timeout') {
        const ss = window.speechSynthesis, stop = performance.now() + 120000;
        const look = () => { if (narration !== n) return; if (ss && ss.speaking && performance.now() < stop) setTimeout(look, 250); else done(); };
        look();
      } else done();
    }, done);
  }
  /** The words are over (or a press, a new card or a playout took over): the automatic scan may move again. */
  function endNarration() {
    if (!narration) return;
    narration = null;
    if (choice) choice.setInputHeld(down.Space || down.Enter);
  }
  /** Say a card's (or the line's) long words (Help, Ticket) and hold the scan for them. Without the scanner, just say them. */
  const narrate = text => { if (!text) return; if (!choice || !choice.active) { speak(text); return; } holdFor(choice.announce(text)); };
  /** The order Ticket: said like narrate(), and locked until it has been heard in full. */
  const readTicket = text => { if (!text) return; if (!choice || !choice.active) { speak(text); return; } holdFor(choice.announce(text), true); };
  /** The ticket is being read: presses are swallowed. */
  const locked = () => !!(narration && narration.lock);

  /* ══ the line (and the court's root) ═══════════════════════════════════ */
  /** Show a step's choices. root = { key, kind?, items: [{ id, label(), element, ref }], redraw, onChoice?, onPause? }.
   *  fresh: a new phase (opens on the blank, the prompt is spoken). Otherwise the highlight stays on the same
   *  answer and its new label is spoken. Never closes a card: a line that arrives while a card is open belongs
   *  to a playout that Pause interrupted, and is ignored (spec 6.3). A key already down belongs to the screen before
   *  (swallowHeld), fresh or not. opts.narrate: the prompt is long (the review's "Here it is..."): Auto Scan waits until
   *  it has been heard, as for a card's long words. */
  function line(root, fresh, prompt, opts) {
    if (ctx === 'card') return;
    endNarration();
    ctx = root.kind === 'court' ? 'court' : 'line';
    lineRoot = root;
    root.kind = root.kind || 'line';
    root.statusHost = root.statusHost || $('choiceStatus');
    openedAt = performance.now();
    if (!choice) { if (prompt) speak(prompt); return; }
    swallowHeld();
    const hold = said => { if (opts && opts.narrate && prompt) holdFor(said); };
    if (fresh) { choice.sync(root, { fresh: true }); hold(announce(prompt)); return; }
    choice.sync(root);
    const st = choice.getState();
    if (st.index >= 0) announce('');          // the highlighted answer, with its new label
    else hold(announce(prompt));
  }
  /** Enter a row (Redo…, More…, a part of the court): its items are drawn in place of the root's. */
  function enterRow(ref) {
    if (!choice || !lineRoot) return;
    const items = ref.rowItems ? ref.rowItems() : [];
    const lvl = { key: lineRoot.key + '>' + ref.id, kind: lineRoot.kind, items, statusHost: $('choiceStatus'), rowDrawn: true };
    if (!choice.enterGroup(lvl, { wrap: true, backStop: true })) { if (lineRoot.redraw) lineRoot.redraw(); }
  }
  /** Back to the blank on the line as it is (after Ticket): nothing lit, the next Space goes to the first answer. */
  function fromBlank() {
    if (!choice || !lineRoot || ctx !== 'line') return;
    choice.sync(lineRoot, { fresh: true });
    light(null);
  }
  /** A playout: the scan pauses (nothing is highlighted) while something happens on its own. */
  function suspend() {
    endNarration();
    if (choice) choice.sync(null);
    light(null);
  }
  /** Either switch is down, or the ticket is being read (the Timed clock stands still). */
  const heldKeys = () => !!(down.Space || down.Enter || locked() ||
    window.NarbeSwitchInput?.isNeutral?.() === false);
  // A switch started during a locked ticket or playout belongs to that
  // passage. Consume it here, even if the food choices return before keyup.
  // Enter with release shortcuts still goes through the native Pause hold.
  window.NarbeGameTap = {
    active: code => (locked() || !choice?.active) &&
      (code === 'Space' || !!window.NarbeSwitchInput?.tapEnabled?.()),
    identity: () => narration || ctx
  };

  /* ══ menu boards ════════════════════════════════════════════════════════ */
  /** Open a card at -1. opts are the screen's own (a pack, a result...). */
  function openCard(name, opts) {
    opts = opts || {};
    endNarration();
    ctx = 'card'; cardName = name; cardOpts = opts;
    lineRoot = null;
    card = SCREENS[name](opts);
    renderCard();
    openedAt = performance.now();
    swallowHeld();
    if (choice) choice.sync(cardContext(), { fresh: true, restoreId: null });
    const said = announce(card.speech === undefined ? card.title : card.speech);
    // A card with words to hear (How to Play, the offer, a consequence, the results): Auto Scan waits for them.
    if (card.narrate) holdFor(said);
  }
  function refreshCard() {
    if (ctx !== 'card') return;
    card = SCREENS[cardName](cardOpts);
    renderCard();
    if (choice) choice.sync(cardContext());
  }
  function cardContext() {
    return { key: 'card:' + cardName, kind: 'card', statusHost: $('cardStatus') || $('choiceStatus'),
      items: card.items.filter(it => !it.off).map(it => ({ id: it.id, label: () => it.say || it.label, element: it.el, ref: it })) };
  }
  /** A part of the court on a card: entered as a row that loops through its restaurants and a spoken Back stop. */
  function enterCardGroup(ref) {
    if (!choice) return;
    const items = (ref.items || []).filter(it => !it.off).map(it => ({ id: it.id, label: () => it.say || it.label, element: it.el, ref: it }));
    choice.enterGroup({ key: 'card:' + cardName + '>' + ref.id, kind: 'card', items, statusHost: $('cardStatus') || $('choiceStatus') }, { wrap: true, backStop: true });
  }
  function itemHTML(it) {
    return (it.icon ? '<span class="ic">' + it.icon + '</span>' : '') + '<span class="lb">' + esc(it.label) + '</span>' +
      (it.value !== undefined ? '<span class="val">' + esc(it.value) + '</span>' : '');
  }
  function renderCard() {
    const ov = $('overlay');
    ov.classList.add('on');
    ov.innerHTML = '<div class="card' + (card.cls ? ' ' + card.cls : '') + '" role="dialog"><div id="cardStatus"></div>' + (card.top || '') +
      (card.title ? '<h1>' + esc(card.title) + '</h1>' : '') + (card.sub ? '<p class="sub">' + card.sub + '</p>' : '') +
      (card.html || '') + '<div class="menu' + (card.cols2 ? ' cols2' : '') + '"></div><p class="hint">' + hint() + '</p></div>';
    const menu = ov.querySelector('.menu');
    // Give the player a full scan interval to tap after scrolling. A switch, speech or brake hold still wins.
    const scrolling = () => { if (menu.scrollHeight > menu.clientHeight) keepScanning(true); };
    menu.addEventListener('wheel', scrolling, { passive: true });
    menu.addEventListener('touchmove', scrolling, { passive: true });
    card.items.forEach(it => {
      const el = document.createElement('div');
      if (it.items) {
        el.className = 'group' + (it.off ? ' off' : '');
        el.innerHTML = '<div class="head">' + esc(it.label) + '</div>';
        it.items.forEach(sub => {
          const se = document.createElement('div');
          se.className = 'item sub' + (sub.off ? ' off' : '');
          se.innerHTML = itemHTML(sub);
          se.addEventListener('click', () => pointAndPick(sub.id));
          sub.el = se;
          el.appendChild(se);
        });
      } else {
        el.className = 'item' + (it.off ? ' off' : '');
        el.innerHTML = itemHTML(it);
      }
      el.addEventListener('click', () => pointAndPick(it.id));
      it.el = el;
      menu.appendChild(el);
    });
    fitHowto();
  }
  /** How to Play's text: as big as --label while it fits the window, down to --small (the Text Size of running text)
   *  when it must; only past that would it scroll (bb.css .howtoCard). Needs a layout: jsdom has none. */
  function fitHowto() {
    const box = document.querySelector('#overlay .howto');
    if (!box || !box.clientHeight) return;
    box.style.fontSize = '';
    const big = parseFloat(getComputedStyle(box).fontSize);
    box.style.fontSize = 'var(--small)';
    const small = parseFloat(getComputedStyle(box).fontSize);
    let size = big;
    box.style.fontSize = size + 'px';
    while (size > small && box.scrollHeight > box.clientHeight + 1) { size -= 1; box.style.fontSize = Math.max(size, small) + 'px'; }
  }
  function closeCard() {
    endNarration();
    const ov = $('overlay');
    ov.classList.remove('on'); ov.innerHTML = '';
    card = null; cardName = ''; cardOpts = {};
    if (ctx === 'card') ctx = 'none';
  }
  const scanKey = () => window.NarbeSwitchInput?.label?.('scan') || 'Space';
  const selectKey = () => window.NarbeSwitchInput?.label?.('select') || 'Enter';
  function hint() {
    const s = sm(), brake = isAuto() && s && s.getSettings().spaceBrake;
    const scan = '<kbd>' + esc(scanKey()) + '</kbd>', select = '<kbd>' + esc(selectKey()) + '</kbd>';
    const back = window.NarbeSwitchInput?.tapEnabled?.() ? '' : ' · hold ' + scan + ' = back';
    return isAuto() ? select + ' picks the highlighted choice' + (brake ? ' · ' + scan + ' pauses the scan' : '')
      : 'Tap ' + scan + ' = next' + back + ' · ' + select + ' = choose';
  }

  /* ══ mouse and touch ════════════════════════════════════════════════════ */
  function pointAndPick(id) {
    if (!choice || !choice.active || performance.now() - openedAt < GHOST_MS || locked()) return;
    endNarration();                                   // a click or tap acts at once, as a press does
    const cur = choice.context;
    if (!cur || !cur.items.some(it => it.id === id)) { if (lineRoot && lineRoot.direct) lineRoot.direct(id); return; }
    if (choice.getState().id !== id) {
      if (choice.getState().depth > 0) {
        for (let k = 0; k < cur.items.length + 2 && choice.getState().id !== id; k++) choice.step(1);
        if (choice.getState().id !== id) return;
      } else choice.align(id);
    }
    choice.select();
  }

  /* ══ switch input ═══════════════════════════════════════════════════════ */
  const isSwitch = c => c === 'Space' || c === 'Enter' || c === 'NumpadEnter';
  const norm = c => (c === 'NumpadEnter' ? 'Enter' : c);
  function clearBack() { clearTimeout(backHold); backHold = null; clearInterval(backRepeat); backRepeat = null; didBack = false; }
  function clearPauseWatch() { clearInterval(pauseWatch); pauseWatch = null; ring(0); }
  function clearKeys() { down.Space = down.Enter = false; braking = false; clearBack(); clearPauseWatch(); if (choice) choice.setInputHeld(false); }
  /** A key already down when a new screen opens belongs to the old one: its release is ignored, and the new screen
   *  starts with nothing pressed on its scan (no back-scan, no brake). The keys still count as down until they are
   *  released (the Timed clock stays frozen), and an Enter hold keeps counting towards Pause: a playout that ends
   *  under the hold and opens the line must not cancel it (spec 6.3). */
  function swallowHeld() {
    if (down.Space) ignore.Space = true;
    if (down.Enter) ignore.Enter = true;
    braking = false;
    clearBack();
    if (choice) choice.setInputHeld(false);
  }
  function ring(p) {
    const r = $('holdRing');
    r.classList.toggle('on', p > 0);
    r.querySelector('i').style.setProperty('--p', Math.max(0, Math.min(1, p)).toFixed(3));
  }
  /** Where a 5 s Enter hold opens Pause: the court's root (page-2 gives it onPause), or anywhere inside a
   *  restaurant that is not a card, playouts included (spec 6.3). */
  function pauseRoute() {
    if (ctx === 'card') return null;
    if (lineRoot && lineRoot.onPause && ctx === 'court') return lineRoot.onPause;
    const g = G();
    return g && g.inShift && g.inShift() ? g.pause : null;
  }
  function onKeyDown(e) {
    if (!isSwitch(e.code)) return;
    e.preventDefault();
    if (e.repeat) return;
    const k = norm(e.code);
    if (ignore[k]) ignore[k] = false;
    if (down[k]) return;
    down[k] = true; downAt[k] = performance.now();
    // A press that starts while nothing is scanned (a playout, a scene on its way) belongs to the screen that was: its
    // release is ignored, whatever is lit by then (ACCESSIBILITY.md §4: presses are never queued). It still counts as
    // down, so the Timed clock stays frozen and a 5 s Enter hold still opens Pause.
    if (choice && !choice.active) ignore[k] = true;
    // The ticket is being read: this press does nothing, now or on its release (no step, no pick, no brake, no
    // back-scan). A 5 s Enter hold still opens Pause.
    else if (locked()) ignore[k] = true;
    else if (ctx !== 'none' && choice && choice.active) {
      if (k === 'Space') braking = choice.brakePress();
      if (k !== 'Space' || !braking) choice.setInputHeld(true);
      if (k === 'Space' && !braking && !backHold && !backRepeat) {
        didBack = false;
        backHold = setTimeout(() => {
          backHold = null; didBack = true; narration = null; choice.step(-1);
          backRepeat = setInterval(() => choice.step(-1), interval());
        }, SCAN_BACK_HOLD);
      }
    }
    if (k === 'Enter' && pauseRoute()) watchPauseHold();
  }
  /** Holding Enter for 5 seconds also opens Pause (a ring shows from 2 s); that release is swallowed. */
  function watchPauseHold() {
    clearPauseWatch();
    pauseWatch = setInterval(() => {
      if (!down.Enter) { clearPauseWatch(); return; }
      const route = pauseRoute();
      if (!route) { clearPauseWatch(); return; }
      const held = performance.now() - downAt.Enter;
      if (held >= PAUSE_HOLD_MS) { clearPauseWatch(); ignore.Enter = true; route(); return; }
      if (held >= PAUSE_HOLD_SHOW) ring((held - PAUSE_HOLD_SHOW) / (PAUSE_HOLD_MS - PAUSE_HOLD_SHOW));
    }, 50);
  }
  function onKeyUp(e) {
    if (!isSwitch(e.code)) return;
    e.preventDefault();
    const k = norm(e.code);
    if (ignore[k]) { ignore[k] = false; down[k] = false; if (choice) choice.setInputHeld(down.Space || down.Enter || !!narration); return; }
    if (!down[k]) return;
    down[k] = false;
    if (k === 'Enter') clearPauseWatch();
    if (ctx === 'none' || !choice || !choice.active) return;
    // A press that acts ends a card's long words' hold (it may cut them); one that does nothing leaves them be, and so
    // does one whose choice brings words of its own to hear (How to Play, Help: a new hold).
    const before = narration;
    let acted = false;
    if (k === 'Space') {
      const wasBack = didBack, wasBrake = braking;
      clearBack(); braking = false;
      if (wasBrake) choice.brakeRelease();
      else if (!wasBack) acted = !!choice.step(1);
    } else acted = !!choice.select();
    if (acted && narration === before) narration = null;
    if (choice) choice.setInputHeld(down.Space || down.Enter || !!narration);
  }
  /** Focus lost, or the hub's input guard dropped a press: nothing may stay half-held. */
  function onBlur() {
    narration = null;
    clearKeys(); ignore.Space = ignore.Enter = false;
    if (choice) choice.cancelInput();
    if (G() && G().blur) G().blur();
  }

  /* ══ the routes in and out ══════════════════════════════════════════════ */
  function exitGame() {
    if (choice) choice.sync(null);
    ctx = 'none';
    speak('Exiting to hub');
    setTimeout(() => {
      if (window.parent && window.parent !== window) window.parent.postMessage({ action: 'focusBackButton' }, '*');
      else window.location.href = '/bennyshub/index.html';
    }, 700);
  }
  /** A one-way door: the safe choice first, and the consequence spoken on open (§7). Cancel returns to the
   *  card it came from, at -1. */
  function confirm(id, title, warn, yes, fn) { openCard('confirm', { id, title, warn, yes, fn, from: cardName, fromOpts: cardOpts }); }
  let settingsReturn = { name: 'title', opts: {} };
  /** Settings, from any card: Back returns to it. */
  function openSettings() { if (ctx === 'card' && cardName !== 'settings') settingsReturn = { name: cardName, opts: cardOpts }; openCard('settings'); }

  /* ══ SCREENS ════════════════════════════════════════════════════════════ */
  const onOff = v => (v ? 'On' : 'Off');
  const cycle = (list, v) => list[(list.indexOf(v) + 1) % list.length];
  const NAMES = {
    cooking: { simple: 'Simple', timed: 'Timed' },
    speed: { verySlow: 'Very Slow', slow: 'Slow', normal: 'Normal' },
    orders: { stars: 'Follow the Stars', one: 'One Item' },
    manager: { hintsJokes: 'Hints and Jokes', hints: 'Hints Only', off: 'Off' },
    characterVoices: { voices: 'Voices and Captions', captions: 'Captions Only', off: 'Off' },
    theme: { standard: 'Standard', contrast: 'High Contrast' },
    motion: { full: 'Full', reduced: 'Reduced' },
    textSize: { normal: 'Normal', large: 'Large', xlarge: 'Extra Large' },
  };
  const SAYS = {
    // Cooking and Order Size shape a shift when it starts (Restart Shift too), like Shift Length.
    cooking: { simple: 'Simple. You pick how done, and it always comes out that way. From the next shift.',
      timed: 'Timed. Watch it cook and take it off at the right moment. From the next shift.' },
    orders: { stars: "Follow the stars. Orders grow with the restaurant's stars. From the next shift.",
      one: 'One item. Every order in a shift is one item. From the next shift.' },
    manager: { hintsJokes: 'Hints and Jokes. Mitch points things out and cracks wise.', hints: 'Hints Only. Mitch points things out, no jokes.', off: 'Off. Mitch stays quiet.' },
  };
  /** A setting item: its label, value and what it means, said on every change. */
  function setting(id, label, value, say, change, off) {
    return { id, label, value, off, say: label + ', ' + (say || value), action() {
      change();
      refreshCard();
      const it = card.items.find(x => x.id === id);
      if (choice && it) choice.announce(it.say);
    } };
  }
  const pick = key => setting(key, labelOf(key), NAMES[key][BB.save.get(key)], (SAYS[key] || {})[BB.save.get(key)],
    () => BB.save.set(key, cycle(F().SETTING_VALUES[key], BB.save.get(key))));
  const labelOf = k => ({ cooking: 'Cooking', speed: 'Cooking Speed', orders: 'Order Size', manager: 'Assistant Manager', characterVoices: 'Character Voices',
    theme: 'Colour Profile', motion: 'Motion', textSize: 'Text Size' })[k];
  const EXIT = { title: 'Exit the game?', warn: 'You will go back to the hub.', yes: 'Exit Game' };
  /** How to Play's words: exactly spec 6.1's. */
  const HOWTO = "You run the food court with Mitch. Pick an open restaurant and work a shift: take each customer's order, make it " +
    'the way they asked, and serve it. Good shifts bring a restaurant more customers, and more customers earn it stars. A busy ' +
    'four-star restaurant gets a special event; a good event shift wins the fifth star and a gold sign. When every open ' +
    'restaurant has enough stars, a new one opens. Get all seven to five stars for a grand celebration. The first time you ' +
    'visit a restaurant, Mitch can walk you through one order.';

  const SCREENS = {
    /* the main menu (spec 6.1), over the court out of focus (js/court.js menu()): Play closes it and the court comes
       into focus with the storefront scan on the picture; there is never a list of restaurants on a card */
    title: () => ({
      top: '<div class="logo"><span class="top">BEN\'S</span><span class="main">Food Court</span></div>',
      cls: 'titleCard', title: '', sub: 'Seven restaurants. Every order just right.', speech: "Ben's Food Court. Play, How to Play, Settings, or Exit Game.",
      items: [
        { id: 'play', label: 'Play', icon: '🏬', say: 'Play. Go to the food court.', action: () => BB.court.play() },
        { id: 'howto', label: 'How to Play', icon: '❓', say: 'How to Play', action: () => openCard('howto') },
        { id: 'settings', label: 'Settings', icon: '⚙️', action: () => openSettings() },
        { id: 'exit', label: 'Exit Game', icon: '🚪', action: () => confirm('exit', EXIT.title, EXIT.warn, EXIT.yes, exitGame) },
      ],
    }),
    /* How to Play (spec 6.1, like apps/games/BENNYSRACETRACKS's howto card): the text is the body, at Text Size, and the
       whole of it is spoken on open; Back returns to the main menu, at -1 */
    howto: () => ({
      cls: 'howtoCard', title: 'How to Play', html: '<div class="howto">' + esc(HOWTO) + '</div>', speech: 'How to Play. ' + HOWTO, narrate: true,
      items: [{ id: 'back', label: 'Back', icon: '↩', say: 'Back', action: () => openCard('title') }],
    }),
    /* the court's Pause (spec 6.2): the Back in 5 sign on the court, or holding Enter 5 s once its scan is live */
    courtPause: () => ({
      title: 'Back in 5', speech: 'Paused',
      items: [
        { id: 'continue', label: 'Continue', icon: '▶️', action: () => BB.court.resume() },
        { id: 'help', label: 'Help', icon: '🆘', say: 'Help', action: () => callHelp() },
        { id: 'settings', label: 'Settings', icon: '⚙️', action: () => openSettings() },
        { id: 'menu', label: 'Main Menu', icon: '🏠', action: () => BB.court.menu() },
        { id: 'exit', label: 'Exit Game', icon: '🚪', action: () => confirm('exit', EXIT.title, EXIT.warn, EXIT.yes, exitGame) },
      ],
    }),
    /* the first visit to a restaurant (spec 6.1): Play and Skip both set tutorialDone */
    tutorialOffer: o => ({
      title: o.pack.name, sub: 'First time here? Mitch can walk you through one order.',
      speech: o.pack.name + '. First time here? Mitch can walk you through one order.', narrate: true,
      items: [
        { id: 'tutorial', label: 'Play the Tutorial', icon: '🎓', action: () => G().offer('tutorial') },
        { id: 'skip', label: 'Skip It', icon: '🍽️', action: () => G().offer('skip') },
        { id: 'court', label: 'Food Court', icon: '🏬', action: () => G().offer('court') },
      ],
    }),
    /* the five-star event is due (spec 4.4) */
    event: o => {
      const ev = o.pack.events && o.pack.events.five ? o.pack.events.five : { name: 'The five-star event' };
      return {
        title: ev.name, sub: 'The five-star event at ' + esc(o.pack.name) + '. Win it for the fifth star and the gold sign.',
        speech: ev.name + '. The five-star event at ' + o.pack.name + '. Win it for the fifth star and the gold sign.', narrate: true,
        items: [
          { id: 'event', label: 'Start the Event', icon: '⭐', action: () => G().startShift({ event: true }) },
          { id: 'shift', label: 'Normal Shift', icon: '🍽️', action: () => G().startShift() },
          { id: 'court', label: 'Food Court', icon: '🏬', action: () => G().leaveToCourt() },
        ],
      };
    },
    /* Settings (spec 6.4): the 17 rows in order; Back returns to the card it came from */
    settings: () => {
      const v = vm(), s = sm();
      const tts = v ? v.getSettings().ttsEnabled : false;
      const voice = v && v.getCurrentVoice() ? v.getVoiceDisplayName(v.getCurrentVoice()) : 'Default';
      const auto = isAuto(), simple = BB.save.get('cooking') !== 'timed';
      const gq = BB.world && BB.world.graphics;
      const gLabel = () => (gq ? gq.label() : 'Graphics quality: unavailable outside the hub');
      const gValue = () => gLabel().replace(/^Graphics quality:\s*/i, '');
      const length = +BB.save.get('shiftLength');
      return {
        title: 'Settings', sub: '', cols2: true,
        items: [
          setting('tts', 'Text to Speech', onOff(tts), null, () => v && v.toggleTTS()),
          setting('voice', 'Voice', voice, null, () => v && v.cycleVoice()),
          pick('cooking'),
          Object.assign(pick('speed'), simple ? { off: true } : {}),
          setting('shiftLength', 'Shift Length', length + ' customers', length + ' customers. From the next shift.',
            () => BB.save.set('shiftLength', cycle(F().SETTING_VALUES.shiftLength, length))),
          pick('orders'),
          pick('manager'),
          pick('characterVoices'),
          pick('theme'),
          pick('motion'),
          pick('textSize'),
          setting('graphics-quality', 'Graphics Quality', gValue(), gLabel(), () => { if (gq) gq.cycle(); }, !gq),
          setting('autoScan', 'Auto Scan', auto ? 'On — One Switch' : 'Off — Two Switches',
            auto ? 'On. One switch. ' + selectKey() + ' picks the highlighted choice.' : 'Off. Two switches. ' + scanKey() + ' moves, ' + selectKey() + ' picks.', () => s && s.toggleAutoScan()),
          setting('scanSpeed', 'Scan Speed', s ? s.getScanInterval() / 1000 + ' s' : '2 s', s ? s.getScanInterval() / 1000 + ' seconds' : null, () => s && s.cycleScanSpeed()),
          setting('sfx', 'Sound Effects', onOff(BB.save.get('sfx')), null, () => BB.save.set('sfx', !BB.save.get('sfx'))),
          { id: 'reset', label: 'Reset Progress', icon: '♻️', say: 'Reset progress. Asks first.',
            action: () => confirm('reset', 'Reset progress?', 'Every restaurant starts again: its stars, coins, tutorial offer and any shift in progress. Settings stay.',
              'Reset Progress', () => { BB.save.resetProgress(); if (BB.court.refresh) BB.court.refresh(); if (!G().afterReset()) openCard('settings'); }) },
          { id: 'back', label: 'Back', icon: '↩', action: () => openCard(settingsReturn.name, settingsReturn.opts) },
        ],
      };
    },
    /* the restaurant's Pause (spec 6.3) */
    pause: () => {
      const tut = G().inTutorial(), words = G().ticketWords(), done = !!(G().shiftDone && G().shiftDone());
      // A finished shift (Pause at its last receipt) is counted on the way out (js/game.js bank()); the tutorial is only
      // offered on a first visit, so nothing promises it again.
      const kept = tut ? 'The tutorial stops here.' : done ? 'This shift is finished and counted.' : 'This shift is saved. You can finish it later.';
      return {
        title: 'Back in 5', speech: 'Paused',
        items: [
          { id: 'continue', label: 'Continue', icon: '▶️', action: () => G().resume() },
          { id: 'ticket', label: 'Ticket', icon: '🧾', off: !words, say: 'Ticket. Hear the order again.', action: () => readTicket(G().ticketWords()) },
          { id: 'help', label: 'Help', icon: '🆘', say: 'Help', action: () => callHelp() },
          { id: 'restart', label: 'Restart Shift', icon: '🔁', action: () => confirm('restart', tut ? 'Restart the tutorial?' : 'Restart the shift?',
            tut ? 'The tutorial starts again from the first step.' : done ? 'This shift is finished and counted, and a new one starts.'
              : 'This shift starts again. Orders served so far are lost.', tut ? 'Restart Tutorial' : 'Restart Shift', () => G().restart()) },
          { id: 'settings', label: 'Settings', icon: '⚙️', action: () => openSettings() },
          { id: 'court', label: 'Food Court', icon: '🏬', action: () => confirm('court', 'Back to the food court?', kept, 'Food Court', () => G().leaveToCourt()) },
          { id: 'menu', label: 'Main Menu', icon: '🏠', action: () => confirm('menu', 'Go to the main menu?', kept, 'Main Menu', () => G().quit()) },
          { id: 'exit', label: 'Exit Game', icon: '🚪', action: () => confirm('exit', EXIT.title,
            tut ? 'The tutorial stops here, and you go back to the hub.' : done ? 'This shift is finished and counted, and you go back to the hub.'
              : 'This shift is saved, and you go back to the hub.', EXIT.yes, () => G().exitGame()) },
        ],
      };
    },
    confirm: o => ({
      title: o.title, sub: esc(o.warn), speech: o.title + ' ' + o.warn, narrate: true,
      items: [
        { id: 'cancel', label: 'Cancel', icon: '↩', action: () => openCard(o.from, o.fromOpts) },
        { id: 'yes', label: o.yes, icon: '✔️', action: o.fn },
      ],
    }),
    /* the results (spec 6.3): the stars gained, a restaurant opened, the gold sign, the celebration */
    results: o => {
      const words = o.words || [];
      const head = o.tutorial ? 'Tutorial done' : o.event === 'won' ? 'Event won' : o.event === 'failed' ? 'Not this time' : 'Shift done';
      const sub = o.tutorial ? 'Ready for a real shift?' : o.orders + ' orders · ' + o.coins + ' coins in tips';
      // The average rating, not every order's stars in a row (8 orders would fill the card with 24).
      const rated = o.stars && o.stars.length;
      const avg = rated ? Math.round(o.avgStars * 10) / 10 : 0, full = Math.round(avg);
      const avgText = String(avg) + (avg === 1 ? ' star' : ' stars');
      return {
        title: head, sub,
        html: (rated ? '<p class="stars">' + '★'.repeat(full) + '☆'.repeat(3 - full) + '</p><p class="avg">Average rating: ' + avgText + '</p>' : '') +
          (words.length ? '<p class="news">' + esc(words.join(' ')) + '</p>' : ''),
        speech: o.tutorial ? 'Tutorial done. Ready for a real shift?'
          : head + '. ' + o.orders + ' orders. ' + (rated ? 'Average rating, ' + avgText + '. ' : '') + o.coins + ' coins in tips. ' + words.join(' '),
        narrate: true,
        items: [
          { id: 'again', label: o.tutorial ? 'Start a Shift' : 'Another Shift', icon: '🍽️', action: () => G().again() },
          { id: 'court', label: 'Food Court', icon: '🏬', action: () => G().leaveToCourt() },
          { id: 'exit', label: 'Exit Game', icon: '🚪', action: () => confirm('exit', EXIT.title, EXIT.warn, EXIT.yes, exitGame) },
        ],
      };
    },
  };

  function applyLook() {
    document.body.dataset.motion = BB.save.get('motion');
    document.body.dataset.text = BB.save.get('textSize');
    document.body.dataset.theme = BB.save.get('theme');
  }

  function init() {
    initChoice();
    applyLook();
    BB.save.onChange(applyLook);
    if (sm()) sm().subscribe(() => { if (ctx === 'card') refreshCard(); });
    window.addEventListener('keydown', onKeyDown);
    window.addEventListener('keyup', onKeyUp);
    window.addEventListener('blur', onBlur);
    window.addEventListener('narbe-input-cancelled', onBlur);
    window.addEventListener('resize', () => { frame(); fitHowto(); });
    // A phone or tablet turned upright: bb.css covers the game with "Turn your phone sideways" (#turn, the same media
    // query), and a shift or the court's scan pauses, as a 5 s Enter hold would, so nothing happens unseen.
    const upright = window.matchMedia && window.matchMedia('(orientation: portrait) and (pointer: coarse)');
    if (upright && upright.addEventListener) upright.addEventListener('change', e => { if (!e.matches) return; const go = pauseRoute(); if (go) go(); });
    // The bracket frame follows a lit card item when its list scrolls.
    document.addEventListener('scroll', frame, true);
    document.addEventListener('click', e => {
      const el = e.target.closest('.ctl, .prop, .store');
      if (el && el.dataset.id) pointAndPick(el.dataset.id);
    });
  }

  /** For the jsdom checks: where the scan is and what is on offer. card is the open card, or ''. */
  function __dbg() {
    const st = choice ? choice.getState() : null, cur = choice && choice.context;
    return { ctx, card: cardName, place: document.body.dataset.place, index: st ? st.index : -1, id: st ? st.id : null, depth: st ? st.depth : 0,
      backStop: !!(st && st.backStop), parked: !!(st && st.parked), items: cur ? cur.items.map(it => it.id) : [], active: !!(choice && choice.active),
      held: heldKeys(), scan: st ? { braked: !!st.braked, inputHeld: !!st.inputHeld, waiting: !!st.waitingForSpeech, suspended: !!st.suspended, keyHeld: !!st.held } : null };
  }

  BB.ui = { init, line, fromBlank, suspend, openCard, closeCard, refreshCard, announce, narrate, readTicket, locked, confirm, openSettings, exitGame, heldKeys, __dbg,
    /** The id of the highlighted choice, or null (the blank, a playout). */
    litId: () => (choice && choice.active ? choice.getState().id : null),
    /** A click or tap on a choice by its id (the court's storefronts, hit-tested on their outlines by js/court.js). */
    pick: pointAndPick,
    get context() { return ctx; }, set context(v) { ctx = v; }, get card() { return cardName; } };
})();
