import { generateKeyPairSync, sign, type KeyObject } from 'node:crypto';
import { mkdtempSync, readFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { verifyLease, licensePublicKeys, type LeasePayload } from '../src/licensing/lease.js';
import { releaseLicense, validateLicense } from '../src/licensing/client.js';
import {
  checkLicenseState,
  clearLease,
  GRACE_PERIOD_MS,
  PERSONAL_TIER,
  getEntitlements,
  readLeaseRow,
  saveLeaseToken,
} from '../src/licensing/entitlements.js';
import {
  LICENSE_CONFIG_RECHECK_MS,
  LicenseController,
  loadInstanceId,
  refreshLicense,
} from '../src/licensing/refresher.js';
import { activateLicense } from '../src/licensing/activation.js';
import { ConfigurationService, type DeploymentConfig } from '../src/config.js';
import { accounts, openDb } from '../src/storage/db.js';

function makeKeypair(): { privateKey: KeyObject; publicKeyB64: string } {
  const { publicKey, privateKey } = generateKeyPairSync('ed25519');
  return {
    privateKey,
    publicKeyB64: publicKey.export({ format: 'der', type: 'spki' }).toString('base64'),
  };
}

function leasePayload(overrides: Partial<Record<keyof LeasePayload, unknown>> = {}): Record<string, unknown> {
  return {
    v: 2,
    licenseId: 'd2f7c1e0-0000-4000-8000-000000000000',
    plan: 'pro',
    maxMembers: 3,
    maxAccounts: 5,
    issuedAt: new Date(Date.now() - 1000).toISOString(),
    expiresAt: new Date(Date.now() + 7 * 24 * 60 * 60 * 1000).toISOString(),
    ...overrides,
  };
}

function signLease(privateKey: KeyObject, payload: Record<string, unknown>): string {
  const bytes = Buffer.from(JSON.stringify(payload));
  const signature = sign(null, bytes, privateKey);
  return `${bytes.toString('base64url')}.${signature.toString('base64url')}`;
}

const keys = makeKeypair();

function configurationFor(db: ReturnType<typeof openDb>, dir: string): ConfigurationService {
  const deployment: DeploymentConfig = {
    dataDir: dir,
    dbPath: ':memory:',
    encryptionKey: Buffer.alloc(32, 7),
    port: 8977,
    publicUrl: 'http://localhost:8977',
    publicUrlConfigured: false,
    trustProxy: false,
    oauthPort: 8976,
    oauthHost: '127.0.0.1',
    maxAttachmentBytes: 10 * 1024 * 1024,
    licenseServerUrl: 'https://license.invalid',
    configFile: path.join(dir, 'config.toml'),
    environment: {},
    sources: {
      dataDir: 'environment',
      dbPath: 'default',
      encryptionKey: 'environment',
      port: 'default',
      publicUrl: 'default',
      trustProxy: 'default',
      oauthPort: 'default',
      oauthHost: 'default',
      maxAttachmentBytes: 'default',
      licenseServerUrl: 'default',
    },
  };
  return new ConfigurationService(deployment, db);
}

describe('verifyLease', () => {
  it('accepts a validly signed lease and returns its payload', () => {
    const payload = leasePayload();
    const lease = verifyLease(signLease(keys.privateKey, payload), [keys.publicKeyB64]);
    expect(lease).toEqual(payload);
  });

  it('accepts a lease signed by any key in the pin list (rotation)', () => {
    const newKeys = makeKeypair();
    const token = signLease(newKeys.privateKey, leasePayload());
    expect(() => verifyLease(token, [keys.publicKeyB64, newKeys.publicKeyB64])).not.toThrow();
  });

  it('rejects a lease signed by an unpinned key', () => {
    const rogue = makeKeypair();
    const token = signLease(rogue.privateKey, leasePayload());
    expect(() => verifyLease(token, [keys.publicKeyB64])).toThrow(/signature/);
  });

  it('rejects a tampered payload', () => {
    const token = signLease(keys.privateKey, leasePayload());
    const [, signature] = token.split('.');
    const forged = Buffer.from(JSON.stringify(leasePayload({ maxAccounts: 500 }))).toString('base64url');
    expect(() => verifyLease(`${forged}.${signature}`, [keys.publicKeyB64])).toThrow(/signature/);
  });

  it('rejects tokens that are not exactly two base64url parts', () => {
    const token = signLease(keys.privateKey, leasePayload());
    expect(() => verifyLease('justonepart', [keys.publicKeyB64])).toThrow(/malformed/);
    expect(() => verifyLease(`${token}.extra`, [keys.publicKeyB64])).toThrow(/malformed/);
    expect(() => verifyLease('not+base64url!.abc', [keys.publicKeyB64])).toThrow(/malformed/);
  });

  it('rejects a signed payload that is not JSON', () => {
    const bytes = Buffer.from('not json');
    const signature = sign(null, bytes, keys.privateKey);
    const token = `${bytes.toString('base64url')}.${signature.toString('base64url')}`;
    expect(() => verifyLease(token, [keys.publicKeyB64])).toThrow(/JSON/);
  });

  it('rejects unknown payload versions (v1 was never shipped)', () => {
    for (const v of [1, 3]) {
      const token = signLease(keys.privateKey, leasePayload({ v }));
      expect(() => verifyLease(token, [keys.publicKeyB64])).toThrow(/version/);
    }
  });

  it('rejects an expired lease', () => {
    const token = signLease(keys.privateKey, leasePayload({ expiresAt: new Date(Date.now() - 1000).toISOString() }));
    expect(() => verifyLease(token, [keys.publicKeyB64])).toThrow(/expired/);
  });

  it('returns an expired lease with allowExpired for grace handling', () => {
    const payload = leasePayload({ expiresAt: new Date(Date.now() - 1000).toISOString() });
    const token = signLease(keys.privateKey, payload);
    expect(verifyLease(token, [keys.publicKeyB64], new Date(), { allowExpired: true })).toEqual(payload);
    // Signature failures still throw even with allowExpired.
    const rogue = makeKeypair();
    expect(() =>
      verifyLease(signLease(rogue.privateKey, payload), [keys.publicKeyB64], new Date(), { allowExpired: true }),
    ).toThrow(/signature/);
  });

  it('rejects invalid limit fields', () => {
    for (const bad of [{ maxAccounts: 0 }, { maxAccounts: '5' }, { maxMembers: 0 }, { maxMembers: '5' }]) {
      const token = signLease(keys.privateKey, leasePayload(bad));
      expect(() => verifyLease(token, [keys.publicKeyB64])).toThrow(/invalid max/);
    }
  });

  it('rejects a missing or empty plan', () => {
    for (const bad of [{ plan: '' }, { plan: undefined }]) {
      const token = signLease(keys.privateKey, leasePayload(bad));
      expect(() => verifyLease(token, [keys.publicKeyB64])).toThrow(/plan/);
    }
  });

  it('rejects everything when no keys are pinned', () => {
    const token = signLease(keys.privateKey, leasePayload());
    expect(() => verifyLease(token, [])).toThrow(/signature/);
  });
});

describe('licensePublicKeys', () => {
  afterEach(() => vi.unstubAllEnvs());

  it('adds keys from FLUXMAIL_LICENSE_PUBLIC_KEYS to the pinned list', () => {
    vi.stubEnv('FLUXMAIL_LICENSE_PUBLIC_KEYS', ` ${keys.publicKeyB64} , second-key `);
    expect(licensePublicKeys()).toEqual(expect.arrayContaining([keys.publicKeyB64, 'second-key']));
  });

  it('ignores FLUXMAIL_LICENSE_PUBLIC_KEYS under NODE_ENV=production', () => {
    vi.stubEnv('FLUXMAIL_LICENSE_PUBLIC_KEYS', keys.publicKeyB64);
    vi.stubEnv('NODE_ENV', 'production');
    expect(licensePublicKeys()).not.toContain(keys.publicKeyB64);
  });
});

function fakeFetch(handler: (url: string, init: RequestInit) => Response | Promise<Response>): {
  fetchImpl: typeof fetch;
  calls: Array<{ url: string; body: unknown }>;
} {
  const calls: Array<{ url: string; body: unknown }> = [];
  const fetchImpl = (async (url: unknown, init?: RequestInit) => {
    calls.push({ url: String(url), body: JSON.parse(String(init?.body)) });
    return handler(String(url), init!);
  }) as typeof fetch;
  return { fetchImpl, calls };
}

describe('validateLicense', () => {
  const licenseKey = `fluxmail_lic_${'ab'.repeat(20)}`;

  it('posts the key and instance id to the validate endpoint', async () => {
    const { fetchImpl, calls } = fakeFetch(() => Response.json({ lease: 'a.b' }));
    const outcome = await validateLicense({
      serverUrl: 'https://license.invalid/',
      licenseKey,
      instanceId: 'inst-1',
      fetchImpl,
    });
    expect(outcome).toEqual({ kind: 'valid', lease: 'a.b' });
    expect(calls[0]?.url).toBe('https://license.invalid/api/v1/licenses/validate');
    expect(calls[0]?.body).toEqual({ licenseKey, instanceId: 'inst-1' });
  });

  it('maps the contract error statuses', async () => {
    const cases: Array<[number, Record<string, unknown>, Record<string, unknown>]> = [
      [400, { error: 'invalid_request' }, { kind: 'invalid_request' }],
      [404, { error: 'license_not_found' }, { kind: 'license_not_found' }],
      [403, { error: 'license_inactive', status: 'revoked' }, { kind: 'license_inactive', status: 'revoked' }],
      [409, { error: 'license_in_use' }, { kind: 'license_in_use' }],
    ];
    for (const [status, body, expected] of cases) {
      const { fetchImpl } = fakeFetch(() => Response.json(body, { status }));
      await expect(
        validateLicense({ serverUrl: 'https://license.invalid', licenseKey, instanceId: 'inst-1', fetchImpl }),
      ).resolves.toEqual(expected);
    }
  });

  it('treats 500s, network failures, and bad payloads as outages', async () => {
    const server500 = fakeFetch(() => Response.json({ error: 'internal_error' }, { status: 500 }));
    await expect(
      validateLicense({
        serverUrl: 'https://license.invalid',
        licenseKey,
        instanceId: 'inst-1',
        fetchImpl: server500.fetchImpl,
      }),
    ).resolves.toMatchObject({ kind: 'outage' });

    const network = (async () => {
      throw new Error('getaddrinfo ENOTFOUND');
    }) as unknown as typeof fetch;
    await expect(
      validateLicense({ serverUrl: 'https://license.invalid', licenseKey, instanceId: 'inst-1', fetchImpl: network }),
    ).resolves.toMatchObject({ kind: 'outage', detail: expect.stringContaining('ENOTFOUND') });

    const missingLease = fakeFetch(() => Response.json({ entitlements: {} }));
    await expect(
      validateLicense({
        serverUrl: 'https://license.invalid',
        licenseKey,
        instanceId: 'inst-1',
        fetchImpl: missingLease.fetchImpl,
      }),
    ).resolves.toMatchObject({ kind: 'outage', detail: expect.stringContaining('lease') });
  });
});

describe('releaseLicense', () => {
  const licenseKey = `fluxmail_lic_${'ab'.repeat(20)}`;

  it('posts to the deactivate endpoint and reports success', async () => {
    const { fetchImpl, calls } = fakeFetch(() => Response.json({ released: true }));
    await expect(
      releaseLicense({ serverUrl: 'https://license.invalid/', licenseKey, instanceId: 'inst-1', fetchImpl }),
    ).resolves.toBe(true);
    expect(calls[0]?.url).toBe('https://license.invalid/api/v1/licenses/deactivate');
    expect(calls[0]?.body).toEqual({ licenseKey, instanceId: 'inst-1' });
  });

  it('returns false on server errors and network failures', async () => {
    const { fetchImpl } = fakeFetch(() => Response.json({}, { status: 500 }));
    await expect(
      releaseLicense({ serverUrl: 'https://license.invalid', licenseKey, instanceId: 'inst-1', fetchImpl }),
    ).resolves.toBe(false);

    const network = (async () => {
      throw new Error('connect ECONNREFUSED');
    }) as unknown as typeof fetch;
    await expect(
      releaseLicense({ serverUrl: 'https://license.invalid', licenseKey, instanceId: 'inst-1', fetchImpl: network }),
    ).resolves.toBe(false);
  });
});

describe('getEntitlements', () => {
  afterEach(() => vi.unstubAllEnvs());

  it('uses a seven-day grace period', () => {
    expect(GRACE_PERIOD_MS).toBe(7 * 24 * 60 * 60 * 1000);
  });

  it('returns Personal-plan limits with no cached lease', () => {
    expect(getEntitlements(openDb(':memory:'))).toEqual(PERSONAL_TIER);
  });

  it('returns the plan and caps from a valid cached lease', () => {
    vi.stubEnv('FLUXMAIL_LICENSE_PUBLIC_KEYS', keys.publicKeyB64);
    const db = openDb(':memory:');
    const payload = leasePayload({ plan: 'team', maxMembers: 5, maxAccounts: 7 });
    saveLeaseToken(db, signLease(keys.privateKey, payload));
    expect(getEntitlements(db)).toEqual({
      plan: 'team',
      licensed: true,
      inGrace: false,
      maxMembers: 5,
      maxAccounts: 7,
      leaseExpiresAt: payload.expiresAt,
    });
  });

  it('keeps paid limits through the grace period after the lease expires', () => {
    vi.stubEnv('FLUXMAIL_LICENSE_PUBLIC_KEYS', keys.publicKeyB64);
    const db = openDb(':memory:');
    const expiresAt = new Date(Date.now() - 24 * 60 * 60 * 1000).toISOString();
    saveLeaseToken(db, signLease(keys.privateKey, leasePayload({ expiresAt })));
    expect(getEntitlements(db)).toEqual({
      plan: 'pro',
      licensed: true,
      inGrace: true,
      maxMembers: 3,
      maxAccounts: 5,
      leaseExpiresAt: expiresAt,
      graceUntil: new Date(Date.parse(expiresAt) + GRACE_PERIOD_MS).toISOString(),
    });
  });

  it('lapses to Personal-plan limits once the grace period ends', () => {
    vi.stubEnv('FLUXMAIL_LICENSE_PUBLIC_KEYS', keys.publicKeyB64);
    const db = openDb(':memory:');
    const expiresAt = new Date(Date.now() - GRACE_PERIOD_MS - 1000).toISOString();
    saveLeaseToken(db, signLease(keys.privateKey, leasePayload({ expiresAt })));
    expect(getEntitlements(db)).toEqual(PERSONAL_TIER);
  });

  it('ignores a cached lease tampered with in the database', () => {
    vi.stubEnv('FLUXMAIL_LICENSE_PUBLIC_KEYS', keys.publicKeyB64);
    const db = openDb(':memory:');
    const [, signature] = signLease(keys.privateKey, leasePayload()).split('.');
    const forged = Buffer.from(JSON.stringify(leasePayload({ maxAccounts: 999 }))).toString('base64url');
    saveLeaseToken(db, `${forged}.${signature}`);
    expect(getEntitlements(db)).toEqual(PERSONAL_TIER);
  });

  it('clearLease removes the cached lease', () => {
    vi.stubEnv('FLUXMAIL_LICENSE_PUBLIC_KEYS', keys.publicKeyB64);
    const db = openDb(':memory:');
    saveLeaseToken(db, signLease(keys.privateKey, leasePayload()));
    clearLease(db);
    expect(readLeaseRow(db)).toBeUndefined();
    expect(getEntitlements(db)).toEqual(PERSONAL_TIER);
  });
});

describe('refreshLicense', () => {
  afterEach(() => vi.unstubAllEnvs());

  const licenseKey = `fluxmail_lic_${'cd'.repeat(20)}`;
  const dataDir = () => mkdtempSync(path.join(tmpdir(), 'fluxmail-license-'));

  it('stores the lease returned by the server', async () => {
    vi.stubEnv('FLUXMAIL_LICENSE_PUBLIC_KEYS', keys.publicKeyB64);
    const db = openDb(':memory:');
    const token = signLease(keys.privateKey, leasePayload({ maxAccounts: 5 }));
    const { fetchImpl } = fakeFetch(() => Response.json({ lease: token }));

    const result = await refreshLicense(db, {
      licenseKey,
      serverUrl: 'https://license.invalid',
      dataDir: dataDir(),
      fetchImpl,
    });
    expect(result.outcome).toBe('refreshed');
    expect(readLeaseRow(db)?.token).toBe(token);
    expect(getEntitlements(db).maxAccounts).toBe(5);
  });

  it('starts the cap reduction grace period when a new lease lowers the caps', async () => {
    vi.stubEnv('FLUXMAIL_LICENSE_PUBLIC_KEYS', keys.publicKeyB64);
    const db = openDb(':memory:');
    for (const email of ['a@x.com', 'b@x.com', 'c@x.com']) {
      db.insert(accounts)
        .values({ id: `acct_${email}`, provider: 'gmail', email, status: 'active', createdAt: Date.now() })
        .run();
    }
    const token = signLease(keys.privateKey, leasePayload({ plan: 'business', maxAccounts: 2 }));
    const { fetchImpl } = fakeFetch(() => Response.json({ lease: token }));

    await refreshLicense(db, { licenseKey, serverUrl: 'https://license.invalid', dataDir: dataDir(), fetchImpl });

    const state = checkLicenseState(db);
    expect(state.overQuota).toBe(true);
    expect(state.blocked).toBe(false);
    expect(state.capGraceUntil).toEqual(expect.any(String));
  });

  it('keeps the previous lease if recording the cap reduction fails', async () => {
    vi.stubEnv('FLUXMAIL_LICENSE_PUBLIC_KEYS', keys.publicKeyB64);
    const db = openDb(':memory:');
    const cached = signLease(keys.privateKey, leasePayload({ maxAccounts: 5 }));
    saveLeaseToken(db, cached);
    for (const email of ['a@x.com', 'b@x.com', 'c@x.com']) {
      db.insert(accounts)
        .values({ id: `acct_${email}`, provider: 'gmail', email, status: 'active', createdAt: Date.now() })
        .run();
    }
    (db as unknown as { $client: { exec(sql: string): void } }).$client.exec(
      'CREATE TRIGGER fail_cap_marker BEFORE INSERT ON instance_settings ' +
        "WHEN NEW.key = 'license_over_cap_since' " +
        "BEGIN SELECT RAISE(ABORT, 'marker write failed'); END;",
    );
    const lowered = signLease(keys.privateKey, leasePayload({ maxAccounts: 2 }));
    const { fetchImpl } = fakeFetch(() => Response.json({ lease: lowered }));

    await expect(
      refreshLicense(db, { licenseKey, serverUrl: 'https://license.invalid', dataDir: dataDir(), fetchImpl }),
    ).rejects.toThrow(/marker write failed/);
    expect(readLeaseRow(db)?.token).toBe(cached);
    expect(getEntitlements(db).maxAccounts).toBe(5);
  });

  it('keeps the cached lease when the license has gone inactive', async () => {
    vi.stubEnv('FLUXMAIL_LICENSE_PUBLIC_KEYS', keys.publicKeyB64);
    const db = openDb(':memory:');
    const cached = signLease(keys.privateKey, leasePayload());
    saveLeaseToken(db, cached);
    const { fetchImpl } = fakeFetch(() =>
      Response.json({ error: 'license_inactive', status: 'canceled' }, { status: 403 }),
    );

    const result = await refreshLicense(db, {
      licenseKey,
      serverUrl: 'https://license.invalid',
      dataDir: dataDir(),
      fetchImpl,
    });
    expect(result).toMatchObject({ outcome: 'inactive', cachedLeaseActive: true });
    expect(readLeaseRow(db)?.token).toBe(cached);
  });

  it('reports a license bound to another instance without touching the cache', async () => {
    vi.stubEnv('FLUXMAIL_LICENSE_PUBLIC_KEYS', keys.publicKeyB64);
    const db = openDb(':memory:');
    const cached = signLease(keys.privateKey, leasePayload());
    saveLeaseToken(db, cached);
    const { fetchImpl } = fakeFetch(() => Response.json({ error: 'license_in_use' }, { status: 409 }));

    const result = await refreshLicense(db, {
      licenseKey,
      serverUrl: 'https://license.invalid',
      dataDir: dataDir(),
      fetchImpl,
    });
    expect(result).toMatchObject({ outcome: 'in_use', cachedLeaseActive: true });
    expect((result as { message: string }).message).toMatch(/another Fluxmail instance/);
    expect(readLeaseRow(db)?.token).toBe(cached);
  });

  it('keeps the cached lease across an outage', async () => {
    vi.stubEnv('FLUXMAIL_LICENSE_PUBLIC_KEYS', keys.publicKeyB64);
    const db = openDb(':memory:');
    const cached = signLease(keys.privateKey, leasePayload());
    saveLeaseToken(db, cached);
    const network = (async () => {
      throw new Error('connect ECONNREFUSED');
    }) as unknown as typeof fetch;

    const result = await refreshLicense(db, {
      licenseKey,
      serverUrl: 'https://license.invalid',
      dataDir: dataDir(),
      fetchImpl: network,
    });
    expect(result).toMatchObject({ outcome: 'outage', cachedLeaseActive: true });
    expect(readLeaseRow(db)?.token).toBe(cached);
  });

  it('does not overwrite the cache with a lease it cannot verify', async () => {
    vi.stubEnv('FLUXMAIL_LICENSE_PUBLIC_KEYS', keys.publicKeyB64);
    const db = openDb(':memory:');
    const cached = signLease(keys.privateKey, leasePayload());
    saveLeaseToken(db, cached);
    const rogue = makeKeypair();
    const { fetchImpl } = fakeFetch(() =>
      Response.json({ lease: signLease(rogue.privateKey, leasePayload({ maxAccounts: 999 })) }),
    );

    const result = await refreshLicense(db, {
      licenseKey,
      serverUrl: 'https://license.invalid',
      dataDir: dataDir(),
      fetchImpl,
    });
    expect(result).toMatchObject({ outcome: 'bad_lease', cachedLeaseActive: true });
    expect(readLeaseRow(db)?.token).toBe(cached);
  });
});

describe('activateLicense', () => {
  const oldKey = `fluxmail_lic_${'ab'.repeat(20)}`;
  const newKey = `fluxmail_lic_${'cd'.repeat(20)}`;

  it('preserves the stored key when the replacement is rejected', async () => {
    const dir = mkdtempSync(path.join(tmpdir(), 'fluxmail-activation-'));
    const db = openDb(':memory:');
    const configuration = configurationFor(db, dir);
    configuration.setLicenseKey(oldKey);
    const { fetchImpl } = fakeFetch(() => Response.json({ error: 'license_not_found' }, { status: 404 }));

    const result = await activateLicense(db, configuration, {
      licenseKey: newKey,
      serverUrl: 'https://license.invalid',
      dataDir: dir,
      fetchImpl,
    });

    expect(result.outcome).toBe('not_found');
    expect(configuration.store.licenseKey()).toBe(oldKey);
  });
});

describe('LicenseController', () => {
  afterEach(() => vi.unstubAllEnvs());

  it('awaits an active refresh on stop without scheduling a queued replacement', async () => {
    vi.useFakeTimers();
    vi.stubEnv('FLUXMAIL_LICENSE_PUBLIC_KEYS', keys.publicKeyB64);
    const dir = mkdtempSync(path.join(tmpdir(), 'fluxmail-controller-shutdown-'));
    const db = openDb(':memory:');
    const token = signLease(keys.privateKey, leasePayload());
    let finish!: (response: Response) => void;
    const response = new Promise<Response>((resolve) => (finish = resolve));
    const { fetchImpl, calls } = fakeFetch(() => response);
    const configuration = configurationFor(db, dir);
    configuration.setLicenseKey(`fluxmail_lic_${'ef'.repeat(20)}`);
    const controller = new LicenseController({ db, config: configuration.config, configuration, fetchImpl });
    try {
      controller.start();
      controller.wake();
      const stopped = vi.fn();
      const stopping = controller.stop().then(stopped);
      await Promise.resolve();
      expect(stopped).not.toHaveBeenCalled();
      finish(Response.json({ lease: token }));
      await stopping;
      expect(readLeaseRow(db)?.token).toBe(token);
      expect(calls).toHaveLength(1);
      expect(vi.getTimerCount()).toBe(0);
    } finally {
      await controller.stop();
      (db as unknown as { $client: { close(): void } }).$client.close();
      vi.useRealTimers();
    }
  });

  it('notices a license stored through another local database connection', async () => {
    vi.useFakeTimers();
    vi.stubEnv('FLUXMAIL_LICENSE_PUBLIC_KEYS', keys.publicKeyB64);
    const dir = mkdtempSync(path.join(tmpdir(), 'fluxmail-controller-local-cli-'));
    const dbPath = path.join(dir, 'fluxmail.db');
    const runningDb = openDb(dbPath, { dataDir: dir });
    const localCliDb = openDb(dbPath, { dataDir: dir });
    const running = configurationFor(runningDb, dir);
    const localCli = configurationFor(localCliDb, dir);
    const token = signLease(keys.privateKey, leasePayload());
    const { fetchImpl, calls } = fakeFetch(() => Response.json({ lease: token }));
    const controller = new LicenseController({
      db: runningDb,
      config: running.config,
      configuration: running,
      fetchImpl,
    });
    try {
      controller.start();
      expect(calls).toHaveLength(0);

      localCli.setLicenseKey(`fluxmail_lic_${'ef'.repeat(20)}`);
      await vi.advanceTimersByTimeAsync(LICENSE_CONFIG_RECHECK_MS);

      expect(calls).toHaveLength(1);
      expect(readLeaseRow(runningDb)?.token).toBe(token);
    } finally {
      await controller.stop();
      (runningDb as unknown as { $client: { close(): void } }).$client.close();
      (localCliDb as unknown as { $client: { close(): void } }).$client.close();
      vi.useRealTimers();
    }
  });

  it('reloads a newly stored key when the running controller is woken', async () => {
    vi.stubEnv('FLUXMAIL_LICENSE_PUBLIC_KEYS', keys.publicKeyB64);
    const dir = mkdtempSync(path.join(tmpdir(), 'fluxmail-controller-'));
    const db = openDb(':memory:');
    const token = signLease(keys.privateKey, leasePayload());
    const { fetchImpl } = fakeFetch(() => Response.json({ lease: token }));
    const configuration = configurationFor(db, dir);
    const config = configuration.config;
    const controller = new LicenseController({ db, config, configuration, fetchImpl });
    controller.start();

    configuration.setLicenseKey(`fluxmail_lic_${'ef'.repeat(20)}`);
    controller.wake();
    await vi.waitFor(() => expect(readLeaseRow(db)?.token).toBe(token));
    await controller.stop();
  });

  it('refreshes a replacement key after an older refresh finishes', async () => {
    vi.stubEnv('FLUXMAIL_LICENSE_PUBLIC_KEYS', keys.publicKeyB64);
    const dir = mkdtempSync(path.join(tmpdir(), 'fluxmail-controller-race-'));
    const db = openDb(':memory:');
    const oldKey = `fluxmail_lic_${'12'.repeat(20)}`;
    const replacementKey = `fluxmail_lic_${'34'.repeat(20)}`;
    const oldToken = signLease(keys.privateKey, leasePayload({ licenseId: 'old-license', maxAccounts: 4 }));
    const replacementToken = signLease(
      keys.privateKey,
      leasePayload({ licenseId: 'replacement-license', maxAccounts: 20 }),
    );
    let finishOldRefresh!: () => void;
    const oldRefresh = new Promise<Response>((resolve) => {
      finishOldRefresh = () => resolve(Response.json({ lease: oldToken }));
    });
    const { fetchImpl, calls } = fakeFetch(() =>
      calls.length === 1 ? oldRefresh : Response.json({ lease: replacementToken }),
    );
    const configuration = configurationFor(db, dir);
    configuration.setLicenseKey(oldKey);
    const config = configuration.config;
    const controller = new LicenseController({ db, config, configuration, fetchImpl });
    controller.start();
    await vi.waitFor(() => expect(calls).toHaveLength(1));

    configuration.setLicenseKey(replacementKey);
    controller.wake();
    finishOldRefresh();

    await vi.waitFor(() => expect(calls).toHaveLength(2));
    await vi.waitFor(() => expect(readLeaseRow(db)?.token).toBe(replacementToken));
    expect(calls.map((call) => (call.body as { licenseKey: string }).licenseKey)).toEqual([oldKey, replacementKey]);
    await controller.stop();
  });
});

describe('loadInstanceId', () => {
  it('generates once and stays stable across calls', () => {
    const dir = mkdtempSync(path.join(tmpdir(), 'fluxmail-instance-'));
    const first = loadInstanceId(dir);
    expect(first).toMatch(/^[0-9a-f]{32}$/);
    expect(loadInstanceId(dir)).toBe(first);
    expect(readFileSync(path.join(dir, 'instance.id'), 'utf8').trim()).toBe(first);
  });
});
