export function createEditor() {
  let draft;
  return {
    open(label) {
      draft = {label, error: '', busy: false};
      return true;
    },
    read: () => ({...draft}),
    async submit(write) {
      const current = draft;
      current.busy = true;
      try {
        await write(current.label);
        return true;
      } catch (error) {
        current.error = error.message;
        return false;
      } finally {
        current.busy = false;
      }
    }
  };
}
