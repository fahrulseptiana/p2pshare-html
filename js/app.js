// App entry point: wires identity, signaling, WebRTC mesh, text sync and UI.

import { resolveIdentity, deriveTopic, hueColor, randomId } from './identity.js';
import { Signaling, resolveRelayBase } from './signaling.js';
import { packText, unpackText } from './codec.js';
import { Mesh } from './rtc.js';
import { TextSync } from './textsync.js';

const $ = (id) => document.getElementById(id);

const els = {
  meDot: $('me-dot'),
  meName: $('me-name'),
  pill: $('status-pill'),
  pillText: $('status-text'),
  peers: $('peers'),
  editor: $('editor'),
  count: $('count'),
  copy: $('copy'),
  share: $('share'),
  clear: $('clear'),
  download: $('download'),
  toast: $('toast'),
  banner: $('relay-banner'),
  manualToggle: $('manual-toggle'),
  manual: $('manual'),
  manualInvite: $('manual-invite'),
  manualOut: $('manual-out'),
  manualCopyOut: $('manual-copy-out'),
  manualIn: $('manual-in'),
  manualContinue: $('manual-continue'),
  manualStatus: $('manual-status'),
};

let self = null;
let mesh = null;
let textsync = null;
let signaling = null;
let relayStatus = 'connecting';
let peerList = [];
let toastTimer = null;
let captureKind = null; // 'offer' | 'answer' while a manual code is being made
let captureHandler = null;

function envelope(extra) {
  return {
    v: 1,
    id: randomId(),
    sender: self.id,
    name: self.name,
    hue: self.hue,
    ...extra,
  };
}

async function signalSend(env) {
  const full = envelope(env);
  if (typeof full.sdp === 'string') full.sdp = await packText(full.sdp);
  if (captureKind && env.kind === captureKind) {
    const kind = captureKind;
    captureKind = null;
    const handler = captureHandler;
    captureHandler = null;
    try {
      const code = await packText(JSON.stringify(full));
      if (handler) handler(code, kind, full);
    } catch (err) {
      console.warn('[app] manual code failed', err);
    }
    return;
  }
  try {
    await signaling.send(full);
  } catch (err) {
    // Relay unreachable; manual pairing remains available.
  }
}

async function onEnvelope(env) {
  if (!env || env.v !== 1 || !env.sender || env.sender === self.id) return;
  if (env.to && env.to !== self.id) return;
  try {
    if (env.kind === 'offer' || env.kind === 'answer') {
      if (typeof env.sdp !== 'string') return;
      env.sdp = await unpackText(env.sdp);
    }
    if (env.kind === 'hello') {
      signaling.send(envelope({ kind: 'here', to: env.sender })).catch(() => {});
      mesh.considerPeer({ id: env.sender, name: env.name, hue: env.hue });
    } else if (env.kind === 'here') {
      mesh.considerPeer({ id: env.sender, name: env.name, hue: env.hue });
    } else if (env.kind === 'offer' || env.kind === 'answer') {
      await mesh.handleSignal(env);
    } else if (env.kind === 'bye') {
      mesh.removePeer(env.sender);
    }
  } catch (err) {
    console.warn('[app] envelope failed', err && err.message ? err.message : err);
  }
}

function onRelayStatus(status) {
  relayStatus = status;
  if (status === 'open') {
    els.banner.hidden = true;
    signaling.send(envelope({ kind: 'hello', to: null })).catch(() => {});
  }
  renderPill();
}

function onPeers(list) {
  peerList = list;
  const connected = new Set(list.filter((p) => p.state === 'connected').map((p) => p.id));
  for (const id of textsync.peerIds()) {
    if (!connected.has(id)) textsync.detach(id);
  }
  renderPeers();
  renderPill();
}

