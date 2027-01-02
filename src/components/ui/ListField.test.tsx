import { describe, expect, it, vi } from "vitest";
import { useState } from "react";
import { fireEvent, render, screen } from "@testing-library/react";
import { StringListField, appendList } from "./ListField";

describe("appendList", () => {
  it("adds without replacing, which is what the preset buttons got wrong", () => {
    const current = ["https://docker.mirror.cn"];
    // Applying the "镜像加速" preset used to assign a placeholder over this real mirror.
    expect(appendList(current, "https://new.example")).toEqual([
      "https://docker.mirror.cn",
      "https://new.example",
    ]);
    expect(appendList(current, "  ")).toBe(current);
    expect(appendList(current, "https://docker.mirror.cn")).toBe(current);
  });
});

describe("StringListField", () => {
  const field = (values: string[], onChange: (next: string[]) => void) => (
    <StringListField
      name="dns"
      label="DNS"
      values={values}
      placeholder="223.5.5.5"
      addLabel="Add"
      removeLabel="Remove"
      disabled={false}
      onChange={onChange}
    />
  );

  it("appends the draft and clears it", () => {
    const onChange = vi.fn();
    render(field(["1.1.1.1"], onChange));
    fireEvent.change(screen.getByTestId("docker-list-dns-draft"), {
      target: { value: "8.8.8.8" },
    });
    fireEvent.click(screen.getByTestId("docker-list-dns-add"));
    expect(onChange).toHaveBeenCalledWith(["1.1.1.1", "8.8.8.8"]);
    expect((screen.getByTestId("docker-list-dns-draft") as HTMLInputElement).value).toBe("");
  });

  it("removes the row it was clicked on", () => {
    const onChange = vi.fn();
    render(field(["1.1.1.1", "8.8.8.8"], onChange));
    fireEvent.click(screen.getByTestId("docker-list-dns-remove-0"));
    expect(onChange).toHaveBeenCalledWith(["8.8.8.8"]);
  });

  it("will not add an empty draft", () => {
    const onChange = vi.fn();
    render(field([], onChange));
    expect(screen.getByTestId("docker-list-dns-add")).toBeDisabled();
  });

  it("keeps focus in the row being typed", () => {
    // The rows used to be keyed by their own value, so the first keystroke changed the
    // key, React rebuilt the row, and the caret was lost after every character. This
    // harness re-renders with the new value the way a real parent does.
    function Harness() {
      const [values, setValues] = useState(["1.1.1.1"]);
      return (
        <StringListField
          name="dns"
          label="DNS"
          values={values}
          placeholder="223.5.5.5"
          addLabel="Add"
          removeLabel="Remove"
          disabled={false}
          onChange={setValues}
        />
      );
    }
    render(<Harness />);
    const input = screen.getByTestId("docker-list-dns-value-0");
    input.focus();
    fireEvent.change(input, { target: { value: "1.0.0.1" } });
    expect(document.activeElement).toBe(input);
    expect((input as HTMLInputElement).value).toBe("1.0.0.1");
  });
});
