export type Rgba = { r: number; g: number; b: number; a: number };
export type FocusNode = {
  which: string; outline: string; outline_unfocused: string; outline_style: string; outline_width: number; outline_color: string; outline_offset: number;
  shadow: string; shadow_unfocused: string; layers_inside: string[]; layers_outside: string[]; image: boolean;
};
export type ControlSample = {
  selector: string; text?: string; kind: "field" | "button" | "link"; tag: string; type?: string; has_text?: boolean; appearance?: string;
  own: { background: string; image: boolean };
  borders: { width: number; style: string; color: string }[];
  adjacent: { layers: string[]; image: boolean };
  focus: null | { focus_visible: boolean; nodes: FocusNode[] };
};
export type Failure = { selector: string; text: string; kind: string; has_text: boolean; check: "boundary" | "focus"; ratio: number; basis: string; color: string | null; background: string };
export const NON_TEXT_MIN: number;
export function parseColor(text: string): Rgba | null;
export function over(top: Rgba, bottom: Rgba): Rgba;
export function flatten(layers: Rgba[], base?: Rgba): Rgba;
export function luminance(colour: { r: number; g: number; b: number }): number;
export function contrastRatio(first: Rgba, second: Rgba): number;
export function shadowColors(text: string): { color: string; inset: boolean; visible: boolean }[];
export function focusParts(focus: ControlSample["focus"]): { kind: string; color: string; inside: boolean; node: FocusNode }[];
export function boundaryContrast(sample: ControlSample): { status: string; ratio?: number; pass?: boolean; basis?: string; color?: string; background?: string; reason?: string };
export function focusContrast(sample: ControlSample): { status: string; ratio?: number; pass?: boolean; basis?: string; color?: string; background?: string; reason?: string };
export function evaluateContrast(samples: ControlSample[]): { totals: { controls: number; boundary: Record<string, number>; focus: Record<string, number>; min_ratio: Record<"field" | "button" | "link" | "focus", number | null> }; failures: Failure[] };
