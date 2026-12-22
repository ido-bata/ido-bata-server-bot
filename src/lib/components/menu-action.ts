import { type Client, Events } from "discord.js";
import type {
  APIInteractionGuildMember,
  APIInteractionResponseCallbackData,
  APIMessage,
  APIUser,
} from "discord-api-types/v10";
import {
  InteractionResponseType,
  InteractionType,
  MessageFlags,
  Routes,
} from "discord-api-types/v10";

import { MENU_ACTION_ITEM_COMPONENT_TYPE } from "./constants.js";

/**
 * Menu Action Item (component_type 26) interaction boundary.
 *
 * discord.js 14.28.x routes `INTERACTION_CREATE` packets through
 * `InteractionCreate`, which only knows buttons and select menus — a
 * `component_type: 26` packet is dropped before `interactionCreate`
 * fires. This module re-implements the narrow slice of that pipeline we
 * need: it watches `Events.Raw`, filters exactly the packets discord.js
 * cannot represent, and exposes a small reply surface backed by
 * `client.rest` against the official interaction-callback and
 * interaction-webhook routes. No custom gateway, no SDK fork.
 */

export type MenuActionItemGatewayData = {
  component_type: number;
  custom_id?: string;
  id?: number;
};

export type MenuActionItemInteractionData = {
  id: string;
  application_id: string;
  type: number;
  token: string;
  version: number;
  channel_id?: string;
  guild_id?: string;
  channel?: unknown;
  guild?: unknown;
  member?: APIInteractionGuildMember;
  user?: APIUser;
  message?: APIMessage;
  app_permissions?: string;
  data?: MenuActionItemGatewayData;
};

export type MenuActionItemGatewayPacket = {
  t?: string;
  d?: MenuActionItemInteractionData;
};

export type MenuActionItemReplyOptions = {
  content?: string;
  /** V2 message components (plain API JSON from `builders.ts` or discord.js builders' `toJSON()`). */
  components?: unknown[];
  embeds?: unknown[];
  /** Raw API flags — combine `MessageFlags.Ephemeral` / `COMPONENTS_V2_FLAG` as needed. */
  flags?: number;
  allowed_mentions?: Record<string, unknown>;
};

export type MenuActionItemHandler = (
  interaction: MenuActionItemInteraction,
) => Promise<void> | void;

type RestClient = Pick<Client, "rest">;

/**
 * Minimal repliable surface for a Menu Action Item interaction. Mirrors
 * the subset of discord.js interaction methods our features need; every
 * method performs exactly one Discord API call.
 */
export class MenuActionItemInteraction {
  readonly client: RestClient;
  readonly id: string;
  readonly token: string;
  readonly applicationId: string;
  readonly version: number;
  readonly channelId?: string;
  readonly guildId?: string;
  readonly member?: APIInteractionGuildMember;
  readonly user?: APIUser;
  readonly message?: APIMessage;
  readonly appPermissions?: string;
  /** The `id` field of the clicked component inside the message. */
  readonly componentId?: number;
  readonly customId: string;

  replied = false;
  deferred = false;
  ephemeral: boolean | null = null;

  constructor(client: RestClient, data: MenuActionItemInteractionData) {
    this.client = client;
    this.id = data.id;
    this.token = data.token;
    this.applicationId = data.application_id;
    this.version = data.version;
    this.channelId = data.channel_id;
    this.guildId = data.guild_id;
    this.member = data.member;
    this.user = data.user ?? data.member?.user;
    this.message = data.message;
    this.appPermissions = data.app_permissions;
    this.componentId = data.data?.id;
    this.customId = data.data?.custom_id ?? "";
  }

  /** User id of the member/user who triggered the interaction. */
  get userId(): string | undefined {
    return this.user?.id;
  }

  isRepliable(): boolean {
    return !this.replied && !this.deferred;
  }

