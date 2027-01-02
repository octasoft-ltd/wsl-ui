/**
 * Live container stats live in their own store so a sample update re-renders
 * only the card that owns that sample, not the whole Docker page.
 */

import { create } from "zustand";
import type { DockerContainerStats, DockerError } from "../types/docker";

interface DockerStatsStore {
  samples: Record<string, DockerContainerStats>;
  error: DockerError | null;
  addSamples: (batch: DockerContainerStats[]) => void;
  setError: (error: DockerError | null) => void;
  retain: (live: Set<string>) => void;
  reset: () => void;
}

export const useDockerStatsStore = create<DockerStatsStore>((set) => ({
  samples: {},
  error: null,
  addSamples: (batch) =>
    set((state) => {
      if (batch.length === 0) return {};
      const next = { ...state.samples };
      for (const sample of batch) {
        next[sample.id] = sample;
        // Older Docker versions can report the name instead of the ID.
        if (sample.name) next[sample.name] = sample;
      }
      return { samples: next };
    }),
  setError: (error) => set({ error }),
  retain: (live) =>
    set((state) => {
      const keys = Object.keys(state.samples);
      if (keys.every((key) => live.has(key))) return {};
      const next: Record<string, DockerContainerStats> = {};
      for (const key of keys) {
        if (live.has(key)) next[key] = state.samples[key];
      }
      return { samples: next };
    }),
  reset: () => set({ samples: {}, error: null }),
}));
