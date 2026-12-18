// Shared text document over the data channels.
//
// Last-write-wins: every edit bumps a logical revision `rev` and tags the
// device id as `sender`. A receiving device applies an incoming document only
// when (rev, sender) is strictly greater than its own. Large documents are
// split into chunks with backpressure so 1 MB pastes arrive intact.

import { randomId } from './identity.js?v=3';

const CHUNK_SIZE = 12000; // characters per chunk message
const MAX_CHUNKS = 4000; // sanity cap for incoming transfers
const MAX_TRANSFERS_PER_PEER = 3;
const HIGH_WATER = 256 * 1024; // pause chunk sends while the buffer is above this
const MAX_DONE_IDS = 200;
const DEBOUNCE_MS = 120;

export function compareVersion(a, b) {
  if (a.rev !== b.rev) return a.rev - b.rev;
  if (a.sender === b.sender) return 0;
  return a.sender > b.sender ? 1 : -1;
}

export class TextSync {
  constructor({ self, textarea, storageKey = 'p2p-textshare-doc-v1', onStats }) {
    this.self = self;
    this.textarea = textarea;
    this.storageKey = storageKey;
    this.onStats = onStats || (() => {});
    this.doc = { text: '', rev: 0, sender: '' };
    this.channels = new Map(); // peerId -> data channel
    this.queues = new Map(); // peerId -> send promise chain
    this.transfers = new Map(); // `${peerId}|${id}` -> in-flight incoming doc
    this.doneIds = new Set();
    this.debounce = null;
    this.applying = false;
    this.textarea.addEventListener('input', () => this._onLocalInput());
  }

  init() {
    try {
      const storage = this._storage();
      const raw = storage && storage.getItem(this.storageKey);
      if (raw) {
        const d = JSON.parse(raw);
        if (d && typeof d.text === 'string' && typeof d.rev === 'number' && Number.isFinite(d.rev)) {
          this.doc = {
            text: d.text,
            rev: d.rev,
            sender: typeof d.sender === 'string' ? d.sender : '',
          };
        }
      }
    } catch {}
    this.textarea.value = this.doc.text;
    this._stats();
  }

  _storage() {
    try {
      return typeof localStorage !== 'undefined' ? localStorage : null;
    } catch {
      return null;
    }
  }

  peerIds() {
    return [...this.channels.keys()];
  }

  attach(peerId, dc) {
    if (!dc || dc.readyState !== 'open') return;
    this.channels.set(peerId, dc);
    this._sendDocTo(peerId, dc);
  }

  detach(peerId) {
    this.channels.delete(peerId);
    this.queues.delete(peerId);
    for (const key of [...this.transfers.keys()]) {
      if (key.startsWith(peerId + '|')) this.transfers.delete(key);
    }
  }

  clear() {
    if (!this.textarea.value && !this.doc.text) return;
    this.textarea.value = '';
    this.doc = { text: '', rev: this.doc.rev + 1, sender: this.self.id };
    this._save();
    this._stats();
    if (this.debounce) {
      clearTimeout(this.debounce);
      this.debounce = null;
    }
    this.broadcast();
  }

  _onLocalInput() {
    if (this.applying) return;
    const text = this.textarea.value;
    if (text === this.doc.text) return;
    this.doc = { text, rev: this.doc.rev + 1, sender: this.self.id };
    this._save();
    this._stats();
    if (this.debounce) clearTimeout(this.debounce);
    this.debounce = setTimeout(() => {
      this.debounce = null;
      this.broadcast();
    }, DEBOUNCE_MS);
  }

  broadcast() {
    if (this.channels.size === 0) return;
    const payload = this._encode(this.doc);
    for (const [peerId, dc] of this.channels) {
      this._enqueue(peerId, () => this._sendPayload(dc, payload));
    }
  }

  _sendDocTo(peerId, dc) {
    const payload = this._encode(this.doc);
    this._enqueue(peerId, () => this._sendPayload(dc, payload));
  }

  _encode(doc) {
    const id = randomId();
    if (doc.text.length <= CHUNK_SIZE) {
      return {
        kind: 'single',
        msg: { type: 'doc', id, rev: doc.rev, sender: doc.sender, text: doc.text },
      };
    }
    const chunks = [];
    for (let i = 0; i < doc.text.length; i += CHUNK_SIZE) {
      chunks.push(doc.text.slice(i, i + CHUNK_SIZE));
    }
    return {
      kind: 'chunked',
      id,
      rev: doc.rev,
      sender: doc.sender,
      total: chunks.length,
      chunks,
    };
  }

  _enqueue(peerId, task) {
    const prev = this.queues.get(peerId) || Promise.resolve();
    const next = prev
      .then(task)
      .catch((err) => console.warn('[sync] send failed', err && err.message ? err.message : err));
    this.queues.set(peerId, next);
    return next;
  }