  #callback(type: InteractionResponseType, data?: APIInteractionResponseCallbackData) {
    return this.client.rest.post(Routes.interactionCallback(this.id, this.token), {
      auth: false,
      body: { type, data },
    });
  }

  async reply(options: MenuActionItemReplyOptions = {}): Promise<unknown> {
    this.replied = true;
    this.ephemeral =
      (options.flags ?? 0) !== 0 && ((options.flags ?? 0) & MessageFlags.Ephemeral) !== 0;
    return this.#callback(InteractionResponseType.ChannelMessageWithSource, {
      ...options,
      flags: options.flags,
    } as APIInteractionResponseCallbackData);
  }

  async update(options: MenuActionItemReplyOptions = {}): Promise<unknown> {
    this.replied = true;
    return this.#callback(InteractionResponseType.UpdateMessage, {
      ...options,
    } as APIInteractionResponseCallbackData);
  }

  async deferReply(options: { ephemeral?: boolean } = {}): Promise<unknown> {
    this.deferred = true;
    this.ephemeral = options.ephemeral ?? false;
    const flags = options.ephemeral ? MessageFlags.Ephemeral : undefined;
    return this.#callback(InteractionResponseType.DeferredChannelMessageWithSource, {
      ...(flags !== undefined ? { flags } : {}),
    } as APIInteractionResponseCallbackData);
  }

  async deferUpdate(): Promise<unknown> {
    this.deferred = true;
    return this.#callback(InteractionResponseType.DeferredMessageUpdate);
  }

  /** Sends an additional message through the interaction webhook. */
  async followUp(options: MenuActionItemReplyOptions = {}): Promise<unknown> {
    return this.client.rest.post(Routes.webhook(this.applicationId, this.token), {
      auth: false,
      body: options,
    });
  }

  /** Edits the original interaction response (`@original`). */
  async editReply(options: MenuActionItemReplyOptions = {}): Promise<unknown> {
    return this.client.rest.patch(
      Routes.webhookMessage(this.applicationId, this.token, "@original"),
      { auth: false, body: options },
    );
  }

  async fetchReply(): Promise<unknown> {
    return this.client.rest.get(
      Routes.webhookMessage(this.applicationId, this.token, "@original"),
      { auth: false },
    );
  }

  async deleteReply(): Promise<unknown> {
    return this.client.rest.delete(
      Routes.webhookMessage(this.applicationId, this.token, "@original"),
      { auth: false },
    );
  }
}

export type MenuActionItemDispatcher = {
  /** Register the handler that owns `customId` values with this prefix. */
  register: (customIdPrefix: string, handler: MenuActionItemHandler) => void;
  /** Dispatch a raw gateway packet. Returns true when a handler ran. */
  handlePacket: (packet: MenuActionItemGatewayPacket) => Promise<boolean>;
};

export type MenuActionItemDispatcherOptions = {
  onError?: (error: unknown, interaction: MenuActionItemInteraction) => void;
};

/**
 * Routes `component_type: 26` interaction packets to the registered
 * prefix owner. Packets for unknown `custom_id`s are ignored without a
 * response — the same contract the slash-command dispatcher uses for
 * buttons it does not own.
 */
export function createMenuActionItemDispatcher(
  client: RestClient,
  options: MenuActionItemDispatcherOptions = {},
): MenuActionItemDispatcher {
  const routes: { prefix: string; handler: MenuActionItemHandler }[] = [];

  return {
    register(customIdPrefix, handler) {
      routes.push({ prefix: customIdPrefix, handler });
    },

    async handlePacket(packet) {
      if (packet?.t !== "INTERACTION_CREATE") return false;
      const data = packet.d;
      if (data?.type !== InteractionType.MessageComponent) return false;
      if (data.data?.component_type !== MENU_ACTION_ITEM_COMPONENT_TYPE) return false;
      const customId = data.data.custom_id;
      if (typeof customId !== "string" || customId.length === 0) return false;

      const route = routes.find((entry) => customId.startsWith(entry.prefix));
      if (!route) return false;

      const interaction = new MenuActionItemInteraction(client, data);
      try {
        await route.handler(interaction);
      } catch (error) {
        options.onError?.(error, interaction);
      }
      return true;
    },
  };
}

const dispatchers = new WeakMap<Client, MenuActionItemDispatcher>();

/**
 * Returns the shared Menu Action Item dispatcher for a client, wiring the
 * `Events.Raw` listener on first use. Composition calls this once during
 * startup; feature modules call it again to register their `custom_id`
 * prefixes — every caller sees the same route table.
 */
export function menuActionItemDispatcher(
  client: Client,
  options: MenuActionItemDispatcherOptions = {},
): MenuActionItemDispatcher {
  const existing = dispatchers.get(client);
  if (existing) return existing;
  const dispatcher = createMenuActionItemDispatcher(client, options);
  client.on(Events.Raw, (packet: MenuActionItemGatewayPacket) => {
    void dispatcher.handlePacket(packet);
  });
  dispatchers.set(client, dispatcher);
  return dispatcher;
}
