export function createLoginSignalController({
  closeContext = async (context) => context.close().catch(() => {}),
} = {}) {
  let context = null;
  let interrupted = false;
  let closed = false;

  const closeActive = async () => {
    if (!context || closed) return;
    closed = true;
    await closeContext(context);
  };

  return {
    get interrupted() { return interrupted; },
    async attachContext(nextContext) {
      context = nextContext;
      if (interrupted) await closeActive();
    },
    async handleSignal() {
      interrupted = true;
      await closeActive();
    },
  };
}
