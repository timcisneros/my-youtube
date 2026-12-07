import { RedisStore } from 'connect-redis';
import type { Redis } from 'ioredis';

const COMPARE_AND_SET_SESSION = `
  if redis.call('GET', KEYS[1]) ~= ARGV[1] then return 0 end
  redis.call('SET', KEYS[1], ARGV[2], 'KEEPTTL')
  return 1
`;

function createRedisSessionStore(redis: Redis) {
  // connect-redis uses the node-redis command API. Adapt the shared ioredis
  // connection so session writes, expiry, and enumeration use its syntax.
  const store = new RedisStore({
    client: {
      get: (key: string) => redis.get(key),
      set: (key: string, value: string, options?: { expiration: { type: 'EX'; value: number } }) => (
        options ? redis.set(key, value, 'EX', options.expiration.value) : redis.set(key, value)
      ),
      expire: (key: string, seconds: number) => redis.expire(key, seconds),
      del: (keys: string[]) => redis.del(...keys),
      mGet: (keys: string[]) => redis.mget(...keys),
      async *scanIterator({ MATCH, COUNT }: { MATCH: string; COUNT: number }) {
        let cursor = '0';
        do {
          const [next, keys] = await redis.scan(cursor, 'MATCH', MATCH, 'COUNT', COUNT);
          cursor = next;
          yield keys;
        } while (cursor !== '0');
      },
    },
    prefix: 'sess:',
  });
  return Object.assign(store, {
    readSerializedSession: (sid: string) => redis.get(store.prefix + sid),
    async compareAndSetSession(sid: string, expected: string, replacement: string) {
      return Number(await redis.eval(COMPARE_AND_SET_SESSION, 1, store.prefix + sid, expected, replacement)) === 1;
    },
  });
}

export { createRedisSessionStore };
