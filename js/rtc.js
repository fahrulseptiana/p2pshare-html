// WebRTC mesh: discovery bookkeeping, deterministic pairing and data channels.
//
// Deterministic roles: for any pair of devices, only the device with the
// smaller id creates the RTCPeerConnection and sends the offer. The larger
// id only ever answers. No coordinator, no offer glare, any device count.
//
// ICE candidates are gathered fully before sending the offer/answer, so one
// negotiation costs exactly two relay messages and the SDP stays small.

import { randomId } from './identity.js';

const ICE_SERVERS = []; // Same network only: host candidates, no STUN or TURN.
const NEGOTIATION_TIMEOUT = 9000;
const MANUAL_TIMEOUT = 10 * 60 * 1000; // hand-carried codes can take a while
const PING_INTERVAL = 3000;
const PONG_TIMEOUT = 12000;
const MAX_RECOVERY = 3;
const RECOVERY_WINDOW = 60000;

function waitForIce(pc, timeout = 1500) {
  if (pc.iceGatheringState === 'complete') return Promise.resolve();
  return new Promise((resolve) => {
    let done = false;
    const finish = () => {
      if (done) return;
      done = true;
      pc.removeEventListener('icegatheringstatechange', onChange);
      resolve();
    };
    const onChange = () => {
      if (pc.iceGatheringState === 'complete') finish();
    };
    pc.addEventListener('icegatheringstatechange', onChange);
    setTimeout(finish, timeout);
  });
}

function sendRaw(dc, obj) {
  try {
    if (dc && dc.readyState === 'open') {
      dc.send(JSON.stringify(obj));
      return true;
    }
  } catch (err) {
    console.warn('[mesh] channel send failed', err && err.message ? err.message : err);
  }
  return false;
}

export class Mesh {
  constructor({ self, send, onPeers, onChannelOpen, onChannelClose, onMessage }) {
    this.self = self;
    this.send = send;
    this.onPeers = onPeers || (() => {});
    this.onChannelOpen = onChannelOpen || (() => {});
    this.onChannelClose = onChannelClose || (() => {});
    this.onMessage = onMessage || (() => {});
    this.peers = new Map();
    this.recoveries = new Map();
    this.closed = false;
  }

  list() {
    return [...this.peers.values()]
      .filter((p) => !p.pending)
      .map((p) => ({
        id: p.id,
        name: p.meta.name,
        hue: p.meta.hue,
        state: p.state,
        latency: p.latency,
        initiator: p.initiator,
      }))
      .sort((a, b) => a.name.localeCompare(b.name));
  }

  _notify() {
    try {
      this.onPeers(this.list());
    } catch (err) {
      console.warn('[mesh] onPeers failed', err);
    }
  }

  _emit(env) {
    return Promise.resolve()
      .then(() => this.send(env))
      .catch((err) => console.warn('[mesh] signal send failed', err && err.message ? err.message : err));
  }

  considerPeer(meta) {
    if (this.closed || !meta || !meta.id || meta.id === this.self.id) return;
    const clean = {
      id: meta.id,
      name: meta.name || 'Device',
      hue: typeof meta.hue === 'number' ? meta.hue : 210,
    };
    const existing = this.peers.get(clean.id);
    if (existing) {
      if (!existing.pending) {
        existing.meta = clean;
        this._notify();
      }
      if (existing.state === 'failed') this._recoverNow(existing);
      return;
    }
    this._createPeer(clean, this.self.id < clean.id, { pending: false });
  }

  removePeer(id) {
    const peer = this.peers.get(id);
    if (!peer) return;
    this.recoveries.delete(id);
    this._destroyPeer(peer);
  }

  // Start a manual offer without knowing the other device's id yet.
  async offerManual() {
    if (this.closed) return;
    for (const p of [...this.peers.values()]) {
      if (p.pending) this._destroyPeer(p, { silent: true });
    }
    const peer = this._createPeer(
      { id: 'pending:' + randomId(), name: 'Paired device', hue: 210 },
      true,
      { pending: true },
    );
    await peer.negotiate;
  }

  async handleSignal(env) {
    if (this.closed || !env || !env.sender || env.sender === this.self.id) return;
    if (env.to && env.to !== this.self.id) return;
    const meta = {
      id: env.sender,
      name: env.name || 'Device',
      hue: typeof env.hue === 'number' ? env.hue : 210,
    };
    try {
      if (env.kind === 'offer') await this._onOffer(meta, env);
      else if (env.kind === 'answer') await this._onAnswer(meta, env);
      // 'ice' is unused: we exchange fully gathered SDP instead of trickling.
    } catch (err) {
      console.warn('[mesh] signal failed', env.kind, err && err.message ? err.message : err);
    }
  }

