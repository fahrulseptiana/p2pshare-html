// Signaling relay client over MQTT 3.1.1 (WebSocket transport), no libraries.
//
// Two public MQTT-over-WebSocket brokers are used in parallel so the handshake
// still gets through if one is down. The relay only carries small handshake
// messages (hello/here/offer/answer/ice/bye). Text and files never go through.

import {
  encodeConnect,
  encodeSubscribe,
  encodePublish,
  encodePing,
  encodeDisconnect,
  readPacket,
  decodeConnack,
  decodePublish,
} from './mqtt.js?v=5';

const DEFAULT_BROKERS = [
  'wss://broker.emqx.io:8084/mqtt',
  'wss://broker.hivemq.com:8884/mqtt',
];
const CONNECT_TIMEOUT_MS = 8000;
const KEEPALIVE_SEC = 60;
const PING_INTERVAL_MS = 30000;

// ?relay= or #relay= overrides the brokers (comma separated). Browsers only
// allow ws/wss; http/https values are converted. A self-hosted broker is a one
// line swap, for example ?relay=wss://your.broker:8084/mqtt
export function resolveBrokers(search, hash) {
  if (search === undefined) search = typeof location !== 'undefined' ? location.search : '';
  if (hash === undefined) hash = typeof location !== 'undefined' ? location.hash : '';
  const out = [];
  try {
    const q = new URLSearchParams(search || '');
    const h = new URLSearchParams(String(hash || '').replace(/^#/, ''));
    const raw = q.get('relay') || h.get('relay');
    if (raw) {
      for (const part of String(raw).split(',')) {
        try {
          const u = new URL(part.trim());
          if (u.protocol === 'ws:' || u.protocol === 'wss:') {
            out.push(u.toString());
          } else if (u.protocol === 'http:' || u.protocol === 'https:') {
            const path = u.pathname && u.pathname !== '/' ? u.pathname : '/mqtt';
            out.push((u.protocol === 'https:' ? 'wss://' : 'ws://') + u.host + path);
          }
        } catch {}
      }
    }
  } catch {}
  return out.length ? out : DEFAULT_BROKERS.slice();
}

function randSuffix() {
  try {
    const a = new Uint8Array(3);
    crypto.getRandomValues(a);
    return Array.from(a, (b) => (b % 36).toString(36)).join('');
  } catch {
    return Math.random().toString(36).slice(2, 5);
  }
}

function closeQuietly(ws) {
  try {
    ws.close();
  } catch {}
}

export class Signaling {
  constructor({ brokers, topic, senderId, onEnvelope, onStatus, timeoutMs = CONNECT_TIMEOUT_MS }) {
    const list = Array.isArray(brokers) && brokers.length ? brokers : DEFAULT_BROKERS;
    this.brokers = list.slice();
    this.topic = topic;
    this.senderId = senderId;
    this.onEnvelope = onEnvelope || (() => {});
    this.onStatus = onStatus || (() => {});
    this.timeoutMs = timeoutMs;
    this.conns = this.brokers.map((url) => ({
      url,
      ws: null,
      open: false,
      attempt: 0,
      retryTimer: null,
      pingTimer: null,
      lastPong: 0,
      buf: new Uint8Array(0),
      clientId: 'ps' + String(senderId).slice(0, 10) + randSuffix(),
    }));
    this.status = 'idle';
    this.closedByUser = false;
    this.seen = new Set();
    this.connectPromise = null;
    this._connectFinish = null;
  }

  _setStatus(status) {
    if (this.status === status) return;
    this.status = status;
    try {
      this.onStatus(status);
    } catch {}
  }

  _openCount() {
    return this.conns.filter((conn) => conn.open).length;
  }

  connect() {
    if (this.connectPromise) return this.connectPromise;
    this.closedByUser = false;
    this._setStatus('connecting');
    for (const conn of this.conns) this._open(conn);
    this.connectPromise = new Promise((resolve, reject) => {
      let settled = false;
      const finish = (ok) => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        this._connectFinish = null;
        if (ok) {
          resolve();
          return;
        }
        if (!this.closedByUser) this._setStatus('closed');
        this.connectPromise = null;
        reject(new Error('relay unavailable'));
      };
      const timer = setTimeout(() => finish(false), this.timeoutMs);
      this._connectFinish = finish;
    });
    return this.connectPromise;
  }

  _maybeFailConnect() {
    if (!this._connectFinish || this._openCount() > 0) return;
    for (const conn of this.conns) if (conn.ws) return;
    this._connectFinish(false);
  }

  _open(conn) {
    if (this.closedByUser) return;
    if (conn.ws && (conn.ws.readyState === WebSocket.CONNECTING || conn.ws.readyState === WebSocket.OPEN)) return;
    if (conn.retryTimer) {
      clearTimeout(conn.retryTimer);
      conn.retryTimer = null;
    }
    let ws;
    try {
      ws = new WebSocket(conn.url, 'mqtt');
    } catch {
      this._scheduleRetry(conn);
      return;
    }
    conn.ws = ws;
    conn.open = false;
    conn.buf = new Uint8Array(0);
    ws.binaryType = 'arraybuffer';

    ws.onopen = () => {
      if (conn.ws !== ws) return;
      try {
        ws.send(encodeConnect(conn.clientId + (conn.attempt ? 'r' + conn.attempt : ''), KEEPALIVE_SEC));
      } catch {}
    };

    ws.onmessage = (ev) => {
      if (conn.ws !== ws || !(ev.data instanceof ArrayBuffer)) return;
      const chunk = new Uint8Array(ev.data);
      const merged = new Uint8Array(conn.buf.length + chunk.length);
      merged.set(conn.buf, 0);
      merged.set(chunk, conn.buf.length);
      conn.buf = merged;
      let offset = 0;
      while (offset < conn.buf.length) {
        const pkt = readPacket(conn.buf.subarray(offset));
        if (!pkt) break;
        offset += pkt.size;
        this._handlePacket(conn, ws, pkt);
      }
      conn.buf = offset >= conn.buf.length ? new Uint8Array(0) : conn.buf.slice(offset);
    };

    ws.onerror = () => {};

    ws.onclose = () => {
      if (conn.ws !== ws) return;
      conn.ws = null;
      conn.open = false;
      if (conn.pingTimer) {
        clearInterval(conn.pingTimer);
        conn.pingTimer = null;
      }
      if (this.closedByUser) return;
      if (this._openCount() === 0 && this.status === 'open') this._setStatus('reconnecting');
      this._scheduleRetry(conn);
      this._maybeFailConnect();
    };
  }

  _handlePacket(conn, ws, pkt) {
    if (pkt.type === 2) {
      if (decodeConnack(pkt.body) !== 0) {
        closeQuietly(ws);
        return;
      }
      if (conn.open) return;
      conn.open = true;
      conn.attempt = 0;
      // Subscribe before telling the app, so any immediate publish is queued
      // after the SUBSCRIBE on the same socket.
      try {
        ws.send(encodeSubscribe(this.topic, 1));
      } catch {}
      this._startPing(conn);
      this.status = 'open';
      if (this._connectFinish) this._connectFinish(true);
      try {
        this.onStatus('open');
      } catch {}
      return;
    }

    if (pkt.type === 3) {
      const msg = decodePublish(pkt.flags, pkt.body);
      if (msg && msg.topic === this.topic) this._onPayload(msg.payload);
      return;
    }

    if (pkt.type === 13) conn.lastPong = Date.now();
  }

  _onPayload(payload) {
    let env;
    try {
      env = JSON.parse(payload);
    } catch {
      return;
    }
    if (!env || env.v !== 1 || !env.id || env.sender === this.senderId) return;
    if (this.seen.has(env.id)) return;
    this.seen.add(env.id);
    if (this.seen.size > 500) this.seen.delete(this.seen.values().next().value);
    try {
      this.onEnvelope(env);
    } catch (err) {
      console.warn('[signal] envelope handler failed', err);
    }
  }

  _startPing(conn) {
    if (conn.pingTimer) clearInterval(conn.pingTimer);
    conn.lastPong = Date.now();
    conn.pingTimer = setInterval(() => {
      const ws = conn.ws;
      if (!ws || ws.readyState !== WebSocket.OPEN || !conn.open) return;
      if (Date.now() - conn.lastPong > PING_INTERVAL_MS * 2.5) {
        closeQuietly(ws);
        return;
      }
      try {
        ws.send(encodePing());
      } catch {}
    }, PING_INTERVAL_MS);
  }

  _scheduleRetry(conn) {
    if (this.closedByUser || conn.retryTimer) return;
    const delay = Math.min(800 * 2 ** Math.min(conn.attempt, 4), 15000) + Math.floor(Math.random() * 400);
    conn.attempt += 1;
    conn.retryTimer = setTimeout(() => {
      conn.retryTimer = null;
      if (this.closedByUser) return;
      if (this._openCount() === 0) this._setStatus('reconnecting');
      this._open(conn);
    }, delay);
  }

  _broadcast(env) {
    const payload = JSON.stringify(env);
    let sent = 0;
    for (const conn of this.conns) {
      if (!conn.open || !conn.ws || conn.ws.readyState !== WebSocket.OPEN) continue;
      try {
        conn.ws.send(encodePublish(this.topic, payload));
        sent += 1;
      } catch {}
    }
    return sent;
  }

  send(env) {
    if (this._broadcast(env) > 0) return Promise.resolve();
    return Promise.reject(new Error('relay unavailable'));
  }

  // Best effort goodbye on page unload.
  sendBeacon(env) {
    return this._broadcast(env) > 0;
  }

  close() {
    this.closedByUser = true;
    this._connectFinish = null;
    for (const conn of this.conns) {
      if (conn.retryTimer) {
        clearTimeout(conn.retryTimer);
        conn.retryTimer = null;
      }
      if (conn.pingTimer) {
        clearInterval(conn.pingTimer);
        conn.pingTimer = null;
      }
      const ws = conn.ws;
      conn.ws = null;
      conn.open = false;
      if (!ws) continue;
      ws.onopen = ws.onmessage = ws.onerror = ws.onclose = null;
      try {
        ws.send(encodeDisconnect());
      } catch {}
      closeQuietly(ws);
    }
    this.connectPromise = null;
    this._setStatus('idle');
  }
}
