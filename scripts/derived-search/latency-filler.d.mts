export interface FillerUnit { id: string; command: string; input: Record<string, unknown> & { operation_key: string } }
export interface Filler { version: string; eval_set: string; seed: number; owner: string; timezone: string; counts: Record<string, number>; units: FillerUnit[]; sha256: string }
export const fillerVersion: string;
export const fillerSeed: number;
export const fillerOwner: string;
export const fillerCounts: Record<string, number>;
export const evalInputWords: string[];
export function generateFiller(): Filler;
export function checkFiller(units: FillerUnit[]): void;
