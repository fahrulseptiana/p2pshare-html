// App entry point: bootstraps identity, signaling, mesh, text sync, file
// transfer and UI modules.

import { resolveIdentity, deriveTopic, hueColor, randomId } from './identity.js?v=5';
import { Signaling, resolveBrokers } from './signaling.js?v=5';
import { packText, unpackText } from './codec.js?v=5';
import { Mesh } from './rtc.js?v=5';
import { TextSync } from './textsync.js?v=5';
import { FileTransfer } from './filetransfer.js?v=5';
import {
  els,
  showToast,
  setRoom,
  renderStatus,
  renderPeers,
  copyToClipboard,
  clickDownload,
} from './ui.js?v=5';
import { createFileUi } from './fileui.js?v=5';
import { ManualPairing } from './manual.js?v=5';

async function main() {
  const self = await resolveIdentity();
  els.meDot.style.background = hueColor(self.hue);
  els.meName.textContent = self.name;
  if (typeof navigator.share === 'function') els.share.hidden = false;

  let mesh = null;
  let signaling = null;
  let manual = null;
  let relayStatus = 'connecting';
  let peerList = [];
  let prevConnected = new Set();

  const textsync = new TextSync({
    self,
    textarea: els.editor,
    onStats: ({ chars, words }) => {
      const c = chars === 1 ? '1 character' : `${chars.toLocaleString()} characters`;
      const w = words === 1 ? '1 word' : `${words.toLocaleString()} words`;
      els.count.textContent = `${c}, ${w}`;
    },
  });
  textsync.init();

  const filetransfer = new FileTransfer({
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
    onNotify: showToast,
    onChange: () => fileUi.render(),
  });
  const fileUi = createFileUi(filetransfer);

  const topic = deriveTopic(location.origin + location.pathname);
  setRoom(topic);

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
    if (manual && (await manual.intercept(env.kind, full))) return;
    try {
      await signaling.send(full);
    } catch {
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
    renderStatus(peerList, relayStatus);
  }

  function onPeers(list) {
    peerList = list;
    const connected = new Set(list.filter((p) => p.state === 'connected').map((p) => p.id));
    for (const id of textsync.peerIds()) {
      if (!connected.has(id)) textsync.detach(id);
    }
    for (const id of prevConnected) {
      if (!connected.has(id)) filetransfer.peerDisconnected(id);
    }
    prevConnected = connected;
    renderPeers(list);
    renderStatus(peerList, relayStatus);
  }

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

  signaling = new Signaling({
    brokers: resolveBrokers(),
    topic,
    senderId: self.id,
    onEnvelope,
    onStatus: onRelayStatus,
  });

  manual = new ManualPairing({ self, mesh });
  manual.bind();

  wireTextActions(textsync);
  renderStatus(peerList, relayStatus);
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

function wireTextActions(textsync) {
  els.copy.addEventListener('click', async () => {
    if (!textsync.doc.text) {
      showToast('Nothing to copy yet');
      return;
    }
    showToast((await copyToClipboard(textsync.doc.text)) ? 'Copied' : 'Could not copy');
  });

  els.share.addEventListener('click', () => {
    if (typeof navigator.share !== 'function') return;
    navigator.share({ title: 'Shared text', text: textsync.doc.text }).catch(() => {});
  });

  els.clear.addEventListener('click', () => {
    if (!textsync.doc.text) return;
    if (!window.confirm('Clear the text on every connected device?')) return;
    textsync.clear();
    showToast('Cleared');
  });

  els.download.addEventListener('click', () => {
    try {
      const blob = new Blob([textsync.doc.text], { type: 'text/plain;charset=utf-8' });
      const url = URL.createObjectURL(blob);
      clickDownload(url, 'shared-text.txt');
      setTimeout(() => URL.revokeObjectURL(url), 1000);
      showToast('Downloaded');
    } catch {
      showToast('Could not download');
    }
  });
}

main().catch((err) => {
  console.error('[app] failed to start', err);
  els.pill.dataset.state = 'warn';
  els.pillText.textContent = 'Could not start';
});
