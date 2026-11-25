export type Rgba = { r: number; g: number; b: number; a: number };
export type FocusNode = {
  which: string; outline: string; outline_unfocused: string; outline_style: string; outline_width: number; outline_color: string; outline_offset: number;
  shadow: string; shadow_unfocused: string; layers_inside: string[]; layers_outside: string[]; image: boolean;
};
export type ControlSample = {
  selector: string; text?: string; kind: "field" | "button" | "link" | "choice"; tag: string; type?: string; has_text?: boolean; aria_label?: string | null; appearance?: string; offscreen?: boolean; checked?: boolean; in_choice?: boolean;
  own: { background: string; image: boolean };
  borders: { width: number; style: string; color: string }[];
  adjacent: { layers: string[]; image: boolean; basis?: "ancestors" | "painted"; positioned?: boolean };
  focus: null | { focus_visible: boolean; nodes: FocusNode[] };
};
export type Observation = { selector: string; text: string; kind: string; has_text: boolean; status: "no_boundary" | "unmeasured_graphic"; aria_label: string | null; checked?: boolean; background_basis?: string };
export type Failure = { selector: string; text: string; kind: string; has_text: boolean; checked?: boolean; background_basis?: string; check: "boundary" | "focus"; ratio: number; basis: string; color: string | null; background: string };
export const NON_TEXT_MIN: number;
export const UNMEASURED_SHARE_MAX: number;
export function parseColor(text: string): Rgba | null;
export function over(top: Rgba, bottom: Rgba): Rgba;
export function flatten(layers: Rgba[], base?: Rgba): Rgba;
export function luminance(colour: { r: number; g: number; b: number }): number;
export function contrastRatio(first: Rgba, second: Rgba): number;
export function shadowColors(text: string): { color: string; inset: boolean; visible: boolean }[];
export function focusParts(focus: ControlSample["focus"]): { kind: string; color: string; inside: boolean; node: FocusNode }[];
export function boundaryContrast(sample: ControlSample): { status: string; ratio?: number; pass?: boolean; basis?: string; color?: string; background?: string; reason?: string };
export function focusContrast(sample: ControlSample): { status: string; ratio?: number; pass?: boolean; basis?: string; color?: string; background?: string; reason?: string };
export function evaluateContrast(samples: ControlSample[]): { totals: { controls: number; boundary: Record<string, number>; focus: Record<string, number>; min_ratio: Record<"field" | "button" | "link" | "choice" | "focus", number | null>; unmeasured_share: number | null }; failures: Failure[]; observations: Observation[] };
