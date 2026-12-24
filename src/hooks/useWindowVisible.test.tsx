import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { act, renderHook } from "@testing-library/react";
import { useWindowVisible } from "./useWindowVisible";

function setVisibility(state: DocumentVisibilityState) {
  Object.defineProperty(document, "visibilityState", { configurable: true, get: () => state });
  act(() => {
    document.dispatchEvent(new Event("visibilitychange"));
  });
}

describe("useWindowVisible", () => {
  const original = Object.getOwnPropertyDescriptor(document, "visibilityState");

  beforeEach(() => {
    vi.restoreAllMocks();
    setVisibility("visible");
  });

  afterEach(() => {
    if (original) Object.defineProperty(document, "visibilityState", original);
  });

  it("starts from the real state and follows visibilitychange", () => {
    const { result } = renderHook(() => useWindowVisible());
    expect(result.current).toBe(true);
    setVisibility("hidden");
    expect(result.current).toBe(false);
    setVisibility("visible");
    expect(result.current).toBe(true);
  });

  it("reports hidden when the window starts minimised", () => {
    setVisibility("hidden");
    const { result } = renderHook(() => useWindowVisible());
    expect(result.current).toBe(false);
  });

  it("stops listening once unmounted", () => {
    const { result, unmount } = renderHook(() => useWindowVisible());
    unmount();
    expect(() => setVisibility("hidden")).not.toThrow();
    expect(result.current).toBe(true);
  });
});
