import { describe, expect, it, vi } from "vitest";
import { createServer } from "node:net";
import { assertDriverPortFree, getWebViewRuntimeVersion } from "../../scripts/webview-runtime";

it("leaves another process's WebDriver port alone and accepts it once released", async () => {
  const owner = createServer();
  await new Promise<void>((resolve, reject) => {
    owner.once("error", reject);
    owner.listen(0, "127.0.0.1", resolve);
  });
  const address = owner.address();
  if (!address || typeof address === "string") throw new Error("Missing test port");
  try {
    await expect(assertDriverPortFree(address.port)).rejects.toThrow(String(address.port));
    expect(owner.listening).toBe(true);
  } finally {
    await new Promise<void>((resolve) => owner.close(() => resolve()));
  }
  await expect(assertDriverPortFree(address.port)).resolves.toBeUndefined();
});

describe("WebView2 runtime detection for desktop E2E", () => {
  it("selects WebView2 when the standalone Edge browser has a newer version", () => {
    const query = vi.fn((key: string) => key.includes("F3017226")
      ? "    pv    REG_SZ    154.0.4258.62\r\n"
      : "    pv    REG_SZ    155.0.4283.45\r\n");
    expect(getWebViewRuntimeVersion(query)).toBe("154.0.4258.62");
  });

  it("falls back to a per-user installation when machine keys are missing", () => {
    const query = vi.fn((key: string) => key.startsWith("HKCU")
      ? "    pv    REG_SZ    154.0.4258.62\r\n" : null);
    expect(getWebViewRuntimeVersion(query)).toBe("154.0.4258.62");
  });

  it("ignores zero and malformed versions and returns null when absent", () => {
    const query = vi.fn().mockReturnValueOnce("pv REG_SZ 0.0.0.0")
      .mockReturnValueOnce("pv REG_SZ broken").mockReturnValue(null);
    expect(getWebViewRuntimeVersion(query)).toBeNull();
  });
});
