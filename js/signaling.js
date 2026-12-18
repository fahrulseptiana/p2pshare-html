// Tiny signaling client for a ntfy.sh compatible relay.
// The relay only carries small handshake messages (SDP + hello/here).
// Text never goes through it: it flows over the WebRTC data channel.

const DEFAULT_BASE = 'https://ntfy.sh';

// Relay can be overridden with ?relay= or #relay=https://your.ntfy.host
// so a self-hosted instance is a one line swap.
export function resolveRelayBase(search, hash) {
  if (search === undefined) search = typeof location !== 'undefined' ? location.search : '';
  if (hash === undefined) hash = typeof location !== 'undefined' ? location.hash : '';
  try {
    const q = new URLSearchParams(search || '');
    const h = new URLSearchParams(String(hash || '').replace(/^#/, ''));
    const raw = q.get('relay') || h.get('relay');
    if (raw) {
      const u = new URL(raw);
      if (u.protocol === 'https:' || u.protocol === 'http:') return u.origin;
    }
  } catch {}
  return DEFAULT_BASE;
}

function wsUrlFor(base, topic) {
  return base.replace(/^http/i, 'ws') + '/' + encodeURIComponent(topic) + '/ws?since=none';
}

export class Signaling {
  constructor({ base, topic, senderId, onEnvelope, onStatus, timeoutMs = 8000 }) {
    this.base = String(base || DEFAULT_BASE).replace(/\/+$/, '');
    this.topic = topic;
    this.senderId = senderId;
    this.onEnvelope = onEnvelope || (() => {});
    this.onStatus = onStatus || (() => {});
    this.timeoutMs = timeoutMs;
    this.ws = null;
    this.status = 'idle';
    this.attempt = 0;
    this.closedByUser = false;
    this.seen = new Set();
    this.retryTimer = null;
    this.connectPromise = null;
  }

  _topicUrl() {
    return this.base + '/' + encodeURIComponent(this.topic);
  }

  _setStatus(status) {
    this.status = status;
    try {
      this.onStatus(status);
    } catch {}
  }

  connect() {
    if (this.connectPromise) return this.connectPromise;
    this.closedByUser = false;
    this.connectPromise = this._openAttempt(true).catch((err) => {
      this.connectPromise = null;
      this._scheduleRetry();
      throw err;
    });
    return this.connectPromise;
  }

  _openAttempt(first) {
    return new Promise((resolve, reject) => {
      if (this.closedByUser) {
        reject(new Error('closed'));
        return;
      }
      this._setStatus(first ? 'connecting' : 'reconnecting');
      let settled = false;
      let ws;
      try {
        ws = new WebSocket(wsUrlFor(this.base, this.topic));
      } catch (err) {
        reject(err);
        return;
      }
      this.ws = ws;

      const timer = setTimeout(() => {
        if (settled) return;
        settled = true;
        try {
          ws.close();
        } catch {}
        reject(new Error('timeout'));
      }, this.timeoutMs);

      ws.onopen = () => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        this.attempt = 0;
        this._setStatus('open');
        resolve();
      };
      ws.onmessage = (ev) => this._onFrame(ev.data);
      ws.onerror = () => {};
      ws.onclose = () => {
        clearTimeout(timer);
        if (this.ws === ws) this.ws = null;
        if (!settled) {
          settled = true;
          this._setStatus('closed');
          reject(new Error('connection closed'));
          return;
        }
        this._setStatus('reconnecting');
        this.connectPromise = null;
        this._scheduleRetry();
      };
    });
  }

  _scheduleRetry() {
    if (this.closedByUser || this.retryTimer) return;
    const delay = Math.min(1000 * 2 ** Math.min(this.attempt, 4), 15000) + Math.floor(Math.random() * 400);
    this.attempt += 1;
    this.retryTimer = setTimeout(() => {
      this.retryTimer = null;
      if (this.closedByUser) return;
      this.connectPromise = this._openAttempt(false).catch(() => {
        this.connectPromise = null;
        this._scheduleRetry();
      });
    }, delay);
  }

  _onFrame(data) {
    let frame;
    try {
      frame = JSON.parse(data);
    } catch {
      return;
    }
    if (!frame || frame.event !== 'message') return;
    let env;
    try {
      env = JSON.parse(frame.message);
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

  async send(env) {
    const res = await fetch(this._topicUrl(), {
      method: 'POST',
      body: JSON.stringify(env),
      cache: 'no-store',
    });
    if (!res.ok) throw new Error('relay responded ' + res.status);
  }

  // Best effort goodbye on page unload.
  sendBeacon(env) {
    try {
      if (typeof navigator !== 'undefined' && typeof navigator.sendBeacon === 'function') {
        const blob = new Blob([JSON.stringify(env)], { type: 'text/plain' });
        if (navigator.sendBeacon(this._topicUrl(), blob)) return true;
      }
    } catch {}
    return false;
  }

  close() {
    this.closedByUser = true;
    if (this.retryTimer) {
      clearTimeout(this.retryTimer);
      this.retryTimer = null;
    }
    const ws = this.ws;
    this.ws = null;
    if (ws) {
      ws.onopen = ws.onmessage = ws.onerror = ws.onclose = null;
      try {
        ws.close();
      } catch {}
    }
    this.connectPromise = null;
    this._setStatus('idle');
  }
}
