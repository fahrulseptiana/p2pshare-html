# P2P Share

Share text and files live between devices on the same network. Plain HTML, CSS and JavaScript. No build step, no dependencies.

## Use

1. Open the page on two devices connected to the same network.
2. They find each other automatically and the status shows "Connected".
3. Type in the box. The text appears on the other device.
4. Press "Send file" (or drop files on the page) to send files to the connected device. The receiver taps Save or Share.

No PIN, no account. Each device gets a random name like "Amber Fox". Text travels peer to peer over WebRTC and is not stored on any server.

## Notes

- The room is tied to the page URL: anyone who opens the same URL can join while you are on the page.
- Devices must be on the same local network. A public STUN server is used as a fallback to find a route; no TURN relay is used, so text still goes directly between devices.
- If your browser asks for local network access, allow it. Guest Wi-Fi and client isolation networks block device to device traffic.
- If the connection service cannot be reached, a "Pair by hand" option appears. It swaps two codes and works best between two computers.
- A draft is saved in `localStorage`, so a reload does not lose your text.
- Both devices must open the same link. The footer shows a room code; matching codes mean matching rooms.
- Clear removes the text on every connected device after you confirm.
- Files go directly between devices and stay in memory until saved or removed. Files over 512 MB are refused.

## Connection service

Only the handshake is relayed, as small messages over MQTT. Your text never goes through it.

- Default: two public MQTT-over-WebSocket brokers, used in parallel: `wss://broker.emqx.io:8084/mqtt` and `wss://broker.hivemq.com:8884/mqtt`.
- Override with `?relay=wss://your.broker:8084/mqtt` or `#relay=...` (comma separated for several). Any MQTT broker with WebSocket support works, including your own Mosquitto or EMQX. Devices must open the same page URL, so the override is shared with the link.

## Hosting on GitHub Pages

1. Push this folder to a GitHub repository.
2. In the repository: Settings > Pages > Deploy from a branch > branch `main`, folder `/ (root)`.
3. Open the published URL on each device.

Try it locally with `python3 -m http.server 8000` and open `http://localhost:8000`.

## Files

- `js/app.js`: wiring and lifecycle
- `js/identity.js`: device id, friendly name, room topic
- `js/signaling.js`, `js/mqtt.js`: relay connection and MQTT packet codec
- `js/rtc.js`, `js/channel.js`: WebRTC mesh, pairing, buffer pacing
- `js/textsync.js`, `js/filetransfer.js`: shared text and file transfer logic
- `js/ui.js`, `js/fileui.js`, `js/manual.js`: DOM rendering, file cards, manual pairing
- `js/codec.js`: gzip and base64url packing
