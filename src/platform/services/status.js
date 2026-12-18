export function normalizeServiceResult(result = {}) {
  const registered = Boolean(result.registered);
  const enabled = Boolean(result.enabled);
  const active = Boolean(result.active);
  const healthy = result.healthy === undefined
    ? Boolean(result.ok && registered && enabled && active)
    : Boolean(result.healthy);
  return { ...result, registered, enabled, active, healthy };
}
