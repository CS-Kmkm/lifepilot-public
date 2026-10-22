import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
const state = vi.hoisted(() => ({ initialize: vi.fn(), pools: vi.fn() }));
vi.mock('pg', () => ({ default: { Pool: class { constructor(options: unknown) { state.pools(options); } } } }));
vi.mock('@/lp2/store', () => ({ PgLp2Store: class { initialize = state.initialize; close = vi.fn(); } }));
import { getLp2Runtime } from '@/lp2/runtime';
const cache = globalThis as typeof globalThis & { lp2Runtime?: unknown };
beforeEach(() => { delete cache.lp2Runtime; state.initialize.mockReset().mockResolvedValue(undefined); state.pools.mockClear(); vi.stubEnv('NODE_ENV','development'); });
afterEach(() => { delete cache.lp2Runtime; vi.unstubAllEnvs(); });
describe('isolated LP2 runtime configuration', () => {
  it('rejects remote hosts, URI overrides, wrong databases and production activation before connecting', async () => {
    for (const value of ['postgresql://remote.example/lifepilot_lp2_x','postgresql://localhost/legacy','postgresql://localhost/lifepilot_lp2_x?host=remote.example','http://localhost/lifepilot_lp2_x']) {
      vi.stubEnv('LIFEPILOT_LP2_DATABASE_URL',value);
      await expect(getLp2Runtime()).rejects.toMatchObject({status:503});
    }
    vi.stubEnv('NODE_ENV','production'); vi.stubEnv('LIFEPILOT_LOCAL_ONLY','');
    vi.stubEnv('LIFEPILOT_LP2_DATABASE_URL','postgresql://localhost/lifepilot_lp2_x');
    await expect(getLp2Runtime()).rejects.toMatchObject({status:503});
    expect(state.pools).not.toHaveBeenCalled();
  });
  it('shares one initialized pool and allows retry after failed initialization', async () => {
    vi.stubEnv('LIFEPILOT_LP2_DATABASE_URL','postgresql://localhost/lifepilot_lp2_x');
    state.initialize.mockRejectedValueOnce(new Error('synthetic unavailable'));
    await expect(getLp2Runtime()).rejects.toThrow('synthetic unavailable');
    const first=getLp2Runtime(); const second=getLp2Runtime();
    expect(first).toBe(second); await first;
    expect(state.pools).toHaveBeenCalledTimes(2);
  });
});
