export const domains = ["food", "sleep", "exercise", "household", "wardrobe", "work", "learning"] as const;
export type Domain = typeof domains[number];
export interface RecordRef { type: string; id: string; revision: number; }
export interface SqlConnection {
  query<T extends object = Record<string, unknown>>(text: string, values?: unknown[]): Promise<{ rows: T[] }>;
}
export interface Lp2Store {
  initialize(): Promise<void>;
  transact<T>(owner: string, work: (tx: SqlConnection) => Promise<T>): Promise<T>;
  query<T extends object = Record<string, unknown>>(owner: string, text: string, values?: unknown[]): Promise<{ rows: T[] }>;
  close(): Promise<void>;
}
