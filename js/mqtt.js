// Minimal MQTT 3.1.1 packet codec for the signaling relay client.
// Only what the handshake needs: CONNECT, CONNACK, SUBSCRIBE, PUBLISH at
// QoS 0, PINGREQ, PINGRESP and DISCONNECT.

const encoder = new TextEncoder();
const decoder = new TextDecoder();

const PROTOCOL_LEVEL = 4;
const PACKET_CONNECT = 0x10;
const PACKET_PUBLISH = 0x30;
const PACKET_SUBSCRIBE = 0x82;
const PACKET_PINGREQ = 0xc0;
const PACKET_DISCONNECT = 0xe0;

function encodeVarint(n) {
  const out = [];
  do {
    let b = n % 128;
    n = Math.floor(n / 128);
    if (n > 0) b |= 128;
    out.push(b);
  } while (n > 0);
  return out;
}

function encodeString(str) {
  const bytes = encoder.encode(str);
  return [bytes.length >> 8, bytes.length & 0xff, ...bytes];
}

function packet(typeByte, body) {
  return new Uint8Array([typeByte, ...encodeVarint(body.length), ...body]);
}

export function encodeConnect(clientId, keepAlive = 60) {
  const body = [
    ...encodeString('MQTT'),
    PROTOCOL_LEVEL,
    0x02, // clean session
    keepAlive >> 8,
    keepAlive & 0xff,
    ...encodeString(clientId),
  ];
  return packet(PACKET_CONNECT, body);
}

export function encodeSubscribe(topic, packetId = 1) {
  const body = [packetId >> 8, packetId & 0xff, ...encodeString(topic), 0];
  return packet(PACKET_SUBSCRIBE, body);
}

export function encodePublish(topic, payload) {
  const body = [...encodeString(topic), ...encoder.encode(payload)];
  return packet(PACKET_PUBLISH, body);
}

export function encodePing() {
  return new Uint8Array([PACKET_PINGREQ, 0]);
}

export function encodeDisconnect() {
  return new Uint8Array([PACKET_DISCONNECT, 0]);
}

function decodeVarint(bytes, pos) {
  let value = 0;
  let multiplier = 1;
  let i = pos;
  for (let count = 0; count < 4; count++) {
    if (i >= bytes.length) return null;
    const b = bytes[i++];
    value += (b & 127) * multiplier;
    if ((b & 128) === 0) return { value, next: i };
    multiplier *= 128;
  }
  return null;
}

// Returns the first complete packet in `bytes`, or null if more bytes are
// needed. Callers pass subarrays of their accumulated receive buffer.
export function readPacket(bytes) {
  if (bytes.length < 2) return null;
  const hdr = decodeVarint(bytes, 1);
  if (!hdr) return null;
  const size = hdr.next + hdr.value;
  if (bytes.length < size) return null;
  return {
    type: bytes[0] >> 4,
    flags: bytes[0] & 0x0f,
    body: bytes.subarray(hdr.next, size),
    size,
  };
}

export function decodeConnack(body) {
  return body.length > 1 ? body[1] : 1;
}

export function decodePublish(flags, body) {
  if (body.length < 2) return null;
  const topicLen = (body[0] << 8) | body[1];
  if (body.length < 2 + topicLen) return null;
  const topic = decoder.decode(body.subarray(2, 2 + topicLen));
  let pos = 2 + topicLen;
  if (((flags >> 1) & 3) > 0) pos += 2; // skip packet id for QoS 1 or 2
  if (pos > body.length) return null;
  return { topic, payload: decoder.decode(body.subarray(pos)) };
}
