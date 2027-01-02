/**
 * Unsaved daemon.json drafts live outside the Engine panel's mount.
 *
 * Docker starting/stopping swaps the recovery editor for the ready-state editor, and
 * switching tabs unmounts the panel entirely. Keeping the draft keyed by distribution
 * here means a user's edits survive those transitions (and a slow refresh cannot replace
 * them), while the explicit Refresh button still reloads the file on disk.
 */

import { create } from "zustand";

export interface DockerEngineDraft {
  text: string;
  /** True only after the file has been read successfully at least once. */
  loaded: boolean;
  dirty: boolean;
}

interface DockerEngineDraftStore {
  drafts: Record<string, DockerEngineDraft>;
  setDraft: (distro: string, patch: Partial<DockerEngineDraft>) => void;
  clear: (distro?: string) => void;
}

export const useDockerEngineDraftStore = create<DockerEngineDraftStore>((set) => ({
  drafts: {},
  setDraft: (distro, patch) =>
    set((state) => ({
      drafts: {
        ...state.drafts,
        [distro]: {
          ...(state.drafts[distro] ?? { text: "", loaded: false, dirty: false }),
          ...patch,
        },
      },
    })),
  clear: (distro) =>
    set((state) => {
      if (!distro) return { drafts: {} };
      if (!(distro in state.drafts)) return {};
      const drafts = { ...state.drafts };
      delete drafts[distro];
      return { drafts };
    }),
}));
