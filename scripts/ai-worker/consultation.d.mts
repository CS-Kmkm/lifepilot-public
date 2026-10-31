export const maximumAnswerLines: number;
export const maximumAnswerLineLength: number;
export const maximumLineRefs: number;
export const maximumProposals: number;
export const maximumAnswerBytes: number;
export const outputSchema: Record<string, unknown>;
export function consultationPrompt(claim: { material: unknown; proposal_shape: unknown; instruction_version: string }): string;
export function readAnswer(text: unknown): { answer: { text: string; refs: { type: string; id: string; revision: number }[] }[]; proposals: unknown[] } | null;
