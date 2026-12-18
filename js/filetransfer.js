// Peer to peer file sharing over the WebRTC data channels.
//
// Control messages are small JSON objects (offer, accept, end, complete,
// cancel). File bytes travel as binary frames: 1 marker byte, 1 length byte,
// the 10 character transfer id, then the payload. Frames are 16 KB, paced by
// the data channel buffer. One outgoing job runs at a time per peer, so the
// frames of different files never interleave.

import { randomId } from './identity.js?v=4';

const CHUNK_SIZE = 16 * 1024;
const MAX_FILE_SIZE = 512 * 1024 * 1024;
const OFFER_TIMEOUT_MS = 30000;
const FRAME_MARKER = 1;
const ID_LEN = 10; // length of randomId()

function frameFor(id, bytes) {
  const payload = bytes instanceof Uint8Array ? bytes : new Uint8Array(bytes);
  const out = new Uint8Array(2 + ID_LEN + payload.byteLength);
  out[0] = FRAME_MARKER;
  out[1] = ID_LEN;
  for (let i = 0; i < ID_LEN; i++) out[2 + i] = id.charCodeAt(i);
  out.set(payload, 2 + ID_LEN);
  return out.buffer;
}

function parseFrame(data) {
  let bytes;
  if (data instanceof ArrayBuffer) bytes = new Uint8Array(data);
  else if (ArrayBuffer.isView(data)) bytes = new Uint8Array(data.buffer, data.byteOffset, data.byteLength);
  else return null;
  if (bytes.byteLength < 2 + ID_LEN || bytes[0] !== FRAME_MARKER) return null;
  const idLen = bytes[1];
  if (idLen !== ID_LEN || bytes.byteLength < 2 + idLen) return null;
  let id = '';
  for (let i = 0; i < idLen; i++) id += String.fromCharCode(bytes[2 + i]);
  return { id, bytes: bytes.subarray(2 + idLen) };
}

export function formatBytes(n) {
  if (!Number.isFinite(n) || n < 0) return '';
  if (n < 1024) return `${Math.round(n)} B`;
  const units = ['KB', 'MB', 'GB'];
  let value = n;
  let unit = -1;
  do {
    value /= 1024;
    unit += 1;
  } while (value >= 1024 && unit < units.length - 1);
  return `${value >= 10 ? Math.round(value) : value.toFixed(1)} ${units[unit]}`;
}

function safeName(name) {
  const raw = typeof name === 'string' && name ? name : 'file';
  const parts = raw.split(/[\\/]/);
  const clean = parts[parts.length - 1].trim();
  return clean || 'file';
}

export class FileTransfer {
  constructor({ self, transport, onChange, onNotify }) {
    this.self = self;
    this.transport = transport;
    this.onChange = onChange || (() => {});
    this.onNotify = onNotify || (() => {});
    this.items = new Map();
    this.peerQueues = new Map();
    this.acceptWaiters = new Map();
    this.notifyTimer = null;
  }

  _peerName(peerId) {
    try {
      return this.transport.nameFor(peerId) || 'Device';
    } catch {
      return 'Device';
    }
  }

  _peerOpen(peerId) {
    return this.transport.openPeerIds().includes(peerId);
  }

  list() {
    return [...this.items.values()]
      .sort((a, b) => b.createdAt - a.createdAt)
      .map((t) => ({
        id: t.id,
        direction: t.direction,
        peerId: t.peerId,
        peerName: t.peerName,
        name: t.name,
        size: t.size,
        mime: t.mime,
        status: t.status,
        bytes: t.bytes,
        error: t.error,
        createdAt: t.createdAt,
      }));
  }

  get(id) {
    const t = this.items.get(id);
    if (!t) return null;
    return {
      id: t.id,
      direction: t.direction,
      name: t.name,
      mime: t.mime,
      blob: t.blob || null,
      url: t.url || null,
      status: t.status,
    };
  }

  _touch(immediate = false) {
    if (immediate) {
      if (this.notifyTimer) {
        clearTimeout(this.notifyTimer);
        this.notifyTimer = null;
      }
      try {
        this.onChange();
      } catch {}
      return;
    }
    if (this.notifyTimer) return;
    this.notifyTimer = setTimeout(() => {
      this.notifyTimer = null;
      try {
        this.onChange();
      } catch {}
    }, 90);
  }

  sendFiles(fileList) {
    const files = Array.from(fileList || []);
    if (!files.length) return;
    const peers = this.transport.openPeerIds();
    if (!peers.length) {
      this.onNotify('No connected devices yet');
      return;
    }
    let started = 0;
    for (const file of files) {
      if (file.size > MAX_FILE_SIZE) {
        this.onNotify(`${file.name || 'File'} is too large. Limit is ${formatBytes(MAX_FILE_SIZE)}.`);
        continue;
      }
      for (const peerId of peers) {
        this._queueOutgoing(file, peerId);
        started += 1;
      }
    }
    if (started) this._touch(true);
  }

