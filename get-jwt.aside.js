// Prints a fresh Morse session JWT (valid 15 minutes) from a browser profile signed in to trymorse.ai.
// Run with Aside, passing this file on stdin: aside repl --account u0 --profile <profile-id> < get-jwt.aside.js
// The token is printed on a line starting with "JWT:".
const tab = (await listBrowserTabs()).find((t) => t.url.startsWith('https://trymorse.ai/'));
if (!tab) throw new Error('open https://trymorse.ai/chat in this browser profile and sign in first');
const page = await attachBrowserTab(tab.targetId);
const { status, token } = await page.evaluate(async () => {
  const res = await fetch('https://backend.trymorse.ai/auth/token', { credentials: 'include' });
  return { status: res.status, token: res.ok ? (await res.json()).token : undefined };
});
if (!token) throw new Error(`/auth/token returned HTTP ${status}; sign in to trymorse.ai in this profile`);
console.log('JWT:' + token);
