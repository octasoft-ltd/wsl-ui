import { afterEach, describe, expect, it, vi } from "vitest";
import { act, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import type { ComposeTool, DockerContainer } from "../types/docker";
import { COMPOSE_TEMPLATES, DockerComposePanel } from "./DockerComposePanel";
import { dockerService } from "../services/dockerService";

const compose: ComposeTool = { available: true, legacy: false, version: "2.29.1" };

function member(id: string, project: string): DockerContainer {
  return {
    id,
    name: `${project}-web-1`,
    image: "nginx:1.27",
    state: "running",
    running: true,
    health: null,
    composeProject: project,
    composeService: "web",
    ports: [],
  };
}

function openPanel(
  overrides: Partial<{
    containers: DockerContainer[];
    savedProjects: string[];
    onSave: (distro: string, project: string, content: string, legacy: boolean) => Promise<boolean>;
  }> = {},
) {
  render(
    <DockerComposePanel
      distro="Ubuntu"
      containers={overrides.containers ?? []}
      savedProjects={overrides.savedProjects ?? []}
      compose={compose}
      busy={false}
      onAction={vi.fn(async () => true)}
      onSave={overrides.onSave ?? vi.fn(async () => true)}
      onDelete={vi.fn(async () => true)}
    />,
  );
}

describe("DockerComposePanel stack list", () => {
  it("lists a saved definition that has never been started", () => {
    // A stack is only visible in `docker ps` after it runs, so the file on disk
    // has to be enough: otherwise saving one appears to do nothing.
    openPanel({ savedProjects: ["blog"] });
    const card = screen.getByTestId("docker-stack-blog");
    expect(within(card).getByText("Saved, not started yet")).toBeInTheDocument();
    expect(within(card).getByText("Up")).toBeEnabled();
  });

  it("merges a saved project with its running containers instead of duplicating it", () => {
    openPanel({ containers: [member("c1", "blog")], savedProjects: ["blog"] });
    const cards = screen.getAllByTestId("docker-stack-blog");
    expect(cards).toHaveLength(1);
    expect(within(cards[0]).queryByText("Saved, not started yet")).not.toBeInTheDocument();
    expect(within(cards[0]).getByText(/1 containers/)).toBeInTheDocument();
  });

  it("still lists stacks that only exist as container labels", () => {
    openPanel({ containers: [member("c1", "legacy")], savedProjects: [] });
    const card = screen.getByTestId("docker-stack-legacy");
    expect(card).toBeInTheDocument();
    // Its Compose file is outside ~/.wsl-ui/compose/<project>, so actions that assume that
    // path (and an editor that would create a blank definition) must not be offered.
    expect(within(card).getByTestId("docker-stack-external-legacy")).toBeInTheDocument();
    expect(within(card).queryByTestId("docker-stack-up-legacy")).not.toBeInTheDocument();
    expect(within(card).queryByTestId("docker-stack-pull-legacy")).not.toBeInTheDocument();
    expect(within(card).queryByTestId("docker-stack-edit-legacy")).not.toBeInTheDocument();
    expect(within(card).queryByRole("button", { name: "Stop" })).not.toBeInTheDocument();
    expect(within(card).queryByRole("button", { name: "Restart" })).not.toBeInTheDocument();
    expect(within(card).queryByRole("button", { name: "Logs" })).not.toBeInTheDocument();
    expect(within(card).queryByRole("button", { name: "Delete" })).not.toBeInTheDocument();
  });

  it("shows the empty state only when there is nothing at all", () => {
    openPanel();
    expect(screen.getByText(/No Compose stacks yet/)).toBeInTheDocument();
  });
});

describe("DockerComposePanel editor", () => {
  it("opens a new stack as a form showing the template's services", () => {
    openPanel();
    fireEvent.click(screen.getByTestId("docker-compose-new"));
    expect(screen.getByTestId("compose-service-postgres")).toBeInTheDocument();
    expect((screen.getByTestId("compose-image-postgres") as HTMLInputElement).value).toBe(
      "postgres:16",
    );
  });

  it("replaces the services when a different template is chosen", () => {
    openPanel();
    fireEvent.click(screen.getByTestId("docker-compose-new"));
    fireEvent.change(screen.getByLabelText("Template"), { target: { value: "redis" } });
    expect(screen.getByTestId("compose-service-redis")).toBeInTheDocument();
    expect(screen.queryByTestId("compose-service-postgres")).not.toBeInTheDocument();
  });

  it("names the fields the form cannot edit instead of hiding them", () => {
    // The templates all carry a healthcheck. Silently leaving it out of the view is
    // what made people distrust the editor: an absent field reads as a removable one.
    openPanel();
    fireEvent.click(screen.getByTestId("docker-compose-new"));
    expect(within(screen.getByTestId("compose-service-postgres")).getByText(/healthcheck/)).toBeInTheDocument();
  });

  it("keeps the YAML view in step with the form", () => {
    openPanel();
    fireEvent.click(screen.getByTestId("docker-compose-new"));
    fireEvent.change(screen.getByTestId("compose-image-postgres"), {
      target: { value: "postgres:17" },
    });
    fireEvent.click(screen.getByTestId("docker-compose-mode-yaml"));
    const editor = screen.getByTestId("docker-compose-content") as HTMLTextAreaElement;
    expect(editor.value).toContain("image: postgres:17");
    // The one property the form exists to protect: everything it did not touch.
    expect(editor.value).toContain("# source: https://hub.docker.com/_/postgres");
    expect(editor.value).toContain("pg_isready -U app");
    expect(editor.value).toContain("postgres_data:");
  });

  it("saves the edited file rather than a regenerated one", async () => {
    const onSave = vi.fn(
      async (_distro: string, _project: string, _content: string, _legacy: boolean) => true,
    );
    openPanel({ onSave });
    fireEvent.click(screen.getByTestId("docker-compose-new"));
    fireEvent.change(screen.getByTestId("docker-compose-project"), { target: { value: "blog" } });
    fireEvent.change(screen.getByTestId("compose-image-postgres"), {
      target: { value: "postgres:17" },
    });
    fireEvent.click(screen.getByTestId("docker-compose-save"));
    await waitFor(() => expect(onSave).toHaveBeenCalled());
    await waitFor(() => expect(screen.queryByTestId("compose-form")).not.toBeInTheDocument());
    const [, , content] = onSave.mock.calls[0];
    expect(content).toContain("image: postgres:17");
    expect(content).toContain("POSTGRES_PASSWORD: change-me");
    expect(content).toContain("healthcheck:");
  });

  it("keeps a half-entered port on screen without writing it", () => {
    // A row that is not complete yet has no legal place in the file. Writing it would
    // publish the wrong mapping; dropping it from the view would throw away what the
    // user is typing. The draft lives in the form, the file holds only real entries.
    openPanel();
    fireEvent.click(screen.getByTestId("docker-compose-new"));
    fireEvent.click(screen.getByTestId("compose-add-port-postgres"));
    const row = within(screen.getByTestId("compose-port-row-postgres-1"));
    fireEvent.change(row.getAllByRole("textbox")[1], { target: { value: "9000" } });
    expect((row.getAllByRole("textbox")[1] as HTMLInputElement).value).toBe("9000");
    fireEvent.click(screen.getByTestId("docker-compose-mode-yaml"));
    expect((screen.getByTestId("docker-compose-content") as HTMLTextAreaElement).value).not.toContain(
      "9000",
    );
  });

  it("keeps spaces and repeats in an exec-form command", () => {
    // The redis template is written as an argv list. The shared list control trimmed and
    // de-duplicated entries, so `redis-server ` lost its space on the first keystroke and a
    // second `--appendonly` could not be added at all.
    openPanel();
    fireEvent.click(screen.getByTestId("docker-compose-new"));
    fireEvent.change(screen.getByLabelText("Template"), { target: { value: "redis" } });

    const first = screen.getByTestId("compose-arg-value-redis-0") as HTMLInputElement;
    fireEvent.change(first, { target: { value: "redis-server " } });
    expect((screen.getByTestId("compose-arg-value-redis-0") as HTMLInputElement).value).toBe(
      "redis-server ",
    );

    fireEvent.click(screen.getByTestId("compose-arg-add-redis"));
    fireEvent.change(screen.getByTestId("compose-arg-value-redis-3"), {
      target: { value: "--appendonly" },
    });
    fireEvent.click(screen.getByTestId("docker-compose-mode-yaml"));
    const yaml = (screen.getByTestId("docker-compose-content") as HTMLTextAreaElement).value;
    expect(yaml).toContain('"redis-server "');
    expect(yaml.match(/--appendonly/g)?.length).toBe(2);
  });

  it("publishes template ports on the loopback address only", () => {
    // A template that binds a database to every interface turns a saved example
    // into an exposed service with a known password.
    const exposed = COMPOSE_TEMPLATES.filter((template) =>
      template.yaml
        .split("\n")
        .some((line) => /^\s*-\s*"?\d+:\d+"?\s*$/.test(line)),
    ).map((template) => template.id);
    expect(exposed).toEqual([]);
  });
});

function setVisibility(state: DocumentVisibilityState) {
  Object.defineProperty(document, "visibilityState", { configurable: true, get: () => state });
  act(() => {
    document.dispatchEvent(new Event("visibilitychange"));
  });
}

describe("DockerComposePanel log stream", () => {
  const original = Object.getOwnPropertyDescriptor(document, "visibilityState");
  afterEach(() => {
    vi.restoreAllMocks();
    if (original) Object.defineProperty(document, "visibilityState", original);
  });

  it("stops following while the window is hidden and resumes when it is shown", async () => {
    // A minimised window with a log dialog open used to keep reading the follow
    // stream and re-rendering for every line, indefinitely.
    const start = vi
      .spyOn(dockerService, "startComposeLogs")
      .mockImplementation(async () => undefined);
    const stop = vi.spyOn(dockerService, "stopLogs").mockImplementation(async () => undefined);
    setVisibility("visible");
    openPanel({ containers: [member("c1", "blog")], savedProjects: ["blog"] });
    fireEvent.click(within(screen.getByTestId("docker-stack-blog")).getByRole("button", { name: "Logs" }));
    await waitFor(() => expect(start).toHaveBeenCalledTimes(1));

    setVisibility("hidden");
    await waitFor(() => expect(stop).toHaveBeenCalledTimes(1));
    expect(start).toHaveBeenCalledTimes(1);

    setVisibility("visible");
    await waitFor(() => expect(start).toHaveBeenCalledTimes(2));
  });
});
