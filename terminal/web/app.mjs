import { Api, friendlyError } from './api.mjs';
import { Tabs, shortTabLabel, defaultFontSize, clampFontSize, tabKey, parseTab, parseLink, linkMachine, machineColour, validShellId } from './model.mjs';
import { SYMBOLS } from './keys.mjs';
import { readTabs, saveTabs, viewportBox } from './terminal.mjs';
import { Connection } from './socket.mjs';
import { matchingCode } from './owner.mjs';
// PBc (owner, 2026-12-10): with no input to any pane and no new tab for 15 minutes, the page drops its pass.
export const IDLE_LOCK = 15 * 60 * 1000;
const IDLE_WORDS = 'Locked after 15 minutes idle';
// Session refusals lock the page; only other failures mark a machine offline.
const locks = error => ['unauthorized', 'stepup_required', 'killed', 'key_reset', 'not_paired'].includes(error?.code);
// What a tab whose shell has gone says (audit terminal-web-1; FT2).
const ENDED = 'Shell ended · reopen it with +';
// A saved tab is one shell: its machine and its id (FT2).
const shellOf = entry => `${entry.machine}/${entry.id}`;
// "+ new" gave up waiting for the shell (review 156 R4).
const START_TIMEOUT = Symbol('start timeout');
// What a revoke the gateway could not save says (DS1).
const NOT_SAVED = "Revoked for now, but not saved: a restart could bring this device back. Check the gateway's disk.";

