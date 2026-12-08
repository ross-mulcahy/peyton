// One list of path segments that Peyton never captures, serves, fingerprints or
// treats as project source: credentials, keys, VCS metadata and agent config.
const SENSITIVE_SEGMENT =
  /^(?:\.git|\.ssh|\.aws|\.gnupg|\.codex|\.agents|\.env(?:\..*)?|connections\.private\.json)$|\.(?:pem|p12|pfx|key)$/i;

// Returns true when any segment of a relative path is sensitive. `extra` adds
// caller-specific segments, such as node_modules for test source manifests.
export function isSensitivePath(path, { extra = null } = {}) {
  return String(path)
    .split(/[\\/]/)
    .some(part => SENSITIVE_SEGMENT.test(part) || Boolean(extra?.test(part)));
}
