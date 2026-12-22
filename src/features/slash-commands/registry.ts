import { announceCommand } from "../announce/command.js";
import { anonCommand } from "./anon.js";
import { helpCommand } from "./help.js";
import { pingCommand } from "./ping.js";
import { privacyCommand } from "./privacy.js";
import type { SlashCommandDefinition, SlashCommandRegistry } from "./types.js";

export type { SlashCommandRegistry } from "./types.js";

// The order is intentional — `help` renders the registry list, so we keep the
// seed list stable and explicit here.
const defaultDefinitions: SlashCommandDefinition[] = [
  pingCommand,
  helpCommand,
  privacyCommand,
  anonCommand,
  announceCommand,
];

export function createSlashCommandRegistry(
  definitions: SlashCommandDefinition[] = defaultDefinitions,
): SlashCommandRegistry {
  const byName = new Map(definitions.map((definition) => [definition.name, definition]));

  return {
    definitions: [...definitions],
    find: (name: string) => byName.get(name),
  };
}
