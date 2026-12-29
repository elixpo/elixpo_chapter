// The mode, model and effort pickers in the chat composer.
//
// Crumb offers them when a session starts: session config options
// (`configOptions`) where the agent sends them, otherwise the older session
// modes (`modes`). A picker the agent does not offer is not shown, so the
// extension still works with Crumb versions that offer none.

import {
  AgentConnection,
  ConfigOption,
  ConfigOptionValue,
  SessionModeState,
  SessionSetup,
  SessionUpdate,
} from "./acpClient";

/** One choice of a picker, as the webview shows it. */
export interface PickerChoice {
  value: string;
  name: string;
  description?: string;
  group?: string;
  /** What Crumb says about a model, shown in the picker. */
  meta?: ModelMeta;
}

export interface ModelMeta {
  pack?: boolean;
  id?: string;
  title?: string | null;
  about?: string | null;
  provider?: string | null;
  context?: number | null;
  maxOutput?: number | null;
  input?: string[];
  efforts?: string[];
  tools?: boolean;
  vision?: boolean;
  reasoning?: boolean;
  local?: boolean;
  default?: boolean;
  recommended?: boolean;
  price?: ModelPrice | null;
  longPrice?: ModelPrice | null;
  longContext?: string;
}

export interface ModelPrice {
  input: number;
  output: number;
  cacheRead: number;
  cacheWrite?: number | null;
}

/** One picker, as the webview shows it. */
export interface PickerView {
  id: string;
  name: string;
  value: string;
  choices: PickerChoice[];
  /** Whether Shift+Tab in the message box cycles this picker. */
  isMode: boolean;
}

/** The picker id used when only session modes are offered. */
const MODES_PICKER = "acp:modes";

export class SessionPickers {
  private modes?: SessionModeState;
  private options?: ConfigOption[];

  /** Takes the pickers of a new session, or clears them. */
  reset(setup?: SessionSetup): void {
    this.modes = validModes(setup?.modes);
    this.options = validOptions(setup?.configOptions);
  }

  /** Applies a mode or config update from Crumb; true when something changed. */
  apply(update: SessionUpdate): boolean {
    if (update.sessionUpdate === "current_mode_update" && typeof update.currentModeId === "string") {
      this.setCurrentMode(update.currentModeId);
      return true;
    }
    if (update.sessionUpdate === "config_option_update") {
      const options = validOptions(update.configOptions);
      if (options) {
        this.options = options;
        return true;
      }
    }
    return false;
  }

  /** The pickers to show. Config options win over modes, as ACP asks. */
  view(): PickerView[] {
    if (this.options) {
      return this.options.flatMap((option) => {
        const choices = optionChoices(option);
        return choices.length && typeof option.currentValue === "string"
          ? [
              {
                id: option.id,
                name: option.name,
                value: option.currentValue,
                choices,
                isMode: option.category === "mode",
              },
            ]
          : [];
      });
    }
    if (this.modes && this.modes.availableModes.length) {
      return [
        {
          id: MODES_PICKER,
          name: "Mode",
          value: this.modes.currentModeId,
          choices: this.modes.availableModes.map((mode) => ({
            value: mode.id,
            name: mode.name,
            description: mode.description,
          })),
          isMode: true,
        },
      ];
    }
    return [];
  }

  /** The mode after the current one, for Shift+Tab and Crumb: Cycle Mode. */
  nextMode(): { id: string; value: string } | undefined {
    const picker = this.view().find((candidate) => candidate.isMode);
    if (!picker) {
      return undefined;
    }
    const index = picker.choices.findIndex((choice) => choice.value === picker.value);
    const next = picker.choices[(index + 1) % picker.choices.length];
    return { id: picker.id, value: next.value };
  }

  /** Sends the user's choice to Crumb and keeps what Crumb answers. */
  async choose(connection: AgentConnection, sessionId: string, id: string, value: string): Promise<void> {
    const picker = this.view().find((candidate) => candidate.id === id);
    if (!picker || !picker.choices.some((choice) => choice.value === value)) {
      return;
    }
    if (id === MODES_PICKER) {
      await connection.setMode(sessionId, value);
      this.setCurrentMode(value);
      return;
    }
    const options = validOptions(await connection.setConfigOption(sessionId, id, value));
    if (options) {
      this.options = options;
    } else {
      const option = this.options?.find((candidate) => candidate.id === id);
      if (option) {
        option.currentValue = value;
      }
    }
  }

  private setCurrentMode(modeId: string): void {
    if (this.modes) {
      this.modes.currentModeId = modeId;
    }
    const option = this.options?.find((candidate) => candidate.category === "mode");
    if (option && optionChoices(option).some((choice) => choice.value === modeId)) {
      option.currentValue = modeId;
    }
  }
}

function isText(value: unknown): value is string {
  return typeof value === "string";
}

function validModes(modes: SessionModeState | null | undefined): SessionModeState | undefined {
  if (!modes || !isText(modes.currentModeId) || !Array.isArray(modes.availableModes)) {
    return undefined;
  }
  const availableModes = modes.availableModes.filter((mode) => isText(mode?.id) && isText(mode?.name));
  return { currentModeId: modes.currentModeId, availableModes };
}

function validOptions(options: ConfigOption[] | null | undefined): ConfigOption[] | undefined {
  if (!Array.isArray(options)) {
    return undefined;
  }
  // Only `select` options are shown; other types keep Crumb's current value.
  return options.filter((option) => isText(option?.id) && isText(option?.name) && option.type === "select");
}

function optionValue(entry: unknown): entry is ConfigOptionValue {
  const value = entry as ConfigOptionValue | undefined;
  return isText(value?.value) && isText(value?.name);
}

function metaOf(value: ConfigOptionValue): ModelMeta | undefined {
  return value._meta && typeof value._meta === "object" ? (value._meta as ModelMeta) : undefined;
}

/** A select option's values, flattening named groups. */
function optionChoices(option: ConfigOption): PickerChoice[] {
  if (!Array.isArray(option.options)) {
    return [];
  }
  return option.options.flatMap((entry): PickerChoice[] => {
    if (optionValue(entry)) {
      return [{ value: entry.value, name: entry.name, description: entry.description, meta: metaOf(entry) }];
    }
    if (entry && typeof entry === "object" && Array.isArray(entry.options)) {
      const group = isText(entry.name) ? entry.name : undefined;
      return entry.options
        .filter(optionValue)
        .map((value) => ({ value: value.value, name: value.name, description: value.description, group, meta: metaOf(value) }));
    }
    return [];
  });
}
