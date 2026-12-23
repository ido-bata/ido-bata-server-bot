import { ComponentType } from "discord-api-types/v10";

import { COLOR_PICKER_MAX, COLOR_PICKER_MIN } from "./constants.js";

/**
 * Structural subset of discord.js `ModalSubmitFields` — narrow on
 * purpose so tests can fake it and the helper stays decoupled from the
 * SDK class (which is not part of discord.js's public exports).
 */
export type ModalFieldsLike = {
  getField: (
    customId: string,
    type?: ComponentType,
  ) => { type: number; value?: unknown } | undefined;
};

/**
 * Reads a Color Picker (component_type 28) value from a modal submit.
 * Returns the selected 24-bit RGB integer, or `null` when the picker is
 * optional (`required: false`) and no color was chosen. `0` (black) is
 * a valid selection and is returned as `0`, never confused with unset.
 */
export function getColorPickerValue(fields: ModalFieldsLike, customId: string): number | null {
  const field = fields.getField(customId);
  if (!field) {
    throw new TypeError(`components-v2: no modal field found for custom_id "${customId}"`);
  }
  if (field.type !== ComponentType.ColorPicker) {
    throw new TypeError(
      `components-v2: field "${customId}" is component type ${field.type}, expected ColorPicker (28)`,
    );
  }
  const value = field.value;
  if (value === null || value === undefined) return null;
  if (
    typeof value !== "number" ||
    !Number.isInteger(value) ||
    value < COLOR_PICKER_MIN ||
    value > COLOR_PICKER_MAX
  ) {
    throw new TypeError(`components-v2: color picker "${customId}" returned an out-of-range value`);
  }
  return value;
}
