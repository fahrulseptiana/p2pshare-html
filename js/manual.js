// Manual pairing panel: hand-carried offer and answer codes for when the
// signaling relay cannot be reached. Works best between two computers.

import { packText, unpackText } from './codec.js?v=5';
import { els, showToast, copyToClipboard } from './ui.js?v=5';

export class ManualPairing {
  constructor({ self, mesh }) {
    this.self = self;
    this.mesh = mesh;
    this.captureKind = null;
    this.captureHandler = null;
  }

  // Called for every outgoing envelope. When a code exchange is armed for
  // this kind, pack the envelope into a manual code instead of relaying it.
  async intercept(kind, full) {
    if (this.captureKind !== kind) return false;
    const handler = this.captureHandler;
    this._disarm();
    try {
      const code = await packText(JSON.stringify(full));
      if (handler) handler(code);
    } catch (err) {
      console.warn('[manual] code creation failed', err);
    }
    return true;
  }

  _arm(kind, handler) {
    this.captureKind = kind;
    this.captureHandler = handler;
  }

  _disarm() {
    this.captureKind = null;
    this.captureHandler = null;
  }

  _status(text) {
    els.manualStatus.textContent = text;
  }

  bind() {
    els.manualToggle.addEventListener('click', () => this._showPanel());
    els.manualInvite.addEventListener('click', () => this._onCreateInvite());
    els.manualCopyOut.addEventListener('click', () => this._onCopyOut());
    els.manualContinue.addEventListener('click', () => this._onContinue());
  }

  _showPanel() {
    els.manual.hidden = false;
    els.manual.open = true;
    if (typeof els.manual.scrollIntoView === 'function') {
      els.manual.scrollIntoView({ block: 'nearest' });
    }
  }

  async _onCreateInvite() {
    this._status('Creating invite code');
    els.manualOut.value = '';
    this._arm('offer', (code) => {
      els.manualOut.value = code;
      this._status('Send the code above to your other device. Then paste their reply code below and press Continue.');
    });
    await this.mesh.offerManual();
    if (this.captureKind) {
      this._disarm();
      this._status('Could not create an invite code. Try again.');
    }
  }

  async _onCopyOut() {
    const code = els.manualOut.value.trim();
    if (!code) {
      this._status('Create an invite code first.');
      return;
    }
    if (await copyToClipboard(code)) showToast('Code copied');
    else this._status('Could not copy. Select the code and copy it by hand.');
  }

  // Parses and validates a pasted code, unpacking its SDP when present.
  async _readCode(raw) {
    let env = null;
    try {
      env = JSON.parse(await unpackText(raw));
    } catch {
      env = null;
    }
    if (!env || env.v !== 1 || typeof env.kind !== 'string' || !env.sender) {
      return { error: 'That code does not look right. Check that you copied all of it.' };
    }
    if (env.sender === this.self.id) {
      return { error: 'That is your own code. Use the code from the other device.' };
    }
    if (env.kind === 'offer' || env.kind === 'answer') {
      if (typeof env.sdp !== 'string') return { error: 'That code is incomplete.' };
      try {
        env.sdp = await unpackText(env.sdp);
      } catch {
        return { error: 'That code is incomplete.' };
      }
    }
    return { env };
  }

  async _onContinue() {
    const raw = els.manualIn.value.trim();
    if (!raw) {
      this._status('Paste a code first.');
      return;
    }
    const { env, error } = await this._readCode(raw);
    if (error) {
      this._status(error);
      return;
    }

    if (env.kind === 'offer') {
      this._status('Reading invite code');
      els.manualOut.value = '';
      this._arm('answer', (code) => {
        els.manualOut.value = code;
        this._status('Send the code above back to the other device to finish pairing.');
      });
      await this.mesh.handleSignal(env);
      if (this.captureKind) {
        this._disarm();
        this._status('Could not create a reply code. Ask the other device for a fresh invite code.');
      }
      return;
    }

    if (env.kind === 'answer') {
      await this.mesh.handleSignal(env);
      this._status('Paired. Your text will sync in a moment.');
      return;
    }

    this._status('That code cannot be used here.');
  }
}
