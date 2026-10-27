import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
const state = vi.hoisted(() => ({ initialize: vi.fn(), pools: vi.fn() }));
vi.mock('pg', () => ({ default: { Pool: class { constructor(options: unknown) { state.pools(options); } } } }));
vi.mock('@/lp2/store', () => ({ PgLp2Store: class { initialize = state.initialize; close = vi.fn(); } }));
import { getLp2Runtime } from '@/lp2/runtime';
const cache = globalThis as typeof globalThis & { lp2Runtime?: unknown };
beforeEach(() => { delete cache.lp2Runtime; state.initialize.mockReset().mockResolvedValue(undefined); state.pools.mockClear(); vi.stubEnv('NODE_ENV','development'); vi.stubEnv('DATABASE_URL',''); vi.stubEnv('LIFEPILOT_DATABASE_CA',''); vi.stubEnv('LIFEPILOT_DB_POOL_MAX',''); });
afterEach(() => { delete cache.lp2Runtime; vi.unstubAllEnvs(); });
describe('isolated LP2 runtime configuration', () => {
  it('rejects remote hosts, URI overrides, wrong databases and production activation without DATABASE_URL before connecting', async () => {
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
describe('production LP2 runtime configuration', () => {
  beforeEach(() => { vi.stubEnv('NODE_ENV','production'); vi.stubEnv('LIFEPILOT_LOCAL_ONLY',''); vi.stubEnv('LIFEPILOT_LP2_DATABASE_URL','postgresql://localhost/lifepilot_lp2_x'); });
  it('connects to the shared DATABASE_URL with verified TLS and without URL TLS overrides', async () => {
    vi.stubEnv('DATABASE_URL','postgresql://app:secret@db.example.supabase.co:6543/postgres?sslmode=disable&application_name=lifepilot');
    vi.stubEnv('LIFEPILOT_DATABASE_CA','-----BEGIN CERTIFICATE-----\\nsynthetic\\n-----END CERTIFICATE-----');
    await getLp2Runtime();
    expect(state.pools).toHaveBeenCalledTimes(1);
    const options = state.pools.mock.calls[0][0] as { connectionString: string; ssl: { rejectUnauthorized: boolean; ca: string }; max: number };
    expect(options.connectionString).toBe('postgresql://app:secret@db.example.supabase.co:6543/postgres?application_name=lifepilot');
    expect(options.ssl).toEqual({ rejectUnauthorized: true, ca: '-----BEGIN CERTIFICATE-----\nsynthetic\n-----END CERTIFICATE-----' });
    expect(options.max).toBe(2);
  });
  it('requires DATABASE_URL and rejects host overrides or unsupported parameters before connecting, without echoing the URL', async () => {
    await expect(getLp2Runtime()).rejects.toMatchObject({ status: 503, code: 'LP2_SETUP_REQUIRED' });
    for (const value of ['postgresql://app:secret@db.example.supabase.co/postgres?host=evil.example','postgresql://app:secret@db.example.supabase.co/postgres?options=-c','http://db.example.supabase.co/postgres']) {
      vi.stubEnv('DATABASE_URL',value);
      const error = await getLp2Runtime().then(() => undefined, (caught: Error & { status: number; code: string }) => caught);
      expect(error).toMatchObject({ status: 503, code: 'LP2_DATABASE_REJECTED' });
      expect(error?.message).not.toContain('secret');
    }
    expect(state.pools).not.toHaveBeenCalled();
  });
  it('keeps LIFEPILOT_LOCAL_ONLY production builds on the isolated loopback database', async () => {
    vi.stubEnv('LIFEPILOT_LOCAL_ONLY','1');
    vi.stubEnv('DATABASE_URL','postgresql://app:secret@db.example.supabase.co/postgres');
    await getLp2Runtime();
    expect(state.pools).toHaveBeenCalledWith({ connectionString: 'postgresql://localhost/lifepilot_lp2_x', max: 5 });
  });
});
