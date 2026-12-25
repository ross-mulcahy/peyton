const pending = new WeakMap();

export function inventory(store) {
  return {
    save(expectedRevision, count) {
      const previous = pending.get(store) ?? Promise.resolve();
      const result = previous.then(async () => {
        const current = await store.read();
        if (current.revision !== expectedRevision) return false;
        await store.write({ revision: current.revision + 1, count });
        return true;
      });
      // Keep errors on the caller's promise while unblocking the next operation.
      pending.set(store, result.then(() => {}, () => {}));
      return result;
    }
  };
}
