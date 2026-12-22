import { TrafficClass } from '@hellodeploy/contracts';

const BOT_PATTERN =
  /bot|crawl|spider|slurp|curl|wget|python-requests|httpclient|go-http-client|okhttp|monitor|uptime|headless|preview|facebookexternalhit|k6\//i;

/**
 * Coarse traffic class from the user agent. A heuristic, not detection: an
 * empty user agent is unknown and a self-declared crawler is a bot.
 */
export function classifyTraffic(userAgent) {
  if (!userAgent) {
    return TrafficClass.UNKNOWN;
  }
  return BOT_PATTERN.test(userAgent) ? TrafficClass.BOT : TrafficClass.HUMAN;
}