  _queueOutgoing(file, peerId) {
    const id = randomId();
    const item = {
      id,
      direction: 'out',
      peerId,
      peerName: this._peerName(peerId),
      name: safeName(file.name),
      size: file.size,
      mime: file.type || 'application/octet-stream',
      status: 'queued',
      bytes: 0,
      error: '',
      createdAt: Date.now(),
      file,
      canceled: false,
    };
    this.items.set(id, item);
    const prev = this.peerQueues.get(peerId) || Promise.resolve();
    const next = prev
      .then(() => this._runOutgoing(item))
      .catch((err) => console.warn('[files] transfer failed', err && err.message ? err.message : err));
    this.peerQueues.set(peerId, next);
  }

  async _runOutgoing(item) {
    if (item.canceled) return;
    if (!this._peerOpen(item.peerId)) {
      this._failOutgoing(item, 'Device disconnected');
      return;
    }
    if (!this.transport.sendJson(item.peerId, {
      type: 'file-offer',
      id: item.id,
      name: item.name,
      size: item.size,
      mime: item.mime,
    })) {
      this._failOutgoing(item, 'Device disconnected');
      return;
    }
    item.status = 'offered';
    this._touch(true);

    const accepted = await this._waitForAccept(item);
    if (item.canceled) return;
    if (!accepted) {
      this._failOutgoing(item, item.error || 'No response from device');
      return;
    }

    item.status = 'sending';
    this._touch(true);

    let offset = 0;
    try {
      while (offset < item.size) {
        if (item.canceled) return;
        if (!this._peerOpen(item.peerId)) {
          this._failOutgoing(item, 'Device disconnected');
          return;
        }
        const end = Math.min(offset + CHUNK_SIZE, item.size);
        const buf = await item.file.slice(offset, end).arrayBuffer();
        const writable = await this.transport.waitWritable(item.peerId);
        if (!writable) {
          this._failOutgoing(item, 'Device disconnected');
          return;
        }
        if (item.canceled) return;
        if (!this.transport.sendBinary(item.peerId, frameFor(item.id, buf))) {
          this._failOutgoing(item, 'Device disconnected');
          return;
        }
        offset = end;
        item.bytes = offset;
        this._touch();
      }
      if (item.canceled) return;
      if (!this.transport.sendJson(item.peerId, { type: 'file-end', id: item.id, size: item.size })) {
        this._failOutgoing(item, 'Device disconnected');
        return;
      }
      item.status = 'sent';
      item.bytes = item.size;
      this._touch(true);
    } catch (err) {
      this._failOutgoing(item, 'Could not read file');
    }
  }

