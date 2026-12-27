/**
 * Canonical slash-command eligibility rules and reserved command names shared
 * between the Paseo Engineers client runtime and the `paseo-engineers` CLI.
 */

export const VALID_SLASH_COMMAND_NAME = /^[a-z][a-z0-9-]*$/;

export const RESERVED_SLASH_COMMANDS = new Set([
  "engineer",
  "engineers",
  "guild",
  "team",
  "help",
  "clear",
  "compact",
  "new",
  "model",
  "mode",
  "status",
  "exit",
  "quit",
  "reset",
  "plan",
  "review",
  "diff",
  "init",
  "config",
  "settings",
  "cost",
  "usage",
  "memory",
  "permissions",
  "resume",
  "rename",
  "fork",
  "stop",
  "cancel",
  "dream",
  "learn",
]);

/** Convert an Engineer or guild slug into its Paseo slash command name, or null if ineligible. */
export function toSlashCommandName(raw) {
  const candidate = String(raw ?? "").toLowerCase().replace(/_/g, "-");
  return VALID_SLASH_COMMAND_NAME.test(candidate) ? candidate : null;
}
