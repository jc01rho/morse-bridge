// Holds the Morse session JWT and renews it before it expires.
//
// The JWT lives 15 minutes. A long run (a probe loop, a resident server) would
// otherwise die at the first expiry, so the token is renewed from a logged-in
// browser profile through a shell command that prints "JWT:<token>".
//
// The transport calls `refresh()` itself when the server answers 401, so a
// token that expires mid-request is replaced and the request retried.
//
// Env: TM_REFRESH_CMD=<shell command>      renews the token; prints JWT:<token> on stdout.
//      TM_REFRESH_SKEW_MS=<ms>             renew this long before expiry (default 60000).
//      TM_REFRESH_TIMEOUT_MS=<ms>          limit for one renewal (default 60000).
//      TM_REFRESH_COOLDOWN_MS=<ms>         after a renewal, ignore 401s this long (default 5000).

export const DEFAULT_SKEW_MS = 60_000;
export const DEFAULT_TIMEOUT_MS = 60_000;
export const DEFAULT_COOLDOWN_MS = 5_000;

// Milliseconds since the epoch at which the token expires, or null when the
// payload has no usable exp.
export function jwtExpMs(token) {
  const payload = token?.split('.')[1];
  if (!payload) return null;
  let claims;
  try {
    claims = JSON.parse(Buffer.from(payload, 'base64url').toString('utf8'));
  } catch {
    return null;
  }
  return typeof claims?.exp === 'number' ? claims.exp * 1000 : null;
}

// Pulls the token out of the refresh command's output: the value after the last
// "JWT:" marker, else the last bare JWT-looking line. Aside prints progress
// lines around it, so the whole output is scanned.
export function pickToken(output) {
  const text = String(output ?? '');
  const marked = [...text.matchAll(/JWT:(eyJ[A-Za-z0-9._-]+)/g)];
  if (marked.length) return marked.at(-1)[1];
  const bare = [...text.matchAll(/(?<![A-Za-z0-9._-])(eyJ[A-Za-z0-9._-]{20,})/g)];
  return bare.length ? bare.at(-1)[1] : null;
}

// Runs the refresh command and returns the token it prints. A renewal that
// outlives the timeout is killed and reported: a resident server must not hang
// on a browser profile that stopped answering. The kill races the pipe reads,
// because a killed shell can leave them open.
export async function runRefreshCommand(command, timeoutMs = DEFAULT_TIMEOUT_MS) {
  const proc = Bun.spawn(['sh', '-c', command], { stdout: 'pipe', stderr: 'pipe' });

  const collected = (async () => {
    const [out, err, code] = await Promise.all([
      new Response(proc.stdout).text(),
      new Response(proc.stderr).text(),
      proc.exited,
    ]);
    if (code !== 0) {
      const detail = (err.trim() || out.trim() || 'no output').slice(-400);
      throw new Error(`token refresh failed (exit ${code}): ${detail}`);
    }
    const token = pickToken(out);
    if (!token) {
      const detail = (err.trim() || out.trim() || 'no output').slice(-400);
      throw new Error(`token refresh printed no JWT: ${detail}`);
    }
    return token;
  })();
  collected.catch(() => {});

  let timer;
  const timeout = new Promise((_, reject) => {
    timer = setTimeout(() => {
      proc.kill('SIGKILL', true);
      reject(new Error(`token refresh timed out after ${timeoutMs}ms`));
    }, timeoutMs);
  });
  try {
    return await Promise.race([collected, timeout]);
  } finally {
    clearTimeout(timer);
  }
}

// `initial` is the token from the environment; `refresh` renews it. `now` and
// `refresh` are injectable for tests.
export function makeTokens({
  initial,
  refresh,
  now = Date.now,
  skewMs = DEFAULT_SKEW_MS,
  cooldownMs = DEFAULT_COOLDOWN_MS,
}) {
  let current = initial ?? null;
  let renewedAt = -Infinity;
  let pending = null;

  const expiresSoon = () => {
    const exp = jwtExpMs(current);
    return exp === null || exp - now() <= skewMs;
  };

  // Concurrent callers share one renewal, so a burst of 401s drives the browser
  // profile once. Right after a renewal the token is new, so 401s from requests
  // already in flight are answered with it instead of renewing again.
  const fresh = () => {
    if (!refresh) return Promise.resolve(null);
    if (cooldownMs > 0 && now() - renewedAt < cooldownMs) return Promise.resolve(current);
    if (pending) return pending;
    const clear = () => {
      if (pending === attempt) pending = null;
    };
    const attempt = (async () => {
      const token = await refresh();
      if (token) {
        current = token;
        renewedAt = now();
      }
      return current;
    })();
    pending = attempt;
    attempt.then(
      () => clear(),
      () => clear(),
    );
    return pending;
  };

  const cached = async () => {
    if (current && !expiresSoon()) return current;
    if (!refresh) return current;
    return fresh();
  };

  return { cached, fresh, peek: () => current };
}
