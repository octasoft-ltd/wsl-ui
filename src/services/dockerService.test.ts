import { describe, it, expect } from "vitest";
import { normalizeDockerError } from "./dockerService";

describe("normalizeDockerError", () => {
  it("keeps a structured DockerError intact", () => {
    expect(normalizeDockerError({ kind: "timeout", message: "slow" })).toEqual({
      kind: "timeout",
      message: "slow",
    });
  });

  it("falls back to the kind when the message is missing", () => {
    expect(normalizeDockerError({ kind: "timeout" })).toEqual({
      kind: "timeout",
      message: "timeout",
    });
  });

  it("maps unknown kinds to commandFailed", () => {
    expect(normalizeDockerError({ kind: "weird", message: "x" }).kind).toBe("commandFailed");
  });

  it("handles null and undefined without producing [object Object]", () => {
    expect(normalizeDockerError(null)).toEqual({
      kind: "commandFailed",
      message: "Docker operation failed",
    });
    expect(normalizeDockerError(undefined).message).toBe("Docker operation failed");
  });

  it("parses a JSON string error", () => {
    expect(normalizeDockerError('{"kind":"permissionDenied","message":"denied"}')).toEqual({
      kind: "permissionDenied",
      message: "denied",
    });
  });

  it("keeps the kind of a JSON string error without a message", () => {
    expect(normalizeDockerError('{"kind":"timeout"}')).toEqual({
      kind: "timeout",
      message: "timeout",
    });
  });

  it("keeps a plain string error", () => {
    expect(normalizeDockerError("boom")).toEqual({
      kind: "commandFailed",
      message: "boom",
    });
  });

  it("reports an argument serde rejection as an invalid argument", () => {
    // Tauri hands these back verbatim when a spec field has the wrong shape,
    // e.g. a non-integer container port; the user must not be sent to the daemon.
    expect(
      normalizeDockerError("invalid type: floating point `1.5`, expected u16 at line 1 column 42"),
    ).toEqual({
      kind: "invalidArgument",
      message: "invalid type: floating point `1.5`, expected u16 at line 1 column 42",
    });
    expect(normalizeDockerError("unknown field `hostProt`, expected `hostPort`")).toEqual({
      kind: "invalidArgument",
      message: "unknown field `hostProt`, expected `hostPort`",
    });
  });
});