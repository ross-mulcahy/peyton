// Environment for child processes that run model-driven or project-owned code
// (Codex workers, test commands). Credentials in Peyton's own environment never
// pass through, whatever Codex or the test tool would filter on its own.
const CREDENTIAL_NAME = /(?:KEY|TOKEN|SECRET|PASSWORD|PASSPHRASE|CREDENTIALS?|AUTH)$/i;
const CREDENTIAL_PREFIX = /^(?:GIT_|SSH_|DYLD_|AWS_|GH_|GITHUB_|NPM_CONFIG_|CONTEXT7_|DEEPSEEK_|OPENAI_|ANTHROPIC_)/i;

export function withoutCredentials(env = process.env, extra = {}) {
  const result = { ...env, ...extra };
  for (const key of Object.keys(result))
    if (CREDENTIAL_NAME.test(key) || CREDENTIAL_PREFIX.test(key)) delete result[key];
  return result;
}
