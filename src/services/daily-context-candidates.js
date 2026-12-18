// Keep the verified task page available without enlarging the sealed context.
const verifiedTasks = new WeakMap();

export function registerDailyContextCandidates(context, pages) {
  verifiedTasks.set(context, pages.tasks ?? []);
}

export function dailyContextTaskCandidates(context) {
  return verifiedTasks.get(context) ?? context.tasks ?? [];
}
