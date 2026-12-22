import type { Client } from "discord.js";

import { bindDiscordCalendarCommands, createCalendarSlashCommand } from "./discord.js";
import { type CalendarService, createCalendarService } from "./service.js";

export type RegisterOptions = {
  onReady?: (service: CalendarService) => void;
  service?: CalendarService;
};

export async function registerIcalCalendar(
  client: Client,
  options: RegisterOptions = {},
): Promise<CalendarService> {
  const service = options.service ?? (await createCalendarService());
  const command = createCalendarSlashCommand();
  bindDiscordCalendarCommands(client, service, command).bind();

  const onReady = options.onReady;
  if (onReady) {
    client.once("ready", () => {
      onReady(service);
    });
  }

  return service;
}

export * from "./config.js";
export * from "./discord.js";
export * from "./feed/fetcher.js";
export * from "./feed/parser.js";
export * from "./format.js";
export * from "./logger.js";
export * from "./service.js";
export * from "./types.js";
