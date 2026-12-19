// Data channel send-buffer pacing shared by text sync, file transfer and
// channel keepalive traffic.

export const BUFFER_LOW = 128 * 1024;
export const BUFFER_HIGH = 512 * 1024;
const BUFFER_TIMEOUT_MS = 2000;

function isOpen(dc) {
  return Boolean(dc) && dc.readyState === 'open';
}

// Resolves true once the send buffer is below highWater, or false if the
// channel closed. Waits for bufferedamountlow when the buffer is full.
export function waitForWritable(dc, highWater = BUFFER_HIGH, timeout = BUFFER_TIMEOUT_MS) {
  if (!isOpen(dc)) return Promise.resolve(false);
  if (dc.bufferedAmount < highWater) return Promise.resolve(true);
  return new Promise((resolve) => {
    let done = false;
    const finish = () => {
      if (done) return;
      done = true;
      clearTimeout(timer);
      dc.removeEventListener('bufferedamountlow', finish);
      resolve(dc.readyState === 'open');
    };
    const timer = setTimeout(finish, timeout);
    dc.addEventListener('bufferedamountlow', finish);
  });
}