  _createPeer(meta, initiator, { pending = false, manual = false } = {}) {
    const pc = new RTCPeerConnection({ iceServers: ICE_SERVERS });
    const peer = {
      id: meta.id,
      meta,
      pc,
      dc: null,
      initiator,
      pending,
      manual: pending || manual,
      state: 'negotiating',
      latency: null,
      offerId: null,
      pingTimer: null,
      negTimer: null,
      recTimer: null,
      nonce: 0,
      sent: new Map(),
      lastPong: Date.now(),
      negotiate: null,
    };
    this.peers.set(peer.id, peer);

    pc.onconnectionstatechange = () => {
      if (this.peers.get(peer.id) !== peer) return;
      if (pc.connectionState === 'failed') this._fail(peer);
    };
    pc.ondatachannel = (ev) => {
      if (this.peers.get(peer.id) !== peer) {
        try {
          ev.channel.close();
        } catch {}
        return;
      }
      this._setupChannel(peer, ev.channel);
    };

    if (initiator) {
      const dc = pc.createDataChannel('text', { ordered: true });
      this._setupChannel(peer, dc);
    }

    peer.negTimer = setTimeout(() => {
      if (this.peers.get(peer.id) === peer && peer.state === 'negotiating') this._fail(peer);
    }, peer.manual ? MANUAL_TIMEOUT : NEGOTIATION_TIMEOUT);

    this._notify();

    if (initiator) {
      peer.negotiate = this._negotiate(peer).catch((err) => {
        console.warn('[mesh] offer failed', err && err.message ? err.message : err);
        this._fail(peer);
      });
    }
    return peer;
  }

  async _negotiate(peer) {
    const offerId = randomId();
    peer.offerId = offerId;
    const offer = await peer.pc.createOffer();
    await peer.pc.setLocalDescription(offer);
    await waitForIce(peer.pc);
    if (this.peers.get(peer.id) !== peer) return;
    await this._emit({
      kind: 'offer',
      to: peer.pending ? null : peer.id,
      oid: offerId,
      sdp: peer.pc.localDescription.sdp,
    });
  }

  async _onOffer(meta, env) {
    const existing = this.peers.get(meta.id);
    // If we are the designated offerer for this pair, ignore stray offers.
    if (existing && meta.id > this.self.id) return;
    if (existing) this._destroyPeer(existing, { silent: true });

    // Offers with no `to` come from a hand-carried invite code.
    const peer = this._createPeer(meta, false, { pending: false, manual: !env.to });
    await peer.pc.setRemoteDescription({ type: 'offer', sdp: env.sdp });
    const answer = await peer.pc.createAnswer();
    await peer.pc.setLocalDescription(answer);
    await waitForIce(peer.pc);
    if (this.peers.get(peer.id) !== peer) return;
    await this._emit({
      kind: 'answer',
      to: meta.id,
      re: env.oid || null,
      sdp: peer.pc.localDescription.sdp,
    });
  }

  async _onAnswer(meta, env) {
    let peer = null;
    if (env.re) {
      for (const p of this.peers.values()) {
        if (p.initiator && p.offerId === env.re) {
          peer = p;
          break;
        }
      }
    }
    if (!peer) {
      const candidate = this.peers.get(meta.id);
      if (candidate && candidate.initiator && !candidate.offerId) peer = candidate;
    }
    if (!peer || !peer.initiator) return;
    if (peer.pc.signalingState !== 'have-local-offer') return;

    if (peer.pending) {
      const clash = this.peers.get(meta.id);
      if (clash && clash !== peer) {
        // Already connected to this device through the relay.
        this._destroyPeer(peer);
        return;
      }
      this.peers.delete(peer.id);
      peer.pending = false;
      peer.id = meta.id;
      this.peers.set(peer.id, peer);
      this._notify();
    }
    peer.meta = {
      id: meta.id,
      name: meta.name || peer.meta.name,
      hue: typeof meta.hue === 'number' ? meta.hue : peer.meta.hue,
    };
    await peer.pc.setRemoteDescription({ type: 'answer', sdp: env.sdp });
    this._notify();
  }

