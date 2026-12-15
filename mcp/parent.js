// Requests from the MCP child to Qalatra Server over the IPC channel it was spawned with
// (server/index.js startMcpServer). Some work after a DB write belongs to the server, not this
// process: typing an answer into a live chat, waking an agent job. Standalone (no parent), or when
// the server does not answer in time, callers get null and say so instead of failing.

import { randomUUID } from 'crypto';

const pending = new Map();
let listening = false;

function listen() {
  if (listening) return;
  listening = true;
  process.on('message', message => {
    if (!message || typeof message !== 'object' || typeof message.reqId !== 'string') return;
    const waiter = pending.get(message.reqId);
    if (!waiter) return;
    pending.delete(message.reqId);
    clearTimeout(waiter.timer);
    waiter.resolve(message);
  });
}

export function askParent(message, { timeoutMs = 10_000 } = {}) {
  if (typeof process.send !== 'function' || !process.connected) return Promise.resolve(null);
  listen();
  const reqId = randomUUID();
  return new Promise(resolve => {
    const timer = setTimeout(() => { pending.delete(reqId); resolve(null); }, timeoutMs);
    timer.unref?.();
    pending.set(reqId, { resolve, timer });
    try { process.send({ ...message, reqId }); } catch { pending.delete(reqId); clearTimeout(timer); resolve(null); }
  });
}
