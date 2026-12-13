// The account's plan decides which tools and prompt lines the app offers in a chat.
// Only known kinds are accepted (the catalog's free/pro/max); anything else is an error, so a
// shape change upstream fails loudly instead of silently sending the Pro variant.
const KNOWN_PLAN_KINDS = new Set(['free', 'pro', 'max']);

export function planKindOf(account) {
  const kind = account?.plan?.kind;
  if (typeof kind !== 'string' || !KNOWN_PLAN_KINDS.has(kind)) {
    throw new Error(`account response has an unknown plan kind: ${JSON.stringify(kind)}`);
  }
  return kind;
}

export function isPaidPlan(kind) {
  return kind === 'pro' || kind === 'max';
}

// Finds a model's display label in the public catalog. Exact id wins; a provider/index suffix
// is used only when it is unique. The uncensored public id ends in "-abliterated".
export function findModelLabel(data, id) {
  if (!Array.isArray(data)) return undefined;
  const items = data.filter((m) => m && typeof m.id === 'string' && typeof m.label === 'string' && m.label.length > 0);
  const exact = items.find((m) => m.id === id);
  if (exact) return exact.label;
  const suffix = id.replace('-uncensored', '-abliterated');
  const bySuffix = items.filter((m) => m.id.endsWith(`/${id}`) || m.id.endsWith(`/${suffix}`));
  return bySuffix.length === 1 ? bySuffix[0].label : undefined;
}

export function modelLabelOrFallback(data, id) {
  return findModelLabel(data, id) ?? id;
}
