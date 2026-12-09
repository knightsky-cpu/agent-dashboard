// A connection owns one attachment, never the tmux shell itself.
export class Connection {
  constructor({ api, shell, id, machine, host, Socket = globalThis.WebSocket, later = setTimeout, cancel = clearTimeout,
    onData = () => {}, onState = () => {}, onError = () => {} }) {
    Object.assign(this, { api, shell, id, machine, host, Socket, later, cancel, onData, onState, onError });
    this.stopped = false;
    this.attempt = 0;
    this.socket = null;
    this.timer = null;
    this.size = null;
  }
  async start() {
    if (this.stopped) return;
    this.onState('Connecting…');
    try {
      const reply = await this.api.ticket(this.shell, this.machine, this.id);
      if (this.stopped) return;
      // A ticket for another shell with this name, or one naming no shell, is never used:
      // this tab's shell has ended (FT2, audit terminal-web-5).
      if (reply?.id !== this.id) { this.stop(); this.onError({ code: 'not_found' }); return; }
      const { ticket } = reply;
      const query = new URLSearchParams({ ticket, shell: this.shell, ...(this.machine ? { machine: this.machine } : {}) });
      const socket = this.socket = new this.Socket(`wss://${this.host}/ws?${query}`);
      socket.binaryType = 'arraybuffer';
      socket.onopen = () => {
        if (this.stopped || this.socket !== socket) return;
        this.attempt = 0;
        if (this.size) socket.send(JSON.stringify(this.size));
        this.onState('Connected');
      };
      socket.onmessage = event => {
        if (!this.stopped && this.socket === socket && event.data instanceof ArrayBuffer)
          this.onData(new Uint8Array(event.data));
      };
      socket.onclose = () => {
        if (this.socket !== socket) return;
        this.socket = null;
        this.retry();
      };
      // Browsers follow an error with close. Keep details out of the page and logs.
      socket.onerror = () => {};
    } catch (error) {
      if (this.stopped) return;
      if (['unauthorized', 'stepup_required', 'killed', 'forbidden', 'not_found', 'not_paired'].includes(error?.code)) {
        this.stop();
        this.onError(error);
      } else this.retry();
    }
  }
  retry() {
    if (this.stopped || this.timer !== null) return;
    this.onState('Reconnecting…');
    const delay = Math.min(500 * 2 ** Math.min(this.attempt++, 5), 10000);
    this.timer = this.later(() => {
      this.timer = null;
      return this.start();
    }, delay);
  }
  resize(rows, cols) {
    this.size = { type: 'resize', rows, cols };
    if (this.socket?.readyState === 1) this.socket.send(JSON.stringify(this.size));
  }
  send(data) {
    if (this.stopped || this.socket?.readyState !== 1) return false;
    this.socket.send(typeof data === 'string' ? new TextEncoder().encode(data) : data);
    return true;
  }
  stop() {
    this.stopped = true;
    if (this.timer !== null) this.cancel(this.timer);
    this.timer = null;
    const socket = this.socket;
    this.socket = null;
    socket?.close();
  }
}
