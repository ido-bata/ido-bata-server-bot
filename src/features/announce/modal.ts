import { type APITextInputComponent, ComponentType, TextInputStyle } from "discord-api-types/v10";

import { colorPickerComponent, labelComponent } from "../../lib/components/builders.js";
import { ANNOUNCE_BODY_MAX, ANNOUNCE_TITLE_MAX } from "./card.js";

export const ANNOUNCE_MODAL_ID = "announce:modal";
export const ANNOUNCE_FIELD_TITLE = "announce:title";
export const ANNOUNCE_FIELD_BODY = "announce:body";
export const ANNOUNCE_FIELD_COLOR = "announce:accent-color";

export const ANNOUNCE_BUTTON_PREFIX = "announce:";
export const announceConfirmId = (draftId: string) => `announce:confirm:${draftId}`;
export const announceEditId = (draftId: string) => `announce:edit:${draftId}`;
export const announceCancelId = (draftId: string) => `announce:cancel:${draftId}`;

export type AnnounceModalPayload = {
  custom_id: string;
  title: string;
  components: unknown[];
};

function textInput(input: {
  customId: string;
  style: TextInputStyle;
  maxLength: number;
  value?: string;
}): APITextInputComponent {
  const component: APITextInputComponent = {
    type: ComponentType.TextInput,
    custom_id: input.customId,
    style: input.style,
    required: true,
    max_length: input.maxLength,
  };
  if (input.value !== undefined) component.value = input.value;
  return component;
}

/**
 * Modal shown by `/announce` and re-shown by the preview's edit button.
 * Plain API JSON on purpose: discord.js has no ColorPicker builder, so
 * `showModal` receives this payload through its JSON transformer.
 */
export function buildAnnounceModal(
  options: { title?: string; body?: string; color?: number | null } = {},
): AnnounceModalPayload {
  return {
    custom_id: ANNOUNCE_MODAL_ID,
    title: "告知を作成",
    components: [
      labelComponent({
        label: "タイトル",
        component: textInput({
          customId: ANNOUNCE_FIELD_TITLE,
          style: TextInputStyle.Short,
          maxLength: ANNOUNCE_TITLE_MAX,
          ...(options.title !== undefined ? { value: options.title } : {}),
        }),
      }),
      labelComponent({
        label: "本文",
        component: textInput({
          customId: ANNOUNCE_FIELD_BODY,
          style: TextInputStyle.Paragraph,
          maxLength: ANNOUNCE_BODY_MAX,
          ...(options.body !== undefined ? { value: options.body } : {}),
        }),
      }),
      labelComponent({
        label: "アクセントカラー",
        description: "任意 — 未選択はコンテナ既定色",
        component: colorPickerComponent({
          customId: ANNOUNCE_FIELD_COLOR,
          required: false,
          ...(options.color !== undefined && options.color !== null
            ? { default: options.color }
            : {}),
        }),
      }),
    ],
  };
}