  _waitForAccept(item) {
    return new Promise((resolve) => {
      let settled = false;
      const finish = (ok) => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        this.acceptWaiters.delete(item.id);
        resolve(ok);
      };
      const timer = setTimeout(() => finish(false), OFFER_TIMEOUT_MS);
      this.acceptWaiters.set(item.id, {
        resolve: (ok, reason) => {
          if (!ok && reason && !item.canceled) item.error = reason;
          finish(ok);
        },
      });
    });
  }

  _failOutgoing(item, reason) {
    if (item.canceled || item.status === 'canceled' || item.status === 'failed') return;
    item.canceled = true;
    item.status = 'failed';
    item.error = reason;
    this._touch(true);
  }

  _failIncoming(item, reason) {
    if (item.status !== 'receiving') return;
    item.status = 'failed';
    item.error = reason;
    item.chunks = [];
    this._touch(true);
  }

  cancel(id) {
    const item = this.items.get(id);
    if (!item) return;
    const active =
      item.status === 'queued' ||
      item.status === 'offered' ||
      item.status === 'sending' ||
      item.status === 'receiving';
    if (!active) return;
    item.canceled = true;
    if (item.direction === 'out') {
      const wasQueued = item.status === 'queued';
      item.status = 'canceled';
      item.error = '';
      const waiter = this.acceptWaiters.get(id);
      if (waiter) waiter.resolve(false);
      if (!wasQueued) this.transport.sendJson(item.peerId, { type: 'file-cancel', id, reason: 'canceled' });
    } else {
      item.status = 'canceled';
      item.chunks = [];
      this.transport.sendJson(item.peerId, { type: 'file-cancel', id, reason: 'canceled' });
    }
    this._touch(true);
  }

  remove(id) {
    const item = this.items.get(id);
    if (!item) return;
    if (item.direction === 'in' && item.url) {
      try {
        URL.revokeObjectURL(item.url);
      } catch {}
    }
    item.chunks = [];
    this.items.delete(id);
    this._touch(true);
  }

  peerDisconnected(peerId) {
    let changed = false;
    for (const [id, waiter] of [...this.acceptWaiters]) {
      const item = this.items.get(id);
      if (item && item.peerId === peerId) waiter.resolve(false, 'Device disconnected');
    }
    for (const item of this.items.values()) {
      if (item.peerId !== peerId) continue;
      if (item.direction === 'out') {
        if (item.status === 'queued' || item.status === 'offered' || item.status === 'sending') {
          this._failOutgoing(item, 'Device disconnected');
          changed = true;
        }
      } else if (item.status === 'receiving') {
        this._failIncoming(item, 'Device disconnected');
        changed = true;
      }
    }
    this.peerQueues.delete(peerId);
    if (changed) this._touch(true);
  }

  handleMessage(peerId, msg) {
    if (!msg || typeof msg !== 'object') return;
    if (msg.type === 'file-offer') this._onOffer(peerId, msg);
    else if (msg.type === 'file-accept') this._onAccept(peerId, msg);
    else if (msg.type === 'file-end') this._onEnd(peerId, msg);
    else if (msg.type === 'file-cancel') this._onCancel(peerId, msg);
  }

  handleBinary(peerId, data) {
    const frame = parseFrame(data);
    if (!frame) return;
    const item = this.items.get(frame.id);
    if (!item || item.direction !== 'in' || item.peerId !== peerId) return;
    if (item.status !== 'receiving' || item.canceled) return;
    if (item.bytes + frame.bytes.byteLength > item.size) {
      this._failIncoming(item, 'Transfer too large');
      this.transport.sendJson(peerId, { type: 'file-cancel', id: item.id, reason: 'incomplete' });
      return;
    }
    item.chunks.push(frame.bytes);
    item.bytes += frame.bytes.byteLength;
    this._touch();
  }

  _onOffer(peerId, msg) {
    const id = typeof msg.id === 'string' ? msg.id : '';
    if (id.length !== ID_LEN || this.items.has(id)) return;
    const size = Number(msg.size);
    const name = safeName(msg.name);
    const mime = typeof msg.mime === 'string' && msg.mime ? msg.mime : 'application/octet-stream';
    if (!Number.isFinite(size) || size < 0) {
      this.transport.sendJson(peerId, { type: 'file-cancel', id, reason: 'invalid' });
      return;
    }
    if (size > MAX_FILE_SIZE) {
      this.transport.sendJson(peerId, { type: 'file-cancel', id, reason: 'too-large' });
      this.onNotify(`${name} is too large to receive. Limit is ${formatBytes(MAX_FILE_SIZE)}.`);
      return;
    }
    const item = {
      id,
      direction: 'in',
      peerId,
      peerName: this._peerName(peerId),
      name,
      size,
      mime,
      status: 'receiving',
      bytes: 0,
      error: '',
      createdAt: Date.now(),
      chunks: [],
      blob: null,
      url: null,
      canceled: false,
    };
    this.items.set(id, item);
    this.transport.sendJson(peerId, { type: 'file-accept', id });
    this._touch(true);
  }

  _onAccept(peerId, msg) {
    const item = this.items.get(msg.id);
    if (!item || item.direction !== 'out' || item.peerId !== peerId) return;
    const waiter = this.acceptWaiters.get(msg.id);
    if (waiter) waiter.resolve(true);
  }

  _onEnd(peerId, msg) {
    const item = this.items.get(msg.id);
    if (!item || item.direction !== 'in' || item.peerId !== peerId) return;
    if (item.status !== 'receiving') return;
    const expected = Number(msg.size);
    if ((Number.isFinite(expected) && expected !== item.size) || item.bytes !== item.size) {
      this._failIncoming(item, 'Transfer incomplete');
      this.transport.sendJson(peerId, { type: 'file-cancel', id: item.id, reason: 'incomplete' });
      return;
    }
    item.blob = new Blob(item.chunks, { type: item.mime });
    item.chunks = [];
    try {
      item.url = URL.createObjectURL(item.blob);
    } catch {}
    item.status = 'received';
    this.transport.sendJson(peerId, { type: 'file-complete', id: item.id, size: item.size });
    this._touch(true);
  }

  _onCancel(peerId, msg) {
    const item = this.items.get(msg.id);
    if (!item || item.peerId !== peerId) return;
    if (item.direction === 'out') {
      if (item.status === 'canceled' || item.status === 'failed' || item.status === 'sent') return;
      item.canceled = true;
      if (msg.reason === 'canceled') {
        item.status = 'canceled';
        item.error = '';
      } else if (msg.reason === 'too-large') {
        item.status = 'failed';
        item.error = 'Too large for the other device';
      } else {
        item.status = 'failed';
        item.error = 'Declined by the other device';
      }
      const waiter = this.acceptWaiters.get(item.id);
      if (waiter) waiter.resolve(false, item.error);
      this._touch(true);
    } else {
      if (item.status !== 'receiving') return;
      item.chunks = [];
      item.status = 'canceled';
      this._touch(true);
    }
  }
}
