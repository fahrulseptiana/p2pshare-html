// App entry point: wires identity, signaling, WebRTC mesh, text sync and UI.

import { resolveIdentity, deriveTopic, hueColor, randomId } from './identity.js?v=4';
import { Signaling, resolveBrokers } from './signaling.js?v=4';
import { packText, unpackText } from './codec.js?v=4';
import { Mesh } from './rtc.js?v=4';
import { TextSync } from './textsync.js?v=4';
import { FileTransfer, formatBytes } from './filetransfer.js?v=4';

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
  sendFile: $('send-file'),
  fileInput: $('file-input'),
  filesSection: $('files-section'),
  filesList: $('files-list'),
  dropOverlay: $('drop-overlay'),
  toast: $('toast'),
  room: $('room'),
  rtcHint: $('rtc-hint'),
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
let rtcHintTimer = null;
let filetransfer = null;
let prevConnected = new Set();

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
    } else if (env.kind === 'offer' || env.kind === 'answer' || env.kind === 'ice') {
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
  if (filetransfer) {
    for (const id of prevConnected) {
      if (!connected.has(id)) filetransfer.peerDisconnected(id);
    }
  }
  prevConnected = connected;
  renderPeers();
  renderPill();
}

function updateRtcHint(connected) {
  if (connected > 0 || peerList.length === 0) {
    if (rtcHintTimer) {
      clearTimeout(rtcHintTimer);
      rtcHintTimer = null;
    }
    els.rtcHint.hidden = true;
    return;
  }
  if (els.rtcHint.hidden && !rtcHintTimer) {
    rtcHintTimer = setTimeout(() => {
      rtcHintTimer = null;
      const stuck = peerList.length > 0 && peerList.every((p) => p.state !== 'connected');
      if (!stuck) return;
      els.rtcHint.textContent = 'Found the other device but no direct connection yet. Keep both devices on the same Wi-Fi, allow local network access if your browser asks, and avoid guest networks. Retrying automatically.';
      els.rtcHint.hidden = false;
    }, 6000);
  }
}

