// The account's plan decides which tools and prompt lines the app offers in a chat.
// Only an explicitly paid kind counts as paid; missing or unknown kinds are an error, so a
// shape change upstream fails loudly instead of silently sending the Pro variant.
export function planKindOf(account) {
  const kind = account?.plan?.kind;
  if (typeof kind !== 'string' || kind.length === 0) throw new Error('account response has no plan kind');
  return kind;
}

export function isPaidPlan(kind) {
  return kind !== 'free';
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
