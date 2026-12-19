// Shared DOM helpers and page chrome rendering: status pill, peer chips,
// toast, clipboard and download actions.

import { hueColor } from './identity.js?v=5';

export const els = {
  meDot: document.getElementById('me-dot'),
  meName: document.getElementById('me-name'),
  pill: document.getElementById('status-pill'),
  pillText: document.getElementById('status-text'),
  peers: document.getElementById('peers'),
  editor: document.getElementById('editor'),
  count: document.getElementById('count'),
  copy: document.getElementById('copy'),
  share: document.getElementById('share'),
  clear: document.getElementById('clear'),
  download: document.getElementById('download'),
  sendFile: document.getElementById('send-file'),
  fileInput: document.getElementById('file-input'),
  filesSection: document.getElementById('files-section'),
  filesList: document.getElementById('files-list'),
  dropOverlay: document.getElementById('drop-overlay'),
  toast: document.getElementById('toast'),
  room: document.getElementById('room'),
  rtcHint: document.getElementById('rtc-hint'),
  banner: document.getElementById('relay-banner'),
  manualToggle: document.getElementById('manual-toggle'),
  manual: document.getElementById('manual'),
  manualInvite: document.getElementById('manual-invite'),
  manualOut: document.getElementById('manual-out'),
  manualCopyOut: document.getElementById('manual-copy-out'),
  manualIn: document.getElementById('manual-in'),
  manualContinue: document.getElementById('manual-continue'),
  manualStatus: document.getElementById('manual-status'),
};

export function h(tag, className, text) {
  const node = document.createElement(tag);
  if (className) node.className = className;
  if (text !== undefined) node.textContent = text;
  return node;
}

const SVG_NS = 'http://www.w3.org/2000/svg';

export function icon(symbolId, className = 'icon') {
  const svg = document.createElementNS(SVG_NS, 'svg');
  svg.setAttribute('class', className);
  svg.setAttribute('aria-hidden', 'true');
  const use = document.createElementNS(SVG_NS, 'use');
  use.setAttribute('href', '#' + symbolId);
  svg.append(use);
  return svg;
}

export function setRoom(topic) {
  els.room.textContent = 'Room ' + topic;
}

let toastTimer = null;

export function showToast(message) {
  els.toast.textContent = message;
  els.toast.hidden = false;
  if (toastTimer) clearTimeout(toastTimer);
  toastTimer = setTimeout(() => {
    els.toast.hidden = true;
    toastTimer = null;
  }, 1800);
}

export async function copyToClipboard(text) {
  try {
    if (navigator.clipboard && navigator.clipboard.writeText) {
      await navigator.clipboard.writeText(text);
      return true;
    }
  } catch {}
  try {
    const area = document.createElement('textarea');
    area.value = text;
    area.setAttribute('readonly', '');
    area.style.position = 'fixed';
    area.style.opacity = '0';
    document.body.append(area);
    area.focus();
    area.select();
    area.setSelectionRange(0, text.length);
    const ok = document.execCommand('copy');
    area.remove();
    return ok;
  } catch {
    return false;
  }
}

export function clickDownload(url, filename) {
  const a = document.createElement('a');
  a.href = url;
  a.download = filename;
  document.body.append(a);
  a.click();
  a.remove();
}

let rtcHintTimer = null;

function updateRtcHint(peers, connected) {
  if (connected > 0 || peers.length === 0) {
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
      const stuck = peers.length > 0 && peers.every((p) => p.state !== 'connected');
      if (!stuck) return;
      els.rtcHint.textContent = 'Found the other device but no direct connection yet. Keep both devices on the same Wi-Fi, allow local network access if your browser asks, and avoid guest networks. Retrying automatically.';
      els.rtcHint.hidden = false;
    }, 6000);
  }
}

export function renderStatus(peers, relayStatus) {
  const connected = peers.filter((p) => p.state === 'connected').length;
  let text;
  let state;
  if (connected > 0) {
    text = connected === 1 ? 'Connected to 1 device' : `Connected to ${connected} devices`;
    state = 'ok';
  } else if (peers.length > 0) {
    text = peers.length === 1 ? `Connecting to ${peers[0].name}` : `Connecting to ${peers.length} devices`;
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
  updateRtcHint(peers, connected);
}

export function renderPeers(peers) {
  els.peers.textContent = '';
  for (const peer of peers) {
    const chip = h('li', 'chip');
    chip.dataset.state = peer.state;

    const dot = h('span', 'dot');
    dot.style.background = hueColor(peer.hue);
    dot.setAttribute('aria-hidden', 'true');

    const name = h('span', '', peer.name);

    let latencyText = 'connecting';
    if (peer.state === 'connected') {
      latencyText = peer.latency === null ? 'connected' : `${peer.latency} ms`;
    } else if (peer.state === 'failed') {
      latencyText = 'retrying';
    }
    const latency = h('span', 'latency', latencyText);

    chip.append(dot, name, latency);
    els.peers.append(chip);
  }
}
