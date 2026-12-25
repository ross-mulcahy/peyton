export function createPicker() {
  let profiles = [], choice = null;
  const value = () => profiles === null ? null : choice;
  return {
    value,
    update(next) {
      profiles = next;
      if (profiles && !profiles.includes(choice)) choice = profiles[0] ?? null;
      return value();
    },
    select(name) {
      if (profiles?.includes(name)) choice = name;
      return value();
    }
  };
}
