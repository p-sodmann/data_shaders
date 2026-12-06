// The page-4 analyser off the main thread: see signal-remote.js.
import { createSignalHost } from './signal-remote.js';

const handle = createSignalHost((msg) => self.postMessage(msg));
self.onmessage = (e) => handle(e.data);
