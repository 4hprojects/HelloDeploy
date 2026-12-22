import { createHmac, randomBytes } from 'node:crypto';

const DAY_MS = 86_400_000;

/**
 * Ephemeral visitor tokens (owner decision D13). The key is random, lives only
 * in this process and is replaced at each UTC day boundary, so a token cannot
 * be linked across days or reversed to the address. Raw inputs are never kept.
 * A visitor active across midnight counts twice in that five-minute window.
 */
export function createVisitorTokenizer({
  nowMs = () => Date.now(),
  generateKey = () => randomBytes(32),
} = {}) {
  let key = null;
  let keyDay = null;

  return {
    /** Token for one request, or null when no address was supplied. */
    tokenFor({ address, userAgent }) {
      if (!address) {
        return null;
      }
      const day = Math.floor(nowMs() / DAY_MS);
      if (day !== keyDay) {
        key = generateKey();
        keyDay = day;
      }
      return createHmac('sha256', key)
        .update(`${address}\n${userAgent ?? ''}`)
        .digest('base64url')
        .slice(0, 22);
    },
  };
}
