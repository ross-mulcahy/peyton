export function recover(local, server) {
  if (local.revision === server.revision) return local;
  return { ...server, drafts: {}, validation: {}, storageError: null };
}