function renderPill() {
  const connected = peerList.filter((p) => p.state === 'connected').length;
  let text;
  let state;
  if (connected > 0) {
    text = connected === 1 ? 'Connected to 1 device' : `Connected to ${connected} devices`;
    state = 'ok';
  } else if (relayStatus === 'open') {
    text = 'Waiting for your other device';
    state = 'wait';
  } else if (relayStatus === 'connecting') {
    text = 'Connecting';
    state = 'wait';
  } else {
    text = 'Reconnecting';
    state = 'warn';
  }
  els.pill.dataset.state = state;
  els.pillText.textContent = text;
}

function renderPeers() {
  els.peers.textContent = '';
  for (const peer of peerList) {
    const li = document.createElement('li');
    li.className = 'chip';
    li.dataset.state = peer.state;

    const dot = document.createElement('span');
    dot.className = 'dot';
    dot.style.background = hueColor(peer.hue);
    dot.setAttribute('aria-hidden', 'true');

    const name = document.createElement('span');
    name.textContent = peer.name;

    const latency = document.createElement('span');
    latency.className = 'latency';
    if (peer.state === 'connected') {
      latency.textContent = peer.latency === null ? 'connected' : `${peer.latency} ms`;
    } else if (peer.state === 'failed') {
      latency.textContent = 'retrying';
    } else {
      latency.textContent = 'connecting';
    }

    li.append(dot, name, latency);
    els.peers.append(li);
  }
}

function showToast(message) {
  els.toast.textContent = message;
  els.toast.hidden = false;
  if (toastTimer) clearTimeout(toastTimer);
  toastTimer = setTimeout(() => {
    els.toast.hidden = true;
    toastTimer = null;
  }, 1800);
}

async function copyText() {
  const text = textsync.doc.text;
  if (!text) {
    showToast('Nothing to copy yet');
    return;
  }
  try {
    if (navigator.clipboard && navigator.clipboard.writeText) {
      await navigator.clipboard.writeText(text);
      showToast('Copied');
      return;
    }
  } catch {}
  try {
    const ta = els.editor;
    const start = ta.selectionStart;
    const end = ta.selectionEnd;
    ta.focus();
    ta.select();
    const ok = document.execCommand('copy');
    ta.setSelectionRange(start, end);
    showToast(ok ? 'Copied' : 'Could not copy');
  } catch {
    showToast('Could not copy');
  }
}

function downloadText() {
  try {
    const blob = new Blob([textsync.doc.text], { type: 'text/plain;charset=utf-8' });
    const url = URL.createObjectURL(blob);
    const a = document.createElement('a');
    a.href = url;
    a.download = 'shared-text.txt';
    document.body.append(a);
    a.click();
    a.remove();
    setTimeout(() => URL.revokeObjectURL(url), 1000);
    showToast('Downloaded');
  } catch {
    showToast('Could not download');
  }
}

function wireUi() {
  els.copy.addEventListener('click', copyText);

  els.share.addEventListener('click', () => {
    if (typeof navigator.share !== 'function') return;
    navigator.share({ title: 'Shared text', text: textsync.doc.text }).catch(() => {});
  });

  els.clear.addEventListener('click', () => {
    if (!textsync.doc.text) return;
    if (window.confirm('Clear the text on every connected device?')) {
      textsync.clear();
      showToast('Cleared');
    }
  });

  els.download.addEventListener('click', downloadText);

  wireManual();
}

function setManualStatus(text) {
  els.manualStatus.textContent = text;
}

function showManualPanel() {
  els.manual.hidden = false;
  els.manual.open = true;
  if (typeof els.manual.scrollIntoView === 'function') {
    els.manual.scrollIntoView({ block: 'nearest' });
  }
}