  _setupChannel(peer, dc) {
    peer.dc = dc;
    dc.bufferedAmountLowThreshold = 128 * 1024;
    dc.onopen = () => {
      if (this.peers.get(peer.id) !== peer) {
        try {
          dc.close();
        } catch {}
        return;
      }
      this.recoveries.delete(peer.id);
      peer.state = 'connected';
      peer.lastPong = Date.now();
      this._startPing(peer);
      try {
        this.onChannelOpen(peer.id, dc, peer);
      } catch (err) {
        console.warn('[mesh] onChannelOpen failed', err);
      }
      this._notify();
    };
    dc.onmessage = (ev) => {
      let msg;
      try {
        msg = JSON.parse(ev.data);
      } catch {
        return;
      }
      if (!msg || typeof msg !== 'object') return;
      if (msg.type === 'ping') {
        sendRaw(dc, { type: 'pong', n: msg.n });
        return;
      }
      if (msg.type === 'pong') {
        const sentAt = peer.sent.get(msg.n);
        if (sentAt !== undefined) {
          peer.sent.delete(msg.n);
          peer.latency = Math.max(0, Math.round(performance.now() - sentAt));
          peer.lastPong = Date.now();
          this._notify();
        }
        return;
      }
      peer.lastPong = Date.now();
      try {
        this.onMessage(peer.id, msg);
      } catch (err) {
        console.warn('[mesh] onMessage failed', err);
      }
    };
    dc.onclose = () => {
      if (peer.dc !== dc) return;
      try {
        this.onChannelClose(peer.id);
      } catch {}
      if (this.peers.get(peer.id) === peer) this._fail(peer);
    };
    dc.onerror = () => {};
  }

  _startPing(peer) {
    this._stopPing(peer);
    const tick = () => {
      const dc = peer.dc;
      if (!dc || dc.readyState !== 'open') return;
      if (Date.now() - peer.lastPong > PONG_TIMEOUT) {
        this._fail(peer);
        return;
      }
      const n = ++peer.nonce;
      peer.sent.set(n, performance.now());
      if (peer.sent.size > 64) peer.sent.delete(peer.sent.keys().next().value);
      sendRaw(dc, { type: 'ping', n });
    };
    tick();
    peer.pingTimer = setInterval(tick, PING_INTERVAL);
  }

  _fail(peer) {
    if (this.closed || this.peers.get(peer.id) !== peer) return;
    if (peer.state === 'failed') return;
    this._stopPing(peer);
    peer.state = 'failed';
    this._notify();

    if (peer.pending) {
      this._destroyPeer(peer);
      return;
    }

    const now = Date.now();
    let rec = this.recoveries.get(peer.id);
    if (!rec || now - rec.firstAt > RECOVERY_WINDOW) rec = { n: 0, firstAt: now };
    rec.n += 1;
    this.recoveries.set(peer.id, rec);
    if (rec.n > MAX_RECOVERY) {
      this._destroyPeer(peer);
      return;
    }

    const delay = Math.min(700 * 2 ** (rec.n - 1), 4000);
    peer.recTimer = setTimeout(() => {
      if (this.closed || this.peers.get(peer.id) !== peer || peer.state !== 'failed') return;
      const meta = { ...peer.meta };
      this._destroyPeer(peer);
      if (this.self.id < meta.id) {
        this._createPeer(meta, true, { pending: false });
      } else {
        this._emit({ kind: 'here', to: meta.id, recover: true });
      }
    }, delay);
  }

  _recoverNow(peer) {
    const meta = { ...peer.meta };
    this._destroyPeer(peer);
    if (this.self.id < meta.id) this._createPeer(meta, true, { pending: false });
  }

  _stopPing(peer) {
    if (peer.pingTimer) clearInterval(peer.pingTimer);
    peer.pingTimer = null;
    if (peer.negTimer) clearTimeout(peer.negTimer);
    peer.negTimer = null;
    if (peer.recTimer) clearTimeout(peer.recTimer);
    peer.recTimer = null;
  }

  _destroyPeer(peer, { silent = false } = {}) {
    this._stopPing(peer);
    if (this.peers.get(peer.id) === peer) this.peers.delete(peer.id);
    const dc = peer.dc;
    peer.dc = null;
    if (dc) {
      dc.onopen = dc.onmessage = dc.onclose = dc.onerror = null;
      try {
        dc.close();
      } catch {}
    }
    const pc = peer.pc;
    try {
      pc.onconnectionstatechange = null;
      pc.ondatachannel = null;
      pc.close();
    } catch {}
    if (!silent) this._notify();
  }

  closeAll() {
    this.closed = true;
    for (const peer of [...this.peers.values()]) this._destroyPeer(peer, { silent: true });
    this.recoveries.clear();
    this._notify();
  }
}
