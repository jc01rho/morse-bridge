import { describe, expect, test } from 'bun:test';
import { jwtExpMs, makeTokens, pickToken, runRefreshCommand } from './token.mjs';

const jwt = (claims) =>
  `eyJhbGciOiJFZERTQSJ9.${Buffer.from(JSON.stringify(claims)).toString('base64url')}.sig`;

describe('jwtExpMs', () => {
  test('reads exp as milliseconds', () => {
    expect(jwtExpMs(jwt({ exp: 1000 }))).toBe(1_000_000);
  });

  test('returns null without a usable payload', () => {
    expect(jwtExpMs('')).toBeNull();
    expect(jwtExpMs('a.b.c')).toBeNull();
    expect(jwtExpMs(jwt({}))).toBeNull();
  });
});

describe('pickToken', () => {
  test('takes the last marked token and ignores progress lines', () => {
    expect(pickToken('opening tab\nJWT:eyJaaa.bbb.ccc\n[ok | 9ms]')).toBe('eyJaaa.bbb.ccc');
    expect(pickToken('JWT:eyJold.aa.bb\nJWT:eyJnew.aa.bb')).toBe('eyJnew.aa.bb');
  });

  test('falls back to a bare token', () => {
    expect(pickToken('eyJhbGciOiJIUzI1NiJ9.eyJleHAiOjF9.sig')).toBe('eyJhbGciOiJIUzI1NiJ9.eyJleHAiOjF9.sig');
  });

  test('returns null when nothing looks like a token', () => {
    expect(pickToken('login required')).toBeNull();
    expect(pickToken('')).toBeNull();
  });
});

describe('runRefreshCommand', () => {
  test('returns the printed token', async () => {
    expect(await runRefreshCommand('echo noise; echo JWT:eyJx.y.z')).toBe('eyJx.y.z');
  });

  test('reports the exit code and output when no token is printed', async () => {
    await expect(runRefreshCommand('echo "sign in first" >&2; exit 3')).rejects.toThrow(/exit 3.*sign in first/s);
  });

  test('rejects a token printed by a failing command', async () => {
    await expect(runRefreshCommand('echo JWT:eyJx.y.z; exit 1')).rejects.toThrow(/exit 1/s);
  });

  test('kills a renewal that outlives the timeout', async () => {
    await expect(runRefreshCommand('sleep 30; echo JWT:eyJx.y.z', 150)).rejects.toThrow(/timed out/);
  });
});

describe('makeTokens', () => {
  const now = () => 1_000_000;

  test('keeps a token that is still valid', async () => {
    let calls = 0;
    const tokens = makeTokens({ initial: jwt({ exp: 2000 }), refresh: async () => (calls++, 'x'), now });
    expect(await tokens.cached()).toBe(jwt({ exp: 2000 }));
    expect(calls).toBe(0);
  });

  test('renews a token inside the skew window', async () => {
    const fresh = jwt({ exp: 1060 });
    const tokens = makeTokens({ initial: jwt({ exp: 1030 }), refresh: async () => fresh, now });
    expect(await tokens.cached()).toBe(fresh);
    expect(tokens.peek()).toBe(fresh);
  });

  test('renews a token with no readable expiry', async () => {
    const tokens = makeTokens({ initial: 'opaque', refresh: async () => 'new', now });
    expect(await tokens.cached()).toBe('new');
  });

  test('shares one renewal between concurrent callers', async () => {
    let calls = 0;
    const tokens = makeTokens({
      initial: jwt({ exp: 1030 }),
      refresh: async () => {
        calls += 1;
        return jwt({ exp: 2000 });
      },
      now,
    });
    await Promise.all([tokens.cached(), tokens.cached(), tokens.fresh()]);
    expect(calls).toBe(1);
  });

  test('answers 401s from in-flight requests with the token it just renewed', async () => {
    let calls = 0;
    const tokens = makeTokens({
      initial: jwt({ exp: 1030 }),
      refresh: async () => (calls++, 'new'),
      now,
      cooldownMs: 5_000,
    });
    await tokens.fresh();
    expect(await tokens.fresh()).toBe('new');
    expect(calls).toBe(1);
  });

  test('renews again once the cooldown has passed', async () => {
    let clock = 1_000_000;
    let calls = 0;
    const tokens = makeTokens({
      initial: jwt({ exp: 1030 }),
      refresh: async () => (calls++, 'new' + calls),
      now: () => clock,
      cooldownMs: 5_000,
    });
    await tokens.fresh();
    clock += 5_000;
    expect(await tokens.fresh()).toBe('new2');
    expect(calls).toBe(2);
  });

  test('fresh renews even while the current token is valid', async () => {
    const tokens = makeTokens({ initial: jwt({ exp: 2000 }), refresh: async () => 'new', now });
    expect(await tokens.fresh()).toBe('new');
  });

  test('allows another attempt after a failed renewal', async () => {
    let calls = 0;
    const tokens = makeTokens({
      initial: jwt({ exp: 1030 }),
      refresh: async () => {
        calls += 1;
        if (calls === 1) throw new Error('aside down');
        return 'new';
      },
      now,
    });
    await expect(tokens.cached()).rejects.toThrow('aside down');
    expect(await tokens.cached()).toBe('new');
  });

  test('a renewal that throws synchronously does not stick', async () => {
    let calls = 0;
    const tokens = makeTokens({
      initial: jwt({ exp: 1030 }),
      refresh: () => {
        calls += 1;
        if (calls === 1) throw new Error('sync boom');
        return 'new';
      },
      now,
    });
    await expect(tokens.cached()).rejects.toThrow('sync boom');
    expect(await tokens.cached()).toBe('new');
  });

  test('without a refresh command cached keeps the token and fresh asks the transport to log in', async () => {
    const tokens = makeTokens({ initial: 'only', now });
    expect(await tokens.cached()).toBe('only');
    expect(await tokens.fresh()).toBeNull();
  });
});