  async _sendPayload(dc, payload) {
    if (payload.kind === 'single') {
      await this._sendRaw(dc, payload.msg);
      return;
    }
    const started = await this._sendRaw(dc, {
      type: 'doc-start',
      id: payload.id,
      rev: payload.rev,
      sender: payload.sender,
      total: payload.total,
    });
    if (!started) return;
    for (let i = 0; i < payload.chunks.length; i++) {
      const ok = await this._sendRaw(dc, {
        type: 'chunk',
        id: payload.id,
        seq: i,
        data: payload.chunks[i],
      });
      if (!ok) return;
    }
  }

  async _sendRaw(dc, obj) {
    if (!dc || dc.readyState !== 'open') return false;
    await this._waitWritable(dc);
    if (!dc || dc.readyState !== 'open') return false;
    try {
      dc.send(JSON.stringify(obj));
      return true;
    } catch (err) {
      console.warn('[sync] channel send failed', err && err.message ? err.message : err);
      return false;
    }
  }

  _waitWritable(dc) {
    if (dc.bufferedAmount < HIGH_WATER) return Promise.resolve();
    return new Promise((resolve) => {
      let done = false;
      const finish = () => {
        if (done) return;
        done = true;
        dc.removeEventListener('bufferedamountlow', finish);
        clearTimeout(timer);
        resolve();
      };
      const timer = setTimeout(finish, 1500);
      dc.addEventListener('bufferedamountlow', finish);
    });
  }

  handleMessage(peerId, msg) {
    if (!msg || typeof msg !== 'object') return;
    if (!this.channels.has(peerId)) return;

    if (msg.type === 'doc') {
      if (
        typeof msg.text !== 'string' ||
        typeof msg.rev !== 'number' ||
        !Number.isFinite(msg.rev) ||
        typeof msg.sender !== 'string'
      ) {
        return;
      }
      this._apply({ text: msg.text, rev: msg.rev, sender: msg.sender });
      return;
    }

    if (msg.type === 'doc-start') {
      if (
        typeof msg.id !== 'string' ||
        typeof msg.rev !== 'number' ||
        !Number.isFinite(msg.rev) ||
        typeof msg.sender !== 'string'
      ) {
        return;
      }
      const total = msg.total;
      if (!Number.isInteger(total) || total < 1 || total > MAX_CHUNKS) return;
      if (this.doneIds.has(msg.id)) return;
      const key = peerId + '|' + msg.id;
      if (this.transfers.has(key)) return;

      let count = 0;
      for (const k of this.transfers.keys()) {
        if (k.startsWith(peerId + '|')) count += 1;
      }
      if (count >= MAX_TRANSFERS_PER_PEER) {
        for (const k of this.transfers.keys()) {
          if (k.startsWith(peerId + '|')) {
            this.transfers.delete(k);
            break;
          }
        }
      }
      this.transfers.set(key, {
        rev: msg.rev,
        sender: msg.sender,
        total,
        parts: new Array(total),
        got: 0,
      });
      return;
    }

    if (msg.type === 'chunk') {
      if (typeof msg.id !== 'string') return;
      const key = peerId + '|' + msg.id;
      const tr = this.transfers.get(key);
      if (!tr) return;
      if (!Number.isInteger(msg.seq) || msg.seq < 0 || msg.seq >= tr.total) return;
      if (typeof msg.data !== 'string') return;
      if (tr.parts[msg.seq] !== undefined) return;
      tr.parts[msg.seq] = msg.data;
      tr.got += 1;
      if (tr.got === tr.total) {
        this.transfers.delete(key);
        this._rememberDone(msg.id);
        this._apply({ text: tr.parts.join(''), rev: tr.rev, sender: tr.sender });
      }
    }
  }

  _rememberDone(id) {
    this.doneIds.add(id);
    if (this.doneIds.size > MAX_DONE_IDS) this.doneIds.delete(this.doneIds.values().next().value);
  }

  _apply(incoming) {
    if (compareVersion(incoming, this.doc) <= 0) return;
    this.doc = { text: incoming.text, rev: incoming.rev, sender: incoming.sender };
    if (this.debounce) {
      clearTimeout(this.debounce);
      this.debounce = null;
    }
    this._writeToTextarea(incoming.text);
    this._save();
    this._stats();
  }

  _writeToTextarea(text) {
    const ta = this.textarea;
    const isFocused = typeof document !== 'undefined' && document.activeElement === ta;
    const start = ta.selectionStart;
    const end = ta.selectionEnd;
    const scroll = ta.scrollTop;
    this.applying = true;
    ta.value = text;
    if (isFocused) {
      const len = text.length;
      const s = typeof start === 'number' ? Math.min(start, len) : len;
      const e = typeof end === 'number' ? Math.min(end, len) : len;
      try {
        ta.setSelectionRange(s, e);
      } catch {}
      ta.scrollTop = typeof scroll === 'number' ? scroll : 0;
    }
    this.applying = false;
  }

  _save() {
    try {
      const storage = this._storage();
      if (storage) storage.setItem(this.storageKey, JSON.stringify(this.doc));
    } catch {}
  }

  _stats() {
    const text = this.doc.text;
    const chars = text.length;
    const words = text.trim() ? text.trim().split(/\s+/).length : 0;
    try {
      this.onStats({ chars, words });
    } catch {}
  }
}