function renderPill() {
  const connected = peerList.filter((p) => p.state === 'connected').length;
  let text;
  let state;
  if (connected > 0) {
    text = connected === 1 ? 'Connected to 1 device' : `Connected to ${connected} devices`;
    state = 'ok';
  } else if (peerList.length > 0) {
    text = peerList.length === 1 ? `Connecting to ${peerList[0].name}` : `Connecting to ${peerList.length} devices`;
    state = 'wait';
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
  updateRtcHint(connected);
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

function fileStatusText(item) {
  const who = item.peerName || 'Device';
  const pct =
    item.size > 0
      ? Math.min(100, Math.round((item.bytes / item.size) * 100))
      : item.status === 'sent' || item.status === 'received'
        ? 100
        : 0;
  switch (item.status) {
    case 'queued':
      return item.direction === 'out' ? `Preparing for ${who}` : 'Preparing';
    case 'offered':
      return `Waiting for ${who}`;
    case 'sending':
      return `Sending to ${who}, ${pct}%`;
    case 'sent':
      return `Sent to ${who}`;
    case 'receiving':
      return `Receiving from ${who}, ${pct}%`;
    case 'received':
      return `Received from ${who}`;
    case 'canceled':
      return 'Canceled';
    case 'failed':
      return item.error ? `Failed: ${item.error}` : 'Failed';
    default:
      return item.status;
  }
}

function isActiveTransfer(item) {
  return (
    item.status === 'queued' ||
    item.status === 'offered' ||
    item.status === 'sending' ||
    item.status === 'receiving'
  );
}

function fileActionButton(label, action, id, className) {
  const btn = document.createElement('button');
  btn.type = 'button';
  btn.className = className;
  btn.textContent = label;
  btn.dataset.fileAction = action;
  btn.dataset.id = id;
  return btn;
}

function renderFiles() {
  if (!filetransfer) return;
  const items = filetransfer.list();
  els.filesSection.hidden = items.length === 0;
  els.filesList.textContent = '';
  for (const item of items) {
    const li = document.createElement('li');
    li.className = 'file-card';
    li.dataset.id = item.id;

    const icon = document.createElementNS('http://www.w3.org/2000/svg', 'svg');
    icon.setAttribute('class', 'icon file-icon');
    icon.setAttribute('aria-hidden', 'true');
    const use = document.createElementNS('http://www.w3.org/2000/svg', 'use');
    use.setAttribute('href', '#i-file');
    icon.append(use);

    const info = document.createElement('div');
    info.className = 'file-info';

    const name = document.createElement('div');
    name.className = 'file-name';
    name.textContent = item.name;
    name.title = item.name;

    const meta = document.createElement('div');
    meta.className = 'file-meta';
    meta.textContent = `${formatBytes(item.size)}, ${fileStatusText(item)}`;

    info.append(name, meta);

    if (isActiveTransfer(item)) {
      const pct = item.size > 0 ? Math.min(100, Math.round((item.bytes / item.size) * 100)) : 0;
      const bar = document.createElement('div');
      bar.className = 'file-progress';
      bar.setAttribute('role', 'progressbar');
      bar.setAttribute('aria-valuemin', '0');
      bar.setAttribute('aria-valuemax', '100');
      bar.setAttribute('aria-valuenow', String(pct));
      const fill = document.createElement('div');
      fill.className = 'file-progress-fill';
      fill.style.width = pct + '%';
      bar.append(fill);
      info.append(bar);
    }

    const actions = document.createElement('div');
    actions.className = 'file-actions';

    if (item.direction === 'in' && item.status === 'received') {
      actions.append(fileActionButton('Save', 'save', item.id, 'btn small primary'));
      if (typeof navigator.share === 'function' && typeof navigator.canShare === 'function') {
        actions.append(fileActionButton('Share', 'share', item.id, 'btn small'));
      }
    }
    if (isActiveTransfer(item)) {
      actions.append(fileActionButton('Cancel', 'cancel', item.id, 'btn small'));
    } else {
      actions.append(fileActionButton('Remove', 'remove', item.id, 'btn small'));
    }

    li.append(icon, info, actions);
    els.filesList.append(li);
  }
}

async function handleFileAction(action, id) {
  if (!filetransfer) return;
  if (action === 'cancel') {
    filetransfer.cancel(id);
    return;
  }
  if (action === 'remove') {
    filetransfer.remove(id);
    return;
  }
  const item = filetransfer.get(id);
  if (!item) return;
  if (action === 'save') {
    if (!item.url) {
      showToast('File is not ready yet');
      return;
    }
    const a = document.createElement('a');
    a.href = item.url;
    a.download = item.name;
    document.body.append(a);
    a.click();
    a.remove();
    showToast('Saved');
    return;
  }
  if (action === 'share') {
    try {
      if (!item.blob) return;
      const file = new File([item.blob], item.name, { type: item.mime || 'application/octet-stream' });
      if (typeof navigator.canShare === 'function' && !navigator.canShare({ files: [file] })) {
        showToast('Sharing files is not supported here');
        return;
      }
      await navigator.share({ files: [file], title: item.name });
    } catch (err) {
      if (err && err.name !== 'AbortError') showToast('Could not share file');
    }
  }
}

function wireFiles() {
  els.sendFile.addEventListener('click', () => els.fileInput.click());
  els.fileInput.addEventListener('change', () => {
    const files = Array.from(els.fileInput.files || []);
    els.fileInput.value = '';
    if (files.length) filetransfer.sendFiles(files);
  });
  els.filesList.addEventListener('click', (ev) => {
    const target = ev.target;
    const btn = target && typeof target.closest === 'function' ? target.closest('button[data-file-action]') : null;
    if (!btn) return;
    handleFileAction(btn.dataset.fileAction, btn.dataset.id);
  });
}

function wireDropZone() {
  let depth = 0;
  const hasFiles = (ev) => {
    const dt = ev.dataTransfer;
    if (!dt || !dt.types) return false;
    for (const t of dt.types) {
      if (t === 'Files') return true;
    }
    return false;
  };
  window.addEventListener('dragenter', (ev) => {
    if (!hasFiles(ev)) return;
    ev.preventDefault();
    depth += 1;
    els.dropOverlay.hidden = false;
  });
  window.addEventListener('dragover', (ev) => {
    if (!hasFiles(ev)) return;
    ev.preventDefault();
    if (ev.dataTransfer) ev.dataTransfer.dropEffect = 'copy';
  });
  window.addEventListener('dragleave', () => {
    if (els.dropOverlay.hidden) return;
    depth = Math.max(0, depth - 1);
    if (depth === 0) els.dropOverlay.hidden = true;
  });
  window.addEventListener('drop', (ev) => {
    if (!hasFiles(ev)) return;
    ev.preventDefault();
    depth = 0;
    els.dropOverlay.hidden = true;
    const files = ev.dataTransfer ? Array.from(ev.dataTransfer.files || []) : [];
    if (files.length) filetransfer.sendFiles(files);
  });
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

  wireFiles();
  wireDropZone();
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

  filetransfer = new FileTransfer({
    self,
    transport: {
      openPeerIds: () => mesh.connectedPeerIds(),
      nameFor: (peerId) => {
        const found = peerList.find((p) => p.id === peerId);
        return found ? found.name : 'Device';
      },
      sendJson: (peerId, msg) => mesh.sendJson(peerId, msg),
      sendBinary: (peerId, buf) => mesh.sendBinary(peerId, buf),
      waitWritable: (peerId) => mesh.waitWritable(peerId),
    },
    onChange: renderFiles,
    onNotify: showToast,
  });

  mesh = new Mesh({
    self,
    send: signalSend,
    onPeers,
    onChannelOpen: (peerId, dc) => textsync.attach(peerId, dc),
    onChannelClose: (peerId) => textsync.detach(peerId),
    onMessage: (peerId, msg) => {
      textsync.handleMessage(peerId, msg);
      filetransfer.handleMessage(peerId, msg);
    },
    onBinaryMessage: (peerId, data) => filetransfer.handleBinary(peerId, data),
  });

  const topic = deriveTopic(location.origin + location.pathname);
  els.room.textContent = 'Room ' + topic;

  signaling = new Signaling({
    brokers: resolveBrokers(),
    topic,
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
