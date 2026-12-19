// File transfer cards, file picker and drag and drop UI.

import { els, h, icon, showToast, clickDownload } from './ui.js?v=5';
import { formatBytes, isTransferActive, transferPercent } from './filetransfer.js?v=5';

function statusText(item) {
  const who = item.peerName || 'Device';
  const pct = transferPercent(item);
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

function actionButton(label, action, id, className) {
  const btn = h('button', className, label);
  btn.type = 'button';
  btn.dataset.fileAction = action;
  btn.dataset.id = id;
  return btn;
}

function buildCard(item) {
  const card = h('li', 'file-card');
  card.dataset.id = item.id;

  const info = h('div', 'file-info');
  const name = h('div', 'file-name', item.name);
  name.title = item.name;
  const meta = h('div', 'file-meta', `${formatBytes(item.size)}, ${statusText(item)}`);
  info.append(name, meta);

  if (isTransferActive(item)) {
    const pct = transferPercent(item);
    const bar = h('div', 'file-progress');
    bar.setAttribute('role', 'progressbar');
    bar.setAttribute('aria-valuemin', '0');
    bar.setAttribute('aria-valuemax', '100');
    bar.setAttribute('aria-valuenow', String(pct));
    const fill = h('div', 'file-progress-fill');
    fill.style.width = pct + '%';
    bar.append(fill);
    info.append(bar);
  }

  const actions = h('div', 'file-actions');
  if (item.direction === 'in' && item.status === 'received') {
    actions.append(actionButton('Save', 'save', item.id, 'btn small primary'));
    if (typeof navigator.share === 'function' && typeof navigator.canShare === 'function') {
      actions.append(actionButton('Share', 'share', item.id, 'btn small'));
    }
  }
  if (isTransferActive(item)) {
    actions.append(actionButton('Cancel', 'cancel', item.id, 'btn small'));
  } else {
    actions.append(actionButton('Remove', 'remove', item.id, 'btn small'));
  }

  card.append(icon('i-file', 'icon file-icon'), info, actions);
  return card;
}

export function createFileUi(filetransfer) {
  function render() {
    const items = filetransfer.list();
    els.filesSection.hidden = items.length === 0;
    els.filesList.textContent = '';
    for (const item of items) els.filesList.append(buildCard(item));
  }

  async function handleAction(action, id) {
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
      clickDownload(item.url, item.name);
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

  function bindEvents() {
    els.sendFile.addEventListener('click', () => els.fileInput.click());
    els.fileInput.addEventListener('change', () => {
      const files = Array.from(els.fileInput.files || []);
      els.fileInput.value = '';
      if (files.length) filetransfer.sendFiles(files);
    });
    els.filesList.addEventListener('click', (ev) => {
      const btn = ev.target && typeof ev.target.closest === 'function'
        ? ev.target.closest('button[data-file-action]')
        : null;
      if (!btn) return;
      handleAction(btn.dataset.fileAction, btn.dataset.id);
    });
    wireDropZone();
  }

  bindEvents();
  return { render };
}
