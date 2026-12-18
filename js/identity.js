// Device identity + room topic derivation. No network, no dependencies.

const B32 = '0123456789abcdefghjkmnpqrstvwxyz';

export function toBase32(bytes) {
  let bits = 0;
  let value = 0;
  let out = '';
  for (let i = 0; i < bytes.length; i++) {
    value = (value << 8) | bytes[i];
    bits += 8;
    while (bits >= 5) {
      out += B32[(value >>> (bits - 5)) & 31];
      bits -= 5;
    }
    value &= (1 << bits) - 1;
  }
  if (bits > 0) out += B32[(value << (5 - bits)) & 31];
  return out;
}

export function randomBytes(n) {
  const a = new Uint8Array(n);
  crypto.getRandomValues(a);
  return a;
}

export function randomBase32(byteLen = 8) {
  return toBase32(randomBytes(byteLen));
}

// Short random id used for message ids, offer ids and transfer ids.
export function randomId() {
  return randomBase32(6);
}

// Pure-JS deterministic hash so topic derivation is identical on http:// LAN
// addresses (where crypto.subtle is unavailable) and on https.
function mix(str, seed) {
  let h = (0x811c9dc5 ^ seed) >>> 0;
  for (let i = 0; i < str.length; i++) {
    h ^= str.charCodeAt(i);
    h = Math.imul(h, 0x01000193);
  }
  h ^= h >>> 16;
  h = Math.imul(h, 0x85ebca6b);
  h ^= h >>> 13;
  h = Math.imul(h, 0xc2b2ae35);
  h ^= h >>> 16;
  return h >>> 0;
}

export function hashBytes(str, len = 8) {
  const out = new Uint8Array(len);
  for (let i = 0; i < len; i += 4) {
    const h = mix(str + '|' + i, Math.imul(i + 1, 0x9e3779b1));
    out[i] = h & 0xff;
    if (i + 1 < len) out[i + 1] = (h >>> 8) & 0xff;
    if (i + 2 < len) out[i + 2] = (h >>> 16) & 0xff;
    if (i + 3 < len) out[i + 3] = (h >>> 24) & 0xff;
  }
  return out;
}

const ADJECTIVES = [
  'Amber', 'Blue', 'Coral', 'Dusty', 'Emerald', 'Fuzzy', 'Golden', 'Happy',
  'Indigo', 'Jolly', 'Kind', 'Lucky', 'Mellow', 'Nimble', 'Olive', 'Peach',
  'Quiet', 'Ruby', 'Silver', 'Teal', 'Umber', 'Violet', 'Warm', 'Wild',
  'Young', 'Zesty', 'Brave', 'Calm', 'Clever', 'Sunny',
];

const ANIMALS = [
  'Otter', 'Fox', 'Panda', 'Koala', 'Heron', 'Lynx', 'Moth', 'Newt',
  'Owl', 'Puffin', 'Quail', 'Robin', 'Seal', 'Tiger', 'Urchin', 'Viper',
  'Whale', 'Yak', 'Zebra', 'Badger', 'Crane', 'Dolphin', 'Eagle', 'Falcon',
  'Gecko', 'Hedgehog', 'Ibis', 'Jaguar', 'Kiwi', 'Lemur',
];

export function nameFor(id) {
  const h = hashBytes(String(id), 8);
  const adj = ADJECTIVES[h[0] % ADJECTIVES.length];
  const animal = ANIMALS[h[1] % ANIMALS.length];
  const hue = Math.round((h[2] / 255) * 360);
  return { name: `${adj} ${animal}`, hue };
}

export function hueColor(hue) {
  return `hsl(${Number(hue) || 210} 70% 58%)`;
}

// Topic shared by every device that opens the same deployed page.
// Same origin + path means same topic. No server config, no PIN.
export function deriveTopic(scope) {
  return 'p2ps-' + toBase32(hashBytes('topic|' + String(scope), 8));
}

export function makeIdentity() {
  const id = randomBase32(10);
  const { name, hue } = nameFor(id);
  return { id, name, hue };
}

const ID_KEY = 'p2p-textshare-identity-v1';
let presenceChannel = null;
let ownNonce = '';
let currentId = '';

function readStored(store) {
  if (!store) return null;
  try {
    const raw = store.getItem(ID_KEY);
    if (!raw) return null;
    const d = JSON.parse(raw);
    if (d && typeof d.id === 'string' && d.id.length >= 8) {
      const { name, hue } = nameFor(d.id);
      return { id: d.id, name, hue };
    }
  } catch {}
  return null;
}

function writeStored(store, ident) {
  if (!store) return;
  try {
    store.setItem(ID_KEY, JSON.stringify(ident));
  } catch {}
}

// Keeps the same name across reloads (sessionStorage) while making sure a
// duplicated tab, which copies sessionStorage, still gets its own identity.
export async function resolveIdentity(store) {
  const s = store || (typeof sessionStorage !== 'undefined' ? sessionStorage : null);
  ownNonce = randomBase32(4);
  let ident = readStored(s);

  if (typeof BroadcastChannel === 'function') {
    if (!presenceChannel) {
      presenceChannel = new BroadcastChannel('p2p-textshare-identity');
      presenceChannel.onmessage = (ev) => {
        const d = ev.data;
        if (d && d.type === 'who' && d.id === currentId && d.nonce !== ownNonce) {
          presenceChannel.postMessage({ type: 'taken', id: d.id, nonce: d.nonce });
        }
      };
    }
    if (ident) {
      const nonce = ownNonce;
      const taken = await new Promise((resolve) => {
        const onMsg = (ev) => {
          const d = ev.data;
          if (d && d.type === 'taken' && d.nonce === nonce) resolve(true);
        };
        presenceChannel.addEventListener('message', onMsg);
        presenceChannel.postMessage({ type: 'who', id: ident.id, nonce });
        setTimeout(() => {
          presenceChannel.removeEventListener('message', onMsg);
          resolve(false);
        }, 90);
      });
      if (taken) ident = null;
    }
  }

  if (!ident) ident = makeIdentity();
  currentId = ident.id;
  writeStored(s, ident);
  return ident;
}
