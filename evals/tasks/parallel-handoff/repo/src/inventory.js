export function inventory(store) {
  return {
    async save(expectedRevision, count) {
      const current = await store.read();
      if (current.revision !== expectedRevision) return false;
      await store.write({ revision: current.revision + 1, count });
      return true;
    }
  };
}
