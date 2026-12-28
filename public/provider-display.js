// Display hints only. The server registry enforces permissions, costs and file access.
const providers = {
  codex: { label: 'Codex', localFiles: true, reasoningEffort: true },
  deepseek: { label: 'DeepSeek', metered: true, textOnly: true },
  openrouter: { label: 'OpenRouter', metered: true, localFiles: true, reasoningEffort: true },
  anthropic: { label: 'Anthropic', metered: true, localFiles: true, toolLoop: true },
  local: { label: 'Local tests · no AI' }
};
export const providerDisplay = id => (Object.hasOwn(providers, id) ? providers[id] : {});
export const providerName = id => providerDisplay(id).label ?? 'Unassigned';
