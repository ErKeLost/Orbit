import { create } from "zustand";

export type BtwRequest = {
  id: string;
  paneId: string;
  question: string;
  quotedText?: string;
  sourceSessionPath: string;
  cwd: string;
  createdAt: number;
};

type BtwStore = {
  byPane: Record<string, BtwRequest | undefined>;
  openBtw: (paneId: string, request: Omit<BtwRequest, "id" | "paneId" | "createdAt">) => void;
  closeBtw: (paneId: string) => void;
};

export const useBtwStore = create<BtwStore>((set) => ({
  byPane: {},
  openBtw: (paneId, request) =>
    set((state) => ({
      byPane: {
        ...state.byPane,
        [paneId]: {
          ...request,
          id: crypto.randomUUID(),
          paneId,
          createdAt: Date.now(),
        },
      },
    })),
  closeBtw: (paneId) =>
    set((state) => {
      const next = { ...state.byPane };
      delete next[paneId];
      return { byPane: next };
    }),
}));
