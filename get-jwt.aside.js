// Prints a fresh Morse session JWT (valid 15 minutes) from a browser profile signed in to trymorse.ai.
// Opens the chat tab when the profile has none, so a scheduled renewal works without one open.
// Run with Aside, passing this file on stdin: aside repl --profile <profile-id> < get-jwt.aside.js
// The token is printed on a line starting with "JWT:".
const tab = (await listBrowserTabs()).find((t) => t.url.startsWith('https://trymorse.ai/'));
const page = tab ? await attachBrowserTab(tab.targetId) : await openTab('https://trymorse.ai/chat');

// A fresh tab needs its own page load before the authenticated fetch can run, so
// wait for the origin instead of guessing a fixed delay.
const ready = async () => {
  for (let waited = 0; waited < 20_000; waited += 250) {
    const origin = await page.evaluate(() => location.origin).catch(() => 'about:blank');
    if (origin === 'https://trymorse.ai') return true;
    await sleep(250);
  }
  return false;
};
if (!tab && !(await ready())) throw new Error('trymorse.ai did not finish loading in 20s');

const { status, token } = await page.evaluate(async () => {
  const res = await fetch('https://backend.trymorse.ai/auth/token', { credentials: 'include' });
  return { status: res.status, token: res.ok ? (await res.json()).token : undefined };
});
if (!token) throw new Error(`/auth/token returned HTTP ${status}; sign in to trymorse.ai in this profile`);
console.log('JWT:' + token);
