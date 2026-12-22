import dgram from 'node:dgram';

import { MAX_TELEMETRY_BYTES } from '@hellodeploy/contracts';

const DEFAULT_MAX_PER_SECOND = 20_000;
const RECEIVE_BUFFER_BYTES = 4 * 1024 * 1024;

/**
 * Receives the nginx `hd_telemetry` feed: syslog datagrams on a loopback UDP
 * port, each carrying one JSON object. Datagrams from anywhere but loopback,
 * oversized ones and anything past the per-second cap are dropped and
 * counted. Binding is exclusive, so only one process on the host ever reads
 * the feed.
 */
export function createTrafficListener({
  port,
  onRecord,
  logger = null,
  createSocket = (type) => dgram.createSocket(type),
  maxPerSecond = DEFAULT_MAX_PER_SECOND,
  nowMs = () => Date.now(),
}) {
  const counters = { received: 0, oversize: 0, malformed: 0, rateLimited: 0, foreign: 0 };
  let socket = null;
  let second = 0;
  let inSecond = 0;

  function handleMessage(message, remote) {
    counters.received += 1;
    if (remote.address !== '127.0.0.1') {
      counters.foreign += 1;
      return;
    }
    if (message.length > MAX_TELEMETRY_BYTES) {
      counters.oversize += 1;
      return;
    }
    const currentSecond = Math.floor(nowMs() / 1000);
    if (currentSecond !== second) {
      second = currentSecond;
      inSecond = 0;
    }
    inSecond += 1;
    if (inSecond > maxPerSecond) {
      counters.rateLimited += 1;
      return;
    }
    const text = message.toString('utf8');
    const start = text.indexOf('{');
    const end = text.lastIndexOf('}');
    if (start === -1 || end < start) {
      counters.malformed += 1;
      return;
    }
    let record;
    try {
      record = JSON.parse(text.slice(start, end + 1));
    } catch {
      counters.malformed += 1;
      return;
    }
    onRecord(record);
  }

  return {
    counters,
    start() {
      return new Promise((resolve, reject) => {
        socket = createSocket('udp4');
        socket.once('error', reject);
        socket.on('message', handleMessage);
        socket.bind({ address: '127.0.0.1', port, exclusive: true }, () => {
          socket.off('error', reject);
          socket.on('error', (error) => {
            logger?.warn('Observability: telemetry socket error', { error: error.message });
          });
          try {
            socket.setRecvBufferSize(RECEIVE_BUFFER_BYTES);
          } catch {
            // The kernel caps the buffer at net.core.rmem_max; the default still works.
          }
          resolve();
        });
      });
    },
    stop() {
      return new Promise((resolve) => {
        if (!socket) {
          resolve();
          return;
        }
        socket.close(() => resolve());
        socket = null;
      });
    },
    /** Bound port; differs from `port` only when 0 asked the OS to choose. */
    get boundPort() {
      return socket?.address().port ?? null;
    },
    /** Exposed for tests: feed one datagram as if it arrived. */
    handleMessage,
  };
}
