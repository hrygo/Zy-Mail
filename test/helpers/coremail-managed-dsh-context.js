/** Minimal DSH scope and registries for transport tests. Native DSH is probed separately. */
export function managedHostContext(owner, { failSkill = false } = {}) {
  const slots = new Map();
  const profile = { name: owner.profile_id };
  const register = key => value => {
    slots.set(key, value);
    return () => { if (slots.get(key) === value) slots.delete(key); };
  };
  const effects = [];
  const agent = {
    session: { header: { id: owner.session_id } },
    ctx: { plugin(plugin) {
      let error;
      try {
        plugin.apply({
          tools: { register: tool => register(tool.name)(tool) },
          skills: { register(skill) {
            if (failSkill) throw new Error("fixture partial mount failure");
            return register("skill")(skill);
          } },
          effect: fn => effects.push(fn()),
        });
      } catch (failure) { error = failure; }
      return { error, async await() {}, async dispose() { for (const effect of effects.splice(0).reverse()) await effect(); } };
    } },
  };
  let current = agent;
  const services = {
    agents: { get: id => id === owner.session_id ? current : undefined }, profileContext: profile,
    webServer: { register: register("route") },
    connection: { requestRejection: ({ headers }) => headers["x-test-connection"] === "ok" ? undefined : 401 },
  };
  const context = {
    get: key => services[key],
    provide: (key, value) => register(key)(value),
    effect: () => {},
    inject(keys, install) { if (keys.every(key => services[key])) install(context); },
  };
  return { context, slots, agent, execution: { agent }, profile, replace: () => { current = { ...agent }; } };
}
