/**
 * Minimal in-memory Redis for sorted-set pipelines: zadd, zremrangebyscore,
 * zcard, expire, zremrangebyrank. `fail` makes the next exec reject.
 */
export function createFakeZsetRedis() {
  const sets = new Map();
  const ttls = new Map();
  const state = { fail: false };

  const ops = {
    zadd(key, ...pairs) {
      const set = sets.get(key) ?? new Map();
      for (let i = 0; i < pairs.length; i += 2) {
        set.set(pairs[i + 1], Number(pairs[i]));
      }
      sets.set(key, set);
      return pairs.length / 2;
    },
    zremrangebyscore(key, min, max) {
      const set = sets.get(key) ?? new Map();
      const upper = Number(max);
      let removed = 0;
      for (const [member, score] of set) {
        if ((min === '-inf' || score >= Number(min)) && score <= upper) {
          set.delete(member);
          removed += 1;
        }
      }
      return removed;
    },
    zcard(key) {
      return sets.get(key)?.size ?? 0;
    },
    expire(key, seconds) {
      ttls.set(key, seconds);
      return 1;
    },
    zremrangebyrank(key, start, stop) {
      const set = sets.get(key) ?? new Map();
      const ordered = [...set.entries()].sort((a, b) => a[1] - b[1]);
      for (const [member] of ordered.slice(start, stop + 1)) {
        set.delete(member);
      }
      return Math.min(ordered.length, stop - start + 1);
    },
  };

  return {
    sets,
    ttls,
    state,
    pipeline() {
      const queued = [];
      const pipe = {};
      for (const name of Object.keys(ops)) {
        pipe[name] = (...args) => {
          queued.push([name, args]);
          return pipe;
        };
      }
      pipe.exec = async () => {
        if (state.fail) {
          throw new Error('Connection is closed.');
        }
        return queued.map(([name, args]) => [null, ops[name](...args)]);
      };
      return pipe;
    },
  };
}
