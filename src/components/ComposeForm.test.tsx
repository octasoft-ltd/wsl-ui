import { useState } from "react";
import { describe, expect, it, vi } from "vitest";
import { fireEvent, render, screen } from "@testing-library/react";
import { parse } from "yaml";
import { ComposeForm } from "./ComposeForm";
import { parseCompose } from "./composeModel";

function Harness({
  initial,
  onLatest,
}: {
  initial: string;
  onLatest: (content: string) => void;
}) {
  const [content, setContent] = useState(initial);
  return (
    <ComposeForm
      content={content}
      disabled={false}
      onChange={(next) => {
        onLatest(next);
        setContent(next);
      }}
    />
  );
}

describe("ComposeForm project resources", () => {
  const stack = [
    "services:",
    "  web:",
    "    image: nginx",
    "volumes:",
    "  data:",
    "    external: true",
    "    name: existing-data",
    "    driver_opts:",
    "      type: nfs",
    "networks:",
    "  frontend:",
    "    name: existing-net",
    "    driver_opts:",
    "      com.docker.network.bridge.name: br0",
    "",
  ].join("\n");

  it("locks existing resource names so settings cannot be dropped by a rename", () => {
    render(<Harness initial={stack} onLatest={vi.fn()} />);

    expect(screen.getByTestId("docker-list-project-volumes-value-0")).toBeDisabled();
    expect(screen.getByTestId("docker-list-project-networks-value-0")).toBeDisabled();
    // Removing and adding resources is still possible; neither touches the existing
    // entry's unmodelled settings.
    expect(screen.getByTestId("docker-list-project-volumes-remove-0")).not.toBeDisabled();
    expect(screen.getByTestId("docker-list-project-networks-draft")).not.toBeDisabled();
  });

  it("adds a new resource without rewriting the settings of existing ones", () => {
    let latest = stack;
    render(<Harness initial={stack} onLatest={(next) => (latest = next)} />);

    fireEvent.change(screen.getByTestId("docker-list-project-volumes-draft"), {
      target: { value: "cache" },
    });
    fireEvent.click(screen.getByTestId("docker-list-project-volumes-add"));

    const doc = parse(latest) as {
      volumes: Record<string, unknown>;
      networks: Record<string, unknown>;
    };
    expect(doc.volumes).toEqual({
      data: {
        external: true,
        name: "existing-data",
        driver_opts: { type: "nfs" },
      },
      cache: null,
    });
    expect(doc.networks).toEqual({
      frontend: {
        name: "existing-net",
        driver_opts: { "com.docker.network.bridge.name": "br0" },
      },
    });
  });
});

describe("ComposeForm exec command arguments", () => {
  const stack =
    'services:\n  web:\n    image: alpine\n    command: ["sh", "-c", "", "echo hello"]\n';

  it("keeps an existing empty argument when a later argument is edited", () => {
    let latest = stack;
    render(<Harness initial={stack} onLatest={(next) => (latest = next)} />);

    const last = screen.getByTestId("compose-arg-value-web-3");
    expect(last).toHaveValue("echo hello");
    fireEvent.change(last, { target: { value: "echo bye" } });

    expect(parseCompose(latest).services[0].commandArgs).toEqual([
      "sh",
      "-c",
      "",
      "echo bye",
    ]);
  });

  it("does not write an untouched added row but commits it once typed into", () => {
    let latest = stack;
    render(<Harness initial={stack} onLatest={(next) => (latest = next)} />);

    fireEvent.click(screen.getByTestId("compose-arg-add-web"));
    expect(parseCompose(latest).services[0].commandArgs).toEqual([
      "sh",
      "-c",
      "",
      "echo hello",
    ]);
    expect(screen.getByTestId("compose-arg-value-web-4")).toHaveValue("");

    fireEvent.change(screen.getByTestId("compose-arg-value-web-4"), {
      target: { value: "!" },
    });
    expect(parseCompose(latest).services[0].commandArgs).toEqual([
      "sh",
      "-c",
      "",
      "echo hello",
      "!",
    ]);
  });
});