export class TerminalApp {
  constructor({ document, window, api = new Api(), storage, confirm = message => window.confirm(message),
    createPane, makeConnection = options => new Connection(options), now = () => Date.now(), subtle = globalThis.crypto?.subtle }) {
    Object.assign(this, { document, window, api, storage, confirm, createPane, makeConnection, now, subtle });
    this.pairTimer = null;
    this.idleTimer = null;
    this.idleGen = 0;
    this.panelGen = 0;
    this.mintingGen = null;
    this.tabs = new Tabs();
    this.panes = new Map();
    this.saved = readTabs(storage);
    // Tabs saved before FT2 named a shell with no id: they are dropped once, quietly (FT2 item 6).
    const stored = this.read('terminal-tabs');
    if (stored !== null && stored !== JSON.stringify(this.saved)) saveTabs(storage, this.saved);
    // The saved tabs this page instance owns: the ones it loaded, opened or kept offline (audit terminal-web-5).
    this.owned = new Set(this.saved.map(shellOf));
    // The shell id of each open tab, by tab key (FT2).
    this.ids = new Map();
    this.offline = [];
    this.fontSize = clampFontSize(this.read('terminal-font'))
      ?? defaultFontSize(window.visualViewport?.width ?? window.innerWidth ?? 1440);
    this.machine = '';
    this.epoch = 0;
    this.symbols = false;
    // BT1: the Machines page's btop link, #open=<machine>&run=btop. It is read once and
    // cleared at once, so a reload never runs it again. The first start() that reaches the
    // ready page takes it in that same step (BT1d); signin() and leaving the page drop it if not yet taken.
    this.signinShown = false;
    const hash = window.location?.hash;
    this.link = hash ? parseLink(hash) : null;
    if (hash) window.history.replaceState(window.history.state, '', window.location.pathname + window.location.search);
    this.$ = id => document.getElementById(id);
    this.$('label').value = api.platform;
    this.$('signin-form').onsubmit = event => {
      event.preventDefault();
      return this.run(async () => {
        this.$('signin-submit').disabled = true;
        try {
          if (this.mode === 'unlock') await api.unlock();
          else if (this.mode === 'signin') {
            try { await api.signIn(); } catch (error) {
              // Only not_paired says the gateway no longer knows this device: handleError forgets
              // the pairing then. A refusal with its own screen goes there too; one with no code
              // (a network failure, a cancelled passkey) shows its own retry message.
              if (!error?.code || ['not_paired', 'killed', 'key_reset', 'passkeys_unavailable'].includes(error.code)) throw error;
              // Any other refusal may be temporary (an expired challenge, a full session table), so the
              // pairing is kept: the user tries again, or pairs again with the button below the form (FT2 item 7).
              this.message('Sign-in did not go through. Try again, or choose Pair this device instead if it was removed.');
              return;
            }
          } else if (this.mode === 'enroll') {
            // The first-time setup code needs a browser passkey: never inside the app (review 139 F3).
            const setup = !api.inApp && this.$('kind-setup').checked;
            const typed = this.$('code').value;
            this.$('code').value = '';
            const label = this.$('label').value.trim() || api.platform;
            if (setup) await api.enroll(typed.trim(), label);
            else await api.pair(typed.replace(/\s+/g, ''), label);
            this.remember();
          }
          // On any other screen (the first check could not connect) Continue checks again (review 129 F3).
          await this.start();
        } finally { this.$('signin-submit').disabled = false; }
      });
    };
    this.$('kind-pair').onchange = this.$('kind-setup').onchange = () => this.codeKind();
    this.$('signin-pair').onclick = () => { this.signin('enroll'); this.message(''); };
    this.$('font-button').onclick = () => this.run(() => this.fontPanel());
    this.$('add-shell').onclick = () => this.run(() => this.picker());
    this.$('devices-button').onclick = () => this.run(() => this.devices());
    this.$('current-tab').onclick = () => this.showTabs();
    this.$('panel-close').onclick = () => this.closePanel();
    this.$('latest').onclick = () => this.panes.get(this.tabs.current)?.pane.latest();
    this.$('symbol-toggle').onclick = () => { this.symbols = !this.symbols; this.renderKeys(); };
    // Prevent touch controls from dismissing the terminal's on-screen keyboard.
    this.$('keybar').onpointerdown = event => event.preventDefault();
    this.renderKeys();
    const resize = () => this.resize();
    window.addEventListener('resize', resize);
    window.visualViewport?.addEventListener('resize', resize);
    window.visualViewport?.addEventListener('scroll', resize);
    window.addEventListener('pagehide', () => { this.link = null; this.stopPanes(); });
    window.addEventListener('pageshow', event => event.persisted ? this.start() : undefined);
    this.resize();
  }
  read(key) { try { return this.storage?.getItem(key) ?? null; } catch { return null; } }
  write(key, value) { try { if (value === null) this.storage?.removeItem(key); else this.storage?.setItem(key, value); } catch { /* Storage may be disabled. */ } }
  // Whether this browser or app has paired before, so a lost session unlocks
  // with Touch ID instead of asking for a code. Not a secret: the gateway decides.
  isPaired() { return this.read('terminal-paired') === '1'; }
  remember() { this.write('terminal-paired', '1'); }
  forget() { this.write('terminal-paired', null); }
  element(tag, text, className) {
    const element = this.document.createElement(tag);
    if (text !== undefined) element.textContent = text;
    if (className) element.className = className;
    return element;
  }
  button(text, action, className) {
    const button = this.element('button', text, className);
    button.type = 'button';
    button.onclick = () => this.run(action);
    return button;
  }
  async run(action) {
    this.message('');
    // An error that answers after the session changed (a lock, an unlock, a left
    // page) belongs to the old session: it never locks, signs out or banners the
    // new one (reviews 153, 156, 157). start() bumps the epoch before calling run.
    const epoch = this.epoch;
    try { return await action(); } catch (error) { if (!this.stale(epoch, error)) this.handleError(error); }
  }
  // Whether an error from the session at `epoch` is dropped: it is when the session
  // has changed since, except "killed" while the page is locked, which shows the
  // switched-off screen rather than an unlock that cannot work (review 158 M2).
  stale(epoch, error) {
    if (epoch === this.epoch) return false;
    return !(error?.code === 'killed' && ['unlock', 'signin', 'enroll'].includes(this.mode));
  }
  message(text) { this.$('message').textContent = text; this.$('message').hidden = !text; }
  handleError(error) {
    if (error?.code === 'unauthorized') this.signin(this.isPaired() ? 'signin' : 'enroll');
    // The app deleted its key, or the gateway's registry no longer has this device (FT2 item 7): pair again.
    if (error?.code === 'key_reset' || error?.code === 'not_paired') { this.forget(); this.signin('enroll'); }
    if (error?.code === 'stepup_required') this.signin('unlock');
    if (error?.code === 'killed') this.signin('killed');
    // A paired device going back to "Unlock with Touch ID" needs no code banner.
    this.message(error?.code === 'unauthorized' && this.mode === 'signin' ? '' : friendlyError(error));
    if (error?.code === 'owner_unverified') void this.showOwnCode();
  }
  // PBc: the not-approved words add this device's own code, to match on the approving app's sheet.
  // Only while those words are still the message, in the same session.
  async showOwnCode() {
    const epoch = this.epoch, words = friendlyError({ code: 'owner_unverified' });
    let code;
    try { code = await this.ownCode(); } catch { return; }
    if (code && epoch === this.epoch && this.$('message').textContent === words) this.message(`${words} This device's code: ${code}`);
  }
  async ownCode(devices) {
    devices ??= (await this.api.devices()).devices;
    const key = devices.find(device => device.self)?.ownerKeys?.[0];
    return key ? matchingCode(key, this.subtle) : null;
  }
  // PBc: the idle clock runs while the page is ready; input to any pane or a new tab starts it again.
  armIdle() {
    this.stopIdle();
    if (this.mode !== 'ready') return;
    const gen = this.idleGen;
    this.idleTimer = this.window.setTimeout(() => this.idleLock(gen), IDLE_LOCK);
  }
  stopIdle() {
    this.idleGen++;
    if (this.idleTimer !== null) this.window.clearTimeout(this.idleTimer);
    this.idleTimer = null;
  }
  // The pass and its session key are deleted; the page stays open and the next agent action unlocks
  // with one Touch ID. The clock starts again, for a pass minted later without input. Every way out
  // of the ready page (stopPanes) and every restart bumps idleGen, so a stale timer does nothing.
  async idleLock(gen) {
    if (gen !== this.idleGen) return;
    await this.api.dropPass?.();
    if (gen !== this.idleGen) return;
    this.message(IDLE_WORDS);
    this.armIdle();
  }
  stopPanes() {
    this.epoch++;
    this.panelGen++;
    this.stopPairTimer();
    this.stopIdle();
    this.$('panel').hidden = true;
    this.mode = 'suspended';
    for (const { pane, host } of this.panes.values()) { pane.dispose(); host.remove(); }
    this.panes.clear();
    this.tabs = new Tabs();
  }
  signin(mode) {
    // BT1d (review 190): a btop link not yet taken outlives only the first sign-in, pairing or unlock screen the page shows; any other screen, the switched-off one included, drops it.
    if (mode === 'killed' || this.signinShown) this.link = null;
    this.signinShown = true;
    // PB item 8: a lock, a sign-out, a key_reset or a switched-off terminal deletes the session key
    // and pass; the next unlock or sign-in mints new ones.
    void this.api.dropPass?.();
    this.stopPanes();
    this.mode = mode;
    this.$('terminal-screen').hidden = true;
    this.$('signin-screen').hidden = false;
    this.$('enroll-fields').hidden = mode !== 'enroll';
    this.$('signin-pair').hidden = mode !== 'signin';
    this.$('code').required = mode === 'enroll';
    this.$('kind-pair').checked = true;
    this.$('kind-setup').checked = false;
    // The first-time setup code needs a browser passkey; inside the app a new
    // phone pairs with a code from a trusted device and its own Touch ID key.
    this.$('kind-setup-option').hidden = Boolean(this.api.inApp);
    this.codeKind();
    this.$('signin-title').textContent = mode === 'signin' ? 'Unlock with Touch ID' : mode === 'enroll' ? 'Sign in this device'
      : mode === 'unlock' ? 'Unlock with Touch ID' : 'Terminal switched off';
    this.$('signin-submit').textContent = mode === 'enroll' ? (this.api.inApp ? 'Pair with Touch ID' : 'Create passkey') : 'Unlock with Touch ID';
    this.$('signin-submit').hidden = mode === 'killed';
    this.$('add-shell').disabled = this.$('devices-button').disabled = true;
    this.closePanel();
    this.renderTabs();
  }
  // A pairing code is six digits typed from another screen; the setup code stays hidden.
  codeKind() {
    const setup = this.$('kind-setup').checked;
    const code = this.$('code');
    // Never let a typed setup code become visible: switching clears the field.
    code.value = '';
    this.$('code-label').textContent = setup ? 'First-time setup code' : 'Pairing code from another device';
    code.type = setup ? 'password' : 'text';
    code.setAttribute('inputmode', setup ? 'text' : 'numeric');
    code.setAttribute('autocomplete', setup ? 'off' : 'one-time-code');
  }
  async start() {
    const epoch = ++this.epoch;
    return this.run(async () => {
      const me = await this.api.me();
      if (epoch !== this.epoch) return;
      if (!me.stepUpFresh) { this.signin('unlock'); return; }
      this.machine = me.machine;
      this.mode = 'ready';
      this.armIdle();
      // BT1d (review 190): the ready page takes the link in this same step; nothing puts it back.
      // It opens after the saved tabs are restored: opening it first would let its persist()
      // overwrite the saved list before the restore reads it, and take one of the six places.
      const link = this.link;
      this.link = null;
      this.$('signin-screen').hidden = true;
      this.$('terminal-screen').hidden = false;
      this.$('add-shell').disabled = this.$('devices-button').disabled = false;
      this.colour(this.machine);
      // Reopen saved tabs whose shells still exist, by id (FT2): a saved tab reattaches only to the
      // shell with its id. One whose name now belongs to another shell (another id) is never attached:
      // it opens as ended, so the user sees what happened. One whose name is gone is dropped.
      const saved = this.saved;
      const chosen = new Map(), offline = [];
      for (const machine of [...new Set(saved.map(entry => entry.machine))]) {
        let shells;
        try { ({ shells } = await this.api.shells(this.remote(machine))); } catch (error) {
          if (this.stale(epoch, error)) return; // stale: nothing opens in the new session (review 156 R3)
          if (locks(error)) throw error;
          // An offline machine's tabs stay saved for a later restore (review 156 R7).
          offline.push(...saved.filter(entry => entry.machine === machine));
          continue;
        }
        if (epoch !== this.epoch) return;
        for (const entry of saved.filter(e => e.machine === machine)) {
          const listed = shells.find(s => s.name === entry.name);
          if (!listed) continue;
          const key = tabKey(entry.machine, entry.name), ended = listed.id !== entry.id;
          // Two saved entries for one name (two pages' shells): the live one wins, then the first.
          if (!chosen.has(key) || (chosen.get(key).ended && !ended)) chosen.set(key, { entry, ended });
        }
      }
      if (epoch !== this.epoch) return;
      this.offline = offline;
      for (const entry of saved) {
        const pick = chosen.get(tabKey(entry.machine, entry.name));
        if (pick?.entry === entry) await this.open(tabKey(entry.machine, entry.name), { id: entry.id, ended: pick.ended });
      }
      // Save the cleaned list even when no saved tab opened, so a dropped tab cannot come back (review 198 F3).
      if (epoch !== this.epoch) return;
      this.persist();
      this.renderTabs();
      await this.openLink(epoch, link);
    });
  }
  // BT1: once signed in, the link opens a new shell on a machine the hub lists and types
  // the allow-listed command once, when that shell first connects. start() has already
  // taken the link (BT1d). If the session changes before or during a wait (a lock, an
  // unlock, a left page: each bumps the epoch) or a request fails, the link is lost; the
  // user clicks btop again.
  async openLink(epoch, link) {
    const live = () => epoch === this.epoch && this.mode === 'ready';
    if (!link || !live()) return;
    const { machines } = await this.api.machines();
    if (!live()) return;
    // The Machines page may name the machine in another case: the hub's own name is used from here (BT1b).
    const machine = linkMachine(machines.map(m => m.name), link.machine);
    if (!machine) return;
    // A full row would leave the new shell running with no tab.
    if (this.tabs.names.length >= 6) { this.message('You can open at most six tabs. Detach one to continue.'); return; }
    const made = await this.api.createShell(this.remote(machine));
    if (!live()) return; // a start from before a lock opens nothing later (as review 153 F3)
    await this.open(tabKey(machine, made.name), { id: made.id, onConnected: connection => connection.send(link.keys) });
  }
  // The machine to name in requests: none for the hub's own shells.
  remote(machine) { return machine === this.machine ? undefined : machine; }
  colour(machine) {
    const hash = machineColour(machine);
    for (let i = 0; i < 6; i++) this.$('app').classList.toggle(`machine-${i}`, i === hash);
  }
  // Opens the shell with this id (FT2). onConnected runs once, the first time a connection this
  // call starts is ready (BT1). An ended tab (its name now belongs to another shell) gets a pane
  // and never connects.
  async open(name, { id, ended = false, onConnected } = {}) {
    if (this.mode !== 'ready') return;
    if (!parseTab(name)) name = tabKey(this.machine, name);
    if (!parseTab(name)) return; // an invalid key opens nothing (review 146 F4)
    // A shell with no id could not be told from a later one with its name (FT2).
    if (!validShellId(id)) { this.message('That shell cannot be opened: its machine gave no shell id. Update the terminal on that machine.'); return; }
    // An open tab is saved as open, so a later detach forgets it (review 156 R7).
    this.offline = this.offline.filter(entry => tabKey(entry.machine, entry.name) !== name);
    if (!this.tabs.open(name)) { this.message('You can open at most six tabs. Detach one to continue.'); return; }
    this.armIdle();
    // A pane whose connection stopped for good (its shell ended) is replaced, so reopening
    // the name, or a "+ new" that gets the same name back, attaches afresh (audit terminal-web-1);
    // so is one for another shell id (FT2).
    const old = this.panes.get(name);
    if (old && (old.connection.stopped || this.ids.get(name) !== id)) { old.pane.dispose(); old.host.remove(); this.panes.delete(name); }
    this.ids.set(name, id);
    if (!this.panes.has(name)) {
      const host = this.element('div', undefined, 'terminal-pane');
      this.$('terminal-stack').append(host);
      const { machine, shell } = parseTab(name);
      let ready = onConnected;
      const setState = state => {
        const entry = this.panes.get(name);
        if (entry) entry.state = state;
        if (this.tabs.current === name) this.$('connection-state').textContent = state;
        if (state === 'Connected' && ready) { const run = ready; ready = null; run(connection); }
      };
      const connection = this.makeConnection({ api: this.api, shell, id, machine: this.remote(machine), host: this.window.location.host,
        onData: (data, done) => {
          const entry = this.panes.get(name);
          if (entry) entry.pane.output(data, done); else done();
        },
        onState: setState,
        // A refusal that does not lock the page ends this tab's connection: say so, so typing is not lost unseen.
        // PB item 10: a machine that does not accept this device's owner proof says so; the shell has not ended.
        onError: error => { if (!locks(error)) setState(error?.code === 'owner_unverified' ? friendlyError(error) : ENDED); this.handleError(error); },
      });
      const pane = this.createPane({ host, connection, fontSize: this.fontSize, onInput: () => this.armIdle(),
        onLatest: show => { if (this.tabs.current === name) this.$('latest').hidden = !show; },
        onKeys: () => { if (this.tabs.current === name) this.renderKeys(); },
      });
      this.panes.set(name, { host, pane, connection, state: ended ? ENDED : 'Connecting…' });
      if (ended) connection.stop(); else void connection.start();
    }
    this.select(name);
    this.persist();
    this.closePanel();
  }
  select(name) {
    this.tabs.select(name);
    this.colour(parseTab(this.tabs.current)?.machine ?? this.machine);
    for (const [shell, { pane }] of this.panes) pane.setActive(shell === this.tabs.current);
    this.renderTabs();
  }
  detach(name) {
    const entry = this.panes.get(name);
    if (entry) { entry.pane.dispose(); entry.host.remove(); this.panes.delete(name); }
    this.tabs.close(name);
    this.select(this.tabs.current);
    this.persist();
  }
  // Open tabs first, then saved tabs whose machine was offline at the last restore (review 156 R7),
  // six in all in memory as in storage, so a later restore never passes six (review 161 F1).
  persist() {
    this.offline = this.offline.slice(0, Math.max(0, 6 - this.tabs.names.length)); // open() already took out what is open
    const open = this.tabs.names.map(key => ({ machine: parseTab(key).machine, id: this.ids.get(key), name: parseTab(key).shell }));
    this.saved = [...open, ...this.offline];
    // Each page instance writes only the tabs it owns, by shell id; another page's saved tabs stay,
    // after this page's own, within six (saveTabs drops repeats; audit terminal-web-5).
    const others = readTabs(this.storage).filter(entry => !this.owned.has(shellOf(entry)));
    this.owned = new Set(this.saved.map(shellOf));
    saveTabs(this.storage, [...this.saved, ...others]);
  }
  tabLabel(key) { const t = parseTab(key); return t ? `${t.machine} · ${t.shell}` : key; }
  renderTabs() {
    this.$('tabs').replaceChildren();
    for (const name of this.tabs.names) {
      const { machine, shell } = parseTab(name);
      const row = this.element('div', undefined, `session-tab machine-${machineColour(machine)}`);
      const button = this.button(shortTabLabel(machine, shell), () => this.select(name), 'tab-name');
      button.title = this.tabLabel(name);
      button.setAttribute('role', 'tab');
      button.setAttribute('aria-selected', name === this.tabs.current);
      const close = this.button('×', () => this.detach(name), 'detach');
      close.setAttribute('aria-label', `Detach ${name}`);
      row.append(button, close);
      this.$('tabs').append(row);
    }
    this.$('current-tab').textContent = this.tabs.current ? this.tabLabel(this.tabs.current) : 'Choose a shell';
    this.$('current-tab').title = this.$('current-tab').textContent;
    this.$('current-tab').disabled = this.mode !== 'ready';
    this.$('empty').hidden = this.tabs.names.length > 0;
    this.$('connection-state').textContent = this.panes.get(this.tabs.current)?.state ?? 'Choose a shell with +';
    if (!this.tabs.current) this.$('latest').hidden = true;
    this.renderKeys();
  }
  panel(title) {
    this.panelGen++;
    this.stopPairTimer();
    this.$('panel-title').textContent = title;
    this.$('panel-body').replaceChildren();
    this.$('panel').hidden = false;
    return this.$('panel-body');
  }
  closePanel() { this.panelGen++; this.stopPairTimer(); this.$('panel').hidden = true; }
  showTabs() {
    if (this.mode !== 'ready') return;
    const body = this.panel('Open shells');
    for (const name of this.tabs.names) {
      const row = this.element('div', undefined, 'list-row');
      row.append(this.button(this.tabLabel(name), () => { this.select(name); this.closePanel(); }, 'row-main'),
        this.button('Detach', () => { this.detach(name); this.showTabs(); }));
      body.append(row);
    }
    if (!this.tabs.names.length) body.append(this.button('Choose a shell', () => this.picker()));
  }
  // The panel opens at once; every machine is asked together and filled in as
  // it answers, so a slow or stuck machine holds up only its own section.
  async picker() {
    if (this.mode !== 'ready') return; // never over a locked or suspended page (review 153 F1)
    const epoch = this.epoch;
    const body = this.panel('Shells');
    const gen = this.panelGen;
    const live = () => epoch === this.epoch && this.mode === 'ready' && gen === this.panelGen;
    const waiting = this.element('p', 'Loading…', 'muted');
    body.append(waiting);
    let machines;
    try { ({ machines } = await this.api.machines()); } catch (error) {
      // An answer from before a lock or a newer picker is stale: no lock, no banner (review 153 F2).
      if (this.stale(epoch, error)) return;
      if (live()) this.closePanel(); else if (!locks(error)) return;
      throw error;
    }
    if (!live()) return;
    waiting.hidden = true;
    await Promise.all(machines.map(m => {
      const head = this.element('h3', m.online ? m.name : `${m.name} · offline`, `machine-head machine-${machineColour(m.name)}`);
      const section = this.element('div', undefined, 'machine-section');
      body.append(head, section);
      if (!m.online) return undefined;
      const note = this.element('p', 'Loading…', 'muted');
      section.append(note);
      return this.api.shells(this.remote(m.name)).then(result => {
        if (!live()) return;
        note.hidden = true;
        this.machineShells(section, m, result);
      }, error => {
        if (this.stale(epoch, error)) return;
        if (locks(error)) throw error;
        if (!live()) return;
        note.hidden = true;
        head.textContent = `${m.name} · offline`;
      });
    }));
  }
  machineShells(section, m, result) {
    for (const shell of result.shells) {
      const key = tabKey(m.name, shell.name);
      const row = this.element('div', undefined, 'list-row');
      row.append(this.button(shell.name, () => this.open(key, { id: shell.id }), 'row-main'),
        this.element('span', shell.attached ? 'Attached' : 'Available', 'muted'),
        this.button('End', () => this.endShell(key, shell.id), 'danger'));
      section.append(row);
    }
    const label = `+ new on ${m.name}`;
    const create = this.button(label, async () => {
      // One shell at a time in this session: further taps wait for this one to
      // open. A start from before a lock neither blocks nor opens later (review 153 F3).
      // One that never answers gives up after 20 seconds; its late answer opens nothing (review 156 R4).
      const epoch = this.epoch;
      if (this.starting?.epoch === epoch) return;
      const start = this.starting = { epoch };
      create.disabled = true;
      create.textContent = `Starting a shell on ${m.name}…`;
      let timer;
      const late = new Promise((_, reject) => { timer = this.window.setTimeout(() => reject(START_TIMEOUT), 20000); });
      try {
        const made = await Promise.race([this.api.createShell(this.remote(m.name)), late]);
        if (epoch === this.epoch) await this.open(tabKey(m.name, made.name), { id: made.id });
      } catch (error) {
        if (this.stale(epoch, error)) return;
        if (error !== START_TIMEOUT) throw error;
        this.message(`The shell on ${m.name} did not start in time. Try again.`);
      } finally {
        this.window.clearTimeout(timer);
        if (this.starting === start) this.starting = null;
        create.disabled = false;
        create.textContent = label;
      }
    });
    create.disabled = result.shells.length >= result.max || this.tabs.names.length >= 6;
    section.append(create);
  }
  async endShell(key, id) {
    if (!parseTab(key)) key = tabKey(this.machine, key);
    if (!parseTab(key)) return; // an invalid key ends nothing (review 146 F4)
    const { machine, shell } = parseTab(key);
    if (!this.confirm(`End ${shell} on ${machine}? Its running work will stop.`)) return;
    // An End that answers after a lock or a left page belongs to the old session:
    // it must not detach (which would rewrite the saved tabs) or lock the new one (review 156 R1, R2).
    const epoch = this.epoch;
    try { await this.api.endShell(shell, this.remote(machine), id); } catch (error) {
      if (this.stale(epoch, error)) return;
      // TH1-7: the name now belongs to another shell. Keep the tab, say so, and show the real list.
      if (error?.code === 'not_found') { this.message('Shell changed'); await this.picker(); return; }
      throw error;
    }
    if (epoch !== this.epoch) return;
    this.detach(key);
    await this.picker();
  }
  async devices() {
    const epoch = this.epoch;
    const { devices } = await this.api.devices();
    const code = await this.ownCode(devices).catch(() => null);
    if (epoch !== this.epoch || this.mode !== 'ready') return;
    const body = this.panel('Devices');
    // PB item 10, rulings Q2 and Q3: another device the hub says is not endorsed is not approved for
    // the machines yet; Approve endorses its first owner key. PBc: only the Lab Ops app approves.
    for (const device of devices) {
      const row = this.element('div', undefined, 'list-row');
      row.append(this.element('span', `${device.label}${device.self ? ' · this device' : ''}`, 'row-main'));
      if (device.self && code) row.append(this.element('span', `This device's code: ${code}`, 'muted'));
      if (!device.self && device.endorsed === false) {
        row.append(this.element('span', 'Not approved for machines', 'muted'));
        if (device.ownerKeys?.length) {
          row.append(this.api.inApp ? this.button('Approve', () => this.approve(device))
            : this.element('span', friendlyError({ code: 'approve_in_app' }), 'muted'));
        }
      }
      row.append(this.button('Revoke', () => this.revoke(device), 'danger'));
      body.append(row);
    }
    const pairing = this.element('div', undefined, 'pairing');
    pairing.append(this.element('p', 'Open this page on the new device and enter the code shown here. A code works once, for two minutes.', 'muted'),
      this.button('Show pairing code', () => this.pairCode(pairing)));
    body.append(this.element('h3', 'Pair a device'), pairing);
  }
  // One request per panel: a double tap is dropped, but a reopened panel is not.
  async pairCode(pairing) {
    const gen = this.panelGen;
    if (this.mintingGen === gen) return;
    this.mintingGen = gen;
    try { await this.showPairCode(pairing); } finally { if (this.mintingGen === gen) this.mintingGen = null; }
  }
  async showPairCode(pairing) {
    const epoch = this.epoch, gen = this.panelGen;
    // The panel this code belongs to is still the one on screen.
    const current = () => epoch === this.epoch && gen === this.panelGen && this.mode === 'ready';
    let minted;
    try {
      try { minted = await this.api.mintPairing(); } catch (error) {
        if (error?.code !== 'stepup_required') throw error;
        if (!current()) return; // no Touch ID once the panel is gone (review 136)
        // Unlock in place so the open terminals stay attached.
        await this.api.unlock();
        if (!current()) return;
        minted = await this.api.mintPairing();
      }
    } catch (error) {
      // An abandoned request drops errors that do not lock, so none banners a newer
      // panel (review 137 F137-1); lock errors still lock, as in the picker (review 161 F2).
      if (current() || locks(error)) throw error;
      return;
    }
    if (!current()) return;
    this.stopPairTimer();
    const code = this.element('p', `${minted.code.slice(0, 3)} ${minted.code.slice(3)}`, 'pair-code');
    const left = this.element('p', '', 'muted');
    pairing.replaceChildren(code, left);
    // Returns whether the code is still live, from a single reading of the clock.
    const update = () => {
      const seconds = Math.max(0, Math.ceil((minted.expiresAt - this.now()) / 1000));
      if (seconds > 0) { left.textContent = `Expires in ${Math.floor(seconds / 60)}:${String(seconds % 60).padStart(2, '0')}`; return true; }
      this.stopPairTimer();
      pairing.replaceChildren(this.element('p', 'Code expired.', 'muted'), this.button('Show a new code', () => this.pairCode(pairing)));
      return false;
    };
    if (update()) this.pairTimer = this.window.setInterval(update, 1000);
  }
  stopPairTimer() {
    if (this.pairTimer !== null) this.window.clearInterval(this.pairTimer);
    this.pairTimer = null;
  }
  // One Touch ID while the session is fresh; a stale step-up unlocks in place first, so the open
  // terminals stay attached, as for a pairing code. Nothing asks for Touch ID once the panel is gone.
  // PBc: the app's sheet names the device by the label the hub lists.
  async approve(device) {
    const epoch = this.epoch, gen = this.panelGen;
    const current = () => epoch === this.epoch && gen === this.panelGen && this.mode === 'ready';
    try { await this.api.endorse(device.id, device.ownerKeys[0], device.label); } catch (error) {
      if (error?.code !== 'stepup_required') throw error;
      if (!current()) return;
      await this.api.unlock();
      if (!current()) return;
      await this.api.endorse(device.id, device.ownerKeys[0], device.label);
    }
    if (epoch === this.epoch && this.mode === 'ready') await this.devices();
  }
  async revoke(device) {
    if (!this.confirm(`Revoke ${device.label}? Its terminal connections will close.`)) return;
    const epoch = this.epoch;
    // DS1: the gateway revoked the device but could not save that; it is revoked
    // in memory, so the page carries on as for a revoke and says so.
    let unsaved = false;
    try { await this.api.revoke(device.id); } catch (error) { if (error?.code !== 'not_saved') throw error; unsaved = true; }
    if (device.self) { this.forget(); this.signin('enroll'); if (unsaved) this.message(NOT_SAVED); }
    else if (epoch === this.epoch) { await this.devices(); if (unsaved && epoch === this.epoch) this.message(NOT_SAVED); } // review 158 M1
  }
  fontPanel() {
    const body = this.panel('Text size');
    const row = this.element('div', undefined, 'font-row');
    row.append(this.button('A−', () => this.setFont(this.fontSize - 1)),
      this.element('span', `${this.fontSize} px`, 'font-size'),
      this.button('A+', () => this.setFont(this.fontSize + 1)));
    body.append(row, this.button('Default for this screen', () => this.setFont(null)));
  }
  setFont(size) {
    const width = this.window.visualViewport?.width ?? this.window.innerWidth ?? 1440;
    this.fontSize = size === null ? defaultFontSize(width) : clampFontSize(size);
    this.write('terminal-font', size === null ? null : String(this.fontSize));
    for (const { pane } of this.panes.values()) pane.setFontSize?.(this.fontSize);
    this.fontPanel();
  }
  renderKeys() {
    this.$('key-cells').replaceChildren();
    const pane = this.panes.get(this.tabs.current)?.pane;
    const keys = this.symbols ? SYMBOLS : ['esc', 'tab', 'ctrl', 'alt', 'left', 'down', 'up', 'right'];
    const arrows = { left: '←', down: '↓', up: '↑', right: '→' };
    for (const key of keys) {
      const button = this.button(arrows[key] ?? key, () => this.panes.get(this.tabs.current)?.pane.key(key));
      button.disabled = !pane;
      if (key === 'ctrl' || key === 'alt') button.setAttribute('aria-pressed', Boolean(pane?.keys[key]));
      if (arrows[key]) button.setAttribute('aria-label', key);
      this.$('key-cells').append(button);
    }
    this.$('symbol-toggle').setAttribute('aria-pressed', this.symbols);
    this.$('symbol-toggle').setAttribute('aria-label', this.symbols ? 'Show terminal keys' : 'Show symbols');
  }
  resize() {
    const box = viewportBox(this.window.visualViewport, this.window.innerHeight);
    // Update the same-origin stylesheet, keeping style attributes out of the page.
    for (const sheet of this.document.styleSheets) {
      if (!sheet.href || new URL(sheet.href).origin !== this.window.location.origin || !sheet.href.endsWith('/app.css')) continue;
      const root = [...sheet.cssRules].find(rule => rule.selectorText === ':root');
      if (!root) continue;
      root.style.setProperty('--viewport-height', `${box.height}px`);
      root.style.setProperty('--viewport-top', `${box.top}px`);
      root.style.setProperty('--viewport-left', `${box.left}px`);
      root.style.setProperty('--viewport-width', box.width === null ? '100%' : `${box.width}px`);
    }
  }
}
