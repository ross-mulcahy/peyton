export function createPicker() {
  let profiles = [], choice = null;
  return {
    value: () => choice,
    update(next) {
      profiles = next ?? [];
      if (!profiles.includes(choice)) choice = profiles[0] ?? null;
      return choice;
    },
    select(name) {
      if (profiles.includes(name)) choice = name;
      return choice;
    }
  };
}
