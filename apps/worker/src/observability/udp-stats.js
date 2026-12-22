import { readFile } from 'node:fs/promises';

/**
 * Host-wide UDP receive-buffer drops from /proc/net/snmp. UDP has no
 * per-message loss signal, so a rising counter is the only evidence that
 * telemetry datagrams were dropped; it covers every UDP socket on the host.
 */
export async function readUdpReceiveErrors(read = () => readFile('/proc/net/snmp', 'utf8')) {
  const text = await read();
  const lines = text.split('\n').filter((line) => line.startsWith('Udp:'));
  if (lines.length < 2) {
    return null;
  }
  const names = lines[0].trim().split(/\s+/);
  const values = lines[1].trim().split(/\s+/);
  const index = names.indexOf('RcvbufErrors');
  const value = index === -1 ? NaN : Number(values[index]);
  return Number.isFinite(value) ? value : null;
}
