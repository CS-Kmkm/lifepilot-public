import type { AppState } from "./domain";
export interface StateStore {
  read(ownerId: string): Promise<AppState>;
  transact<T>(ownerId: string, work: (state: AppState) => Promise<T> | T): Promise<T>;
  close(): Promise<void>;
}
