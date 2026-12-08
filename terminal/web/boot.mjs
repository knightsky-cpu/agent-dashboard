import { Terminal } from './vendor/xterm/xterm.mjs';
import { FitAddon } from './vendor/xterm/addon-fit.mjs';
import { WebglAddon } from './vendor/xterm/addon-webgl.mjs';
import { TerminalPane } from './terminal.mjs';
import { TerminalApp } from './app.mjs';

let storage;
try { storage = window.localStorage; } catch { /* Tabs also work without storage. */ }
const app = new TerminalApp({ document, window, storage,
  createPane: options => new TerminalPane({ ...options, Terminal, FitAddon, WebglAddon }),
});
void app.start();
