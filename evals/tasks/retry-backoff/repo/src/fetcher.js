// load() returns a promise. It sometimes rejects with { transient: true } on a temporary failure.
export async function fetchOnce(load) {
  return load();
}
