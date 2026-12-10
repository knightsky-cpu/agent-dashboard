import { validShellId } from './model.mjs';
// FT2b flow control: the hub keeps at most 256 KiB of output beyond the page's last ack.
// The page acks at once each time 64 KiB more has arrived, so the window never fills
// even when timers are held back (a background tab); a timer acks smaller output within 100 ms.
export const ACK_BYTES = 64 * 1024;
export const ACK_DELAY = 100;
// PBb F1: the WebSocket close code the hub uses, with reason owner_unverified, when an agent refuses.
export const CLOSE_OWNER_UNVERIFIED = 4403;
// A connection owns one attachment, never the tmux shell itself.
// later and cancel are called as this.later(...): the defaults wrap the browser's timers,
// which throw when called with any `this` but the window (FT2e: every output frame threw).
export class Connection {
  constructor({ api, shell, id, machine, host, Socket = globalThis.WebSocket,
    later = (fn, delay) => setTimeout(fn, delay), cancel = timer => clearTimeout(timer),
    onData = () => {}, onState = () => {}, onError = () => {} }) {
    Object.assign(this, { api, shell, id, machine, host, Socket, later, cancel, onData, onState, onError });
    this.stopped = false;
    this.attempt = 0;
    this.socket = null;
    this.timer = null;
    this.size = null;
    this.ackTimer = null;
  }
  async start() {
    if (this.stopped) return;
    this.onState('Connecting…');
    try {
      const reply = await this.api.ticket(this.shell, this.machine, this.id);
      if (this.stopped) return;
      // A ticket for another shell with this name, or one naming no shell, is never used:
      // this tab's shell has ended (FT2, audit terminal-web-5). A reply needs a valid id even
      // when this connection was built without one (review 198 F11).
      if (!validShellId(reply?.id) || reply.id !== this.id) { this.stop(); this.onError({ code: 'not_found' }); return; }
      const { ticket } = reply;
      const query = new URLSearchParams({ ticket, shell: this.shell, ...(this.machine ? { machine: this.machine } : {}) });
      const socket = this.socket = new this.Socket(`wss://${this.host}/ws?${query}`);
      socket.binaryType = 'arraybuffer';
      // Output bytes received on this socket, and the count last acked (FT2b item 1).
      let received = 0, acked = 0;
      const ack = () => {
        if (this.stopped || this.socket !== socket || socket.readyState !== 1 || received === acked) return;
        acked = received;
        // A control message, sent as resize is: a JSON text frame.
        socket.send(JSON.stringify({ type: 'ack', bytes: received }));
      };
      socket.onopen = () => {
        if (this.stopped || this.socket !== socket) return;
        this.attempt = 0;
        if (this.size) socket.send(JSON.stringify(this.size));
        this.onState('Connected');
      };
      socket.onmessage = event => {
        if (this.stopped || this.socket !== socket || !(event.data instanceof ArrayBuffer)) return;
        // Counted and acked before the pane sees it, so a pane error can never stall the window.
        received += event.data.byteLength;
        if (received - acked >= ACK_BYTES) { this.cancelAck(); ack(); }
        else if (this.ackTimer === null) this.ackTimer = this.later(() => { this.ackTimer = null; ack(); }, ACK_DELAY);
        this.onData(new Uint8Array(event.data));
      };
      socket.onclose = event => {
        if (this.socket !== socket) return;
        this.socket = null;
        this.cancelAck();
        // PBb F1: an agent that refuses this device's owner proof is reported by the hub as close
        // code 4403 after the upgrade (a browser cannot read an HTTP status on /ws). It would refuse
        // again on every retry, so stop and say so. Any other close retries.
        if (event?.code === CLOSE_OWNER_UNVERIFIED) { this.stop(); this.onError({ code: 'owner_unverified' }); return; }
        this.retry();
      };
      // Browsers follow an error with close. Keep details out of the page and logs.
      socket.onerror = () => {};
    } catch (error) {
      if (this.stopped) return;
      // PB: an agent refusing the owner proof, or a reset app key, would refuse again on every retry.
      if (['unauthorized', 'stepup_required', 'killed', 'forbidden', 'not_found', 'not_paired', 'owner_unverified', 'key_reset'].includes(error?.code)) {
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
  cancelAck() {
    if (this.ackTimer !== null) this.cancel(this.ackTimer);
    this.ackTimer = null;
  }
  stop() {
    this.stopped = true;
    if (this.timer !== null) this.cancel(this.timer);
    this.timer = null;
    this.cancelAck();
    const socket = this.socket;
    this.socket = null;
    socket?.close();
  }
}