function wireManual() {
  els.manualToggle.addEventListener('click', showManualPanel);

  els.manualInvite.addEventListener('click', async () => {
    setManualStatus('Creating invite code');
    els.manualOut.value = '';
    captureKind = 'offer';
    captureHandler = (code) => {
      els.manualOut.value = code;
      setManualStatus('Send the code above to your other device. Then paste their reply code below and press Continue.');
    };
    await mesh.offerManual();
    if (captureKind) {
      captureKind = null;
      captureHandler = null;
      setManualStatus('Could not create an invite code. Try again.');
    }
  });

  els.manualCopyOut.addEventListener('click', async () => {
    const code = els.manualOut.value.trim();
    if (!code) {
      setManualStatus('Create an invite code first.');
      return;
    }
    try {
      if (navigator.clipboard && navigator.clipboard.writeText) {
        await navigator.clipboard.writeText(code);
      } else {
        els.manualOut.focus();
        els.manualOut.select();
        document.execCommand('copy');
      }
      showToast('Code copied');
    } catch {
      setManualStatus('Could not copy. Select the code and copy it by hand.');
    }
  });

  els.manualContinue.addEventListener('click', async () => {
    const raw = els.manualIn.value.trim();
    if (!raw) {
      setManualStatus('Paste a code first.');
      return;
    }
    let env = null;
    try {
      env = JSON.parse(await unpackText(raw));
    } catch {
      env = null;
    }
    if (!env || env.v !== 1 || typeof env.kind !== 'string' || !env.sender) {
      setManualStatus('That code does not look right. Check that you copied all of it.');
      return;
    }
    if (env.sender === self.id) {
      setManualStatus('That is your own code. Use the code from the other device.');
      return;
    }

    if (env.kind === 'offer') {
      if (typeof env.sdp !== 'string') {
        setManualStatus('That code is incomplete.');
        return;
      }
      setManualStatus('Reading invite code');
      try {
        env.sdp = await unpackText(env.sdp);
      } catch {
        setManualStatus('That code is incomplete.');
        return;
      }
      els.manualOut.value = '';
      captureKind = 'answer';
      captureHandler = (code) => {
        els.manualOut.value = code;
        setManualStatus('Send the code above back to the other device to finish pairing.');
      };
      await mesh.handleSignal(env);
      if (captureKind) {
        captureKind = null;
        captureHandler = null;
        setManualStatus('Could not create a reply code. Ask the other device for a fresh invite code.');
      }
      return;
    }

    if (env.kind === 'answer') {
      if (typeof env.sdp !== 'string') {
        setManualStatus('That code is incomplete.');
        return;
      }
      try {
        env.sdp = await unpackText(env.sdp);
      } catch {
        setManualStatus('That code is incomplete.');
        return;
      }
      await mesh.handleSignal(env);
      setManualStatus('Paired. Your text will sync in a moment.');
      return;
    }

    setManualStatus('That code cannot be used here.');
  });
}

async function main() {
  self = await resolveIdentity();
  els.meDot.style.background = hueColor(self.hue);
  els.meName.textContent = self.name;
  if (typeof navigator.share === 'function') els.share.hidden = false;

  textsync = new TextSync({
    self,
    textarea: els.editor,
    onStats: ({ chars, words }) => {
      const c = chars === 1 ? '1 character' : `${chars.toLocaleString()} characters`;
      const w = words === 1 ? '1 word' : `${words.toLocaleString()} words`;
      els.count.textContent = `${c}, ${w}`;
    },
  });
  textsync.init();

  mesh = new Mesh({
    self,
    send: signalSend,
    onPeers,
    onChannelOpen: (peerId, dc) => textsync.attach(peerId, dc),
    onChannelClose: (peerId) => textsync.detach(peerId),
    onMessage: (peerId, msg) => textsync.handleMessage(peerId, msg),
  });

  signaling = new Signaling({
    base: resolveRelayBase(),
    topic: deriveTopic(location.origin + location.pathname),
    senderId: self.id,
    onEnvelope,
    onStatus: onRelayStatus,
  });

  wireUi();
  renderPill();

  signaling.connect().catch(() => {
    if (relayStatus !== 'open') els.banner.hidden = false;
  });

  window.addEventListener('pagehide', () => {
    try {
      signaling.sendBeacon(envelope({ kind: 'bye', to: null }));
    } catch {}
    try {
      mesh.closeAll();
    } catch {}
    try {
      signaling.close();
    } catch {}
  });
}

main().catch((err) => {
  console.error('[app] failed to start', err);
  els.pill.dataset.state = 'warn';
  els.pillText.textContent = 'Could not start';
});
