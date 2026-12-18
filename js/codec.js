// Compact text packing: gzip + base64url. Keeps signaling payloads small and
// powers the manual pairing codes.

export function bytesToB64Url(bytes) {
  let s = '';
  for (let i = 0; i < bytes.length; i++) s += String.fromCharCode(bytes[i]);
  return btoa(s).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
}

export function b64UrlToBytes(str) {
  const clean = String(str).replace(/-/g, '+').replace(/_/g, '/');
  const padded = clean + '='.repeat((4 - (clean.length % 4)) % 4);
  const bin = atob(padded);
  const out = new Uint8Array(bin.length);
  for (let i = 0; i < bin.length; i++) out[i] = bin.charCodeAt(i);
  return out;
}

async function gzip(bytes) {
  const stream = new Blob([bytes]).stream().pipeThrough(new CompressionStream('gzip'));
  return new Uint8Array(await new Response(stream).arrayBuffer());
}

async function gunzip(bytes) {
  const stream = new Blob([bytes]).stream().pipeThrough(new DecompressionStream('gzip'));
  return new Uint8Array(await new Response(stream).arrayBuffer());
}

// Prefix: 'G.' = gzip, 'R.' = raw. Decoder accepts either.
export async function packText(text) {
  const raw = new TextEncoder().encode(String(text));
  try {
    if (typeof CompressionStream === 'function') {
      const gz = await gzip(raw);
      return 'G.' + bytesToB64Url(gz);
    }
  } catch {}
  return 'R.' + bytesToB64Url(raw);
}

export async function unpackText(packed) {
  const s = String(packed || '').trim().replace(/\s+/g, '');
  if (!s) throw new Error('empty code');
  const dot = s.indexOf('.');
  const tagged = dot > 0 && dot <= 2;
  const tag = tagged ? s.slice(0, dot) : 'R';
  const b64 = tagged ? s.slice(dot + 1) : s;
  const bytes = b64UrlToBytes(b64);
  const raw = tag === 'G' ? await gunzip(bytes) : bytes;
  return new TextDecoder().decode(raw);
}
