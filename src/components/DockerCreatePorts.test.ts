import { describe, expect, it } from "vitest";
import { parsePort, removeIndexedRowError } from "./DockerPage";

describe("parsePort", () => {
  it("treats blank text as clearing the value", () => {
    expect(parsePort("")).toEqual({ invalid: false });
    expect(parsePort("   ")).toEqual({ invalid: false });
  });

  it("accepts a port number", () => {
    expect(parsePort("80")).toEqual({ invalid: false, port: 80 });
    expect(parsePort(" 65535 ")).toEqual({ invalid: false, port: 65535 });
    expect(parsePort("0")).toEqual({ invalid: false, port: 0 });
  });

  // The form used to compare against `Number.NaN`, which is never equal to
  // itself, so invalid text was accepted silently and reached the spec.
  it("reports text that is not a port instead of returning NaN", () => {
    for (const text of ["abc", "8.5", "-1", "65536", "1e3", "0x50", "Infinity", "80 90"]) {
      const result = parsePort(text);
      expect(result.invalid, text).toBe(true);
      expect(result.port, text).toBeUndefined();
    }
  });
});

describe("removeIndexedRowError", () => {
  it("drops the removed row's error so Create is not blocked by a field that is gone", () => {
    // Errors are keyed by row index while the rows are removed by index, so
    // deleting the only bad row has to delete its message with it.
    expect(removeIndexedRowError({ "host-0": "not a port" }, 0)).toEqual({});
  });

  it("shifts the errors of the rows below the removed one up", () => {
    expect(
      removeIndexedRowError({ "host-0": undefined, "container-1": "bad", "host-2": "bad" }, 1),
    ).toEqual({ "host-0": undefined, "host-1": "bad" });
  });

  it("leaves earlier rows and keys that are not row errors alone", () => {
    expect(
      removeIndexedRowError({ "container-0": "bad", "host-1": "bad", image: "bad" }, 2),
    ).toEqual({ "container-0": "bad", "host-1": "bad", image: "bad" });
  });
});
