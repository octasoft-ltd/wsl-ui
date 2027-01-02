import { describe, expect, it } from "vitest";
import {
  addService,
  formatPort,
  formatVolume,
  parseCompose,
  parsePort,
  parseVolume,
  removeService,
  setProjectName,
  setProjectResource,
  setServiceCommandArgs,
  setServiceEnvironment,
  setServiceField,
  setServiceNetworks,
  setServicePorts,
  setServiceVolumes,
} from "./composeModel";

const STACK = `# my site, keep this comment
name: blog

services:
  web:
    image: nginx:1.27   # pinned on purpose
    restart: unless-stopped
    ports:
      - "127.0.0.1:8080:80"
    depends_on:
      db:
        condition: service_healthy
  db:
    image: postgres:16
    environment:
      POSTGRES_USER: app
      POSTGRES_PASSWORD: change-me
    volumes:
      - db_data:/var/lib/postgresql/data
    deploy:
      replicas: 2

volumes:
  db_data:
`;

describe("parseCompose", () => {
  it("reads the modelled fields of every service", () => {
    const model = parseCompose(STACK);
    expect(model.error).toBeNull();
    expect(model.projectName).toBe("blog");
    expect(model.services.map((service) => service.name)).toEqual(["web", "db"]);
    const [web, db] = model.services;
    expect(web.image).toBe("nginx:1.27");
    expect(web.restart).toBe("unless-stopped");
    expect(web.ports).toEqual([{ hostIp: "127.0.0.1", host: "8080", container: "80", protocol: "tcp" }]);
    expect(db.environment).toEqual([
      { key: "POSTGRES_USER", value: "app", inherited: false },
      { key: "POSTGRES_PASSWORD", value: "change-me", inherited: false },
    ]);
    expect(db.volumes).toEqual([{ source: "db_data", target: "/var/lib/postgresql/data", readOnly: false }]);
    expect(model.volumeNames).toEqual(["db_data"]);
  });

  it("lists the keys it cannot edit instead of pretending they are gone", () => {
    const model = parseCompose(STACK);
    expect(model.services[0].unmodelled).toEqual(["depends_on"]);
    expect(model.services[1].unmodelled).toEqual(["deploy"]);
  });

  it("treats an empty file as nothing to model, not as broken YAML", () => {
    expect(parseCompose("").empty).toBe(true);
    expect(parseCompose("   \n").error).toBeNull();
  });

  it("refuses to model a file it cannot write back", () => {
    expect(parseCompose("services:\n  web:\n   image: [oops\n").error).toBe("invalidYaml");
    expect(parseCompose("- just\n- a\n- list\n").error).toBe("notAMapping");
  });
});

describe("port and volume syntax", () => {
  it("reads every short port form docker compose accepts", () => {
    expect(parsePort("5432")).toEqual({ hostIp: "", host: "", container: "5432", protocol: "tcp" });
    expect(parsePort("5432:5432")).toEqual({ hostIp: "", host: "5432", container: "5432", protocol: "tcp" });
    expect(parsePort("127.0.0.1:5432:5432/udp")).toEqual({
      hostIp: "127.0.0.1",
      host: "5432",
      container: "5432",
      protocol: "udp",
    });
  });

  it("reads the long mapping form too", () => {
    expect(parsePort({ target: 80, published: "8080", host_ip: "127.0.0.1", protocol: "udp" })).toEqual({
      hostIp: "127.0.0.1",
      host: "8080",
      container: "80",
      protocol: "udp",
    });
    expect(parsePort({ target: 80 })).toEqual({ hostIp: "", host: "", container: "80", protocol: "tcp" });
  });

  it("writes a loopback mapping back the way a person would type it", () => {
    expect(formatPort({ hostIp: "127.0.0.1", host: "8080", container: "80", protocol: "tcp" })).toBe(
      "127.0.0.1:8080:80",
    );
    expect(formatPort({ hostIp: "", host: "", container: "5432", protocol: "udp" })).toBe("5432/udp");
  });

  it("keeps a drive letter out of a Windows bind source", () => {
    expect(parseVolume("C:\\data:/data:ro")).toEqual({ source: "C:\\data", target: "/data", readOnly: true });
    expect(parseVolume("db_data:/var/lib/mysql")).toEqual({
      source: "db_data",
      target: "/var/lib/mysql",
      readOnly: false,
    });
    expect(parseVolume("/data")).toEqual({ source: "", target: "/data", readOnly: false });
    expect(formatVolume({ source: "cache", target: "/tmp/cache", readOnly: true })).toBe("cache:/tmp/cache:ro");
  });
});

describe("mutations", () => {
  it("changes one field and leaves the rest of the file alone", () => {
    const next = setServiceField(STACK, "web", "image", "nginx:1.29");
    expect(next).toContain("image: nginx:1.29");
    // The comment, the other service, the project name and the quoting all survive:
    // nothing outside the edited node was re-rendered.
    expect(next).toContain("# my site, keep this comment");
    expect(next).toContain("# pinned on purpose");
    expect(next).toContain("depends_on:");
    expect(next).toContain("      replicas: 2");
    expect(next).toContain('      - "127.0.0.1:8080:80"');
    expect(next).toContain("name: blog");
    expect(next).toContain("  db_data:");
  });

  it("drops the key when a field is cleared", () => {
    const next = setServiceField(STACK, "web", "restart", "");
    expect(next).not.toContain("restart:");
    // An empty `restart:` line is not valid compose input.
    expect(next).not.toMatch(/restart:\s*$/m);
  });

  it("rewrites the ports list in block style", () => {
    const next = setServicePorts(STACK, "web", [
      { hostIp: "127.0.0.1", host: "8080", container: "80", protocol: "tcp" },
      { hostIp: "", host: "9000", container: "9000", protocol: "udp" },
    ]);
    expect(parseCompose(next).services[0].ports).toEqual([
      { hostIp: "127.0.0.1", host: "8080", container: "80", protocol: "tcp" },
      { hostIp: "", host: "9000", container: "9000", protocol: "udp" },
    ]);
    expect(next).toMatch(/ports:\n\s+- 127\.0\.0\.1:8080:80/);
  });

  it("keeps the environment spelling the file already used", () => {
    const mapStyle = setServiceEnvironment(STACK, "db", [{ key: "POSTGRES_DB", value: "app", inherited: false }], "map");
    expect(mapStyle).toMatch(/environment:\n\s+POSTGRES_DB: app/);
    expect(mapStyle).not.toContain("POSTGRES_DB=app");

    const listSource = "services:\n  api:\n    environment:\n      - A=1\n";
    const listStyle = setServiceEnvironment(listSource, "api", [{ key: "A", value: "2", inherited: false }], "list");
    expect(listStyle).toContain("- A=2");
    expect(listStyle).not.toMatch(/A:\s*2/);
  });

  it("ignores blank rows rather than writing an empty entry", () => {
    const next = setServiceVolumes(STACK, "db", [
      { source: "", target: "", readOnly: false },
      { source: "backups", target: "/backups", readOnly: true },
    ]);
    expect(parseCompose(next).services[1].volumes).toEqual([
      { source: "backups", target: "/backups", readOnly: true },
    ]);
    expect(next).not.toMatch(/volumes:\s*\[\]/);
  });

  it("adds a service to a file and to an empty one", () => {
    const next = addService(STACK, "cache", "redis:7");
    expect(parseCompose(next).services.map((service) => service.name)).toEqual(["web", "db", "cache"]);
    expect(next).toContain("# my site, keep this comment");
    const fromNothing = addService("", "api", "node:22");
    expect(parseCompose(fromNothing).services[0].image).toBe("node:22");
  });

  it("removes a service and does not leave an empty services: key", () => {
    const only = "services:\n  web:\n    image: nginx\n";
    expect(removeService(only, "web")).not.toContain("services:");
    expect(parseCompose(removeService(STACK, "web")).services.map((s) => s.name)).toEqual(["db"]);
  });

  it("sets networks, the project name and top-level resources", () => {
    const withNets = setServiceNetworks(STACK, "web", ["frontend"]);
    expect(parseCompose(withNets).services[0].networks).toEqual(["frontend"]);
    expect(parseCompose(setProjectName(STACK, "")).projectName).toBe("");
    const withNetwork = setProjectResource(STACK, "network", "frontend", true);
    expect(parseCompose(withNetwork).networkNames).toEqual(["frontend"]);
    expect(setProjectResource(withNetwork, "network", "frontend", false)).not.toContain("networks:");
  });

  it("keeps a section the user left empty on purpose", () => {
    const source = "services:\n  web:\n    image: nginx\nnetworks:\n  # add later\n";
    expect(setProjectResource(source, "network", "unused", false)).toContain("# add later");
  });

  it("writes into a section the file only named", () => {
    // `web:` with nothing under it parses as a null scalar, which yaml refuses to
    // take a key — the form must create the mapping instead of throwing.
    const next = setServiceField("services:\n  web:\n", "web", "image", "nginx:1.27");
    expect(parseCompose(next).services[0].image).toBe("nginx:1.27");
    const withVolume = setProjectResource(
      "services:\n  web:\n    image: nginx\nvolumes:\n",
      "volume",
      "cache",
      true,
    );
    expect(parseCompose(withVolume).volumeNames).toEqual(["cache"]);
  });

  it("leaves a file that stopped parsing exactly as it is", () => {
    const broken = "services:\n  web: [oops\n";
    expect(setServiceField(broken, "web", "image", "nginx")).toBe(broken);
    expect(addService(broken, "web", "nginx")).toBe(broken);
  });

  it("is idempotent: re-reading a written value changes nothing further", () => {
    const once = setServiceField(STACK, "web", "image", "nginx:1.29");
    expect(setServiceField(once, "web", "image", "nginx:1.29")).toBe(once);
  });
});

/**
 * Rewriting one mount rewrites its whole list, so an entry carrying a setting the row
 * cannot show has to stop the write instead of being flattened through it: the file would
 * still pass `docker compose config` and then mount, publish or connect something
 * different.
 */
describe("entries the row cannot show", () => {
  const mountWithOptions = `services:
  web:
    image: nginx
    volumes:
      - type: bind
        source: ./data
        target: /data
        bind:
          propagation: rslave
`;

  it("refuses to rewrite a mount whose settings it does not show", () => {
    expect(parseCompose(mountWithOptions).services[0].conflicts).toContain("volumes");
    expect(
      setServiceVolumes(mountWithOptions, "web", [
        { source: "other", target: "/other", readOnly: false },
      ]),
    ).toBe(mountWithOptions);
  });

  it("refuses to turn a tmpfs mount into an anonymous volume", () => {
    const source = `services:
  web:
    image: nginx
    volumes:
      - type: tmpfs
        target: /cache
`;
    expect(parseCompose(source).services[0].conflicts).toContain("volumes");
    // Rewriting any mount of that service used to drop `type` and emit `/cache`, which
    // compose then reads as an anonymous volume backed by disk storage.
    expect(
      setServiceVolumes(source, "web", [{ source: "data", target: "/data", readOnly: false }]),
    ).toBe(source);
  });

  it("keeps the long mount forms whose short form would mean something else", () => {
    // `source: data` with type bind is a relative host path; the short syntax reads it as
    // a named volume instead, and `type: volume` with a path source is not a volume name.
    const relativeBind =
      "services:\n  web:\n    image: nginx\n    volumes:\n      - type: bind\n        source: data\n        target: /data\n";
    expect(parseCompose(relativeBind).services[0].conflicts).toContain("volumes");
    const volumeWithHostPath =
      "services:\n  web:\n    image: nginx\n    volumes:\n      - type: volume\n        source: ./data\n        target: /data\n";
    expect(parseCompose(volumeWithHostPath).services[0].conflicts).toContain("volumes");
    const namedPipe =
      "services:\n  web:\n    image: nginx\n    volumes:\n      - type: npipe\n        source: \\\\.\\pipe\\x\n        target: /x\n";
    expect(parseCompose(namedPipe).services[0].conflicts).toContain("volumes");
  });

  it("edits the long mounts the short form represents exactly", () => {
    const bind =
      "services:\n  web:\n    image: nginx\n    volumes:\n      - type: bind\n        source: ./data\n        target: /data\n        read_only: true\n";
    expect(parseCompose(bind).services[0].conflicts).not.toContain("volumes");
    const rows = parseCompose(bind).services[0].volumes;
    expect(rows).toEqual([{ source: "./data", target: "/data", readOnly: true }]);
    const next = setServiceVolumes(bind, "web", [
      ...rows,
      { source: "/srv/x", target: "/x", readOnly: false },
    ]);
    expect(next).toContain("./data:/data:ro");
    expect(next).toContain("/srv/x:/x");

    const named =
      "services:\n  web:\n    image: nginx\n    volumes:\n      - type: volume\n        source: dbdata\n        target: /var/lib/db\n";
    expect(parseCompose(named).services[0].conflicts).not.toContain("volumes");
    expect(setServiceVolumes(named, "web", [])).not.toContain("dbdata");
  });

  it("refuses to flatten a network that carries options", () => {
    const source = `services:
  web:
    image: nginx
    networks:
      frontend:
        aliases: [web.local]
      back:
`;
    expect(parseCompose(source).services[0].conflicts).toContain("networks");
    // Dropping `back` used to rewrite the retained network as a bare name, deleting its
    // aliases — valid YAML, valid config, a different container.
    expect(setServiceNetworks(source, "web", ["back"])).toBe(source);
  });

  it("refuses to rewrite a port entry it cannot represent", () => {
    const source = `services:
  web:
    image: nginx
    ports:
      - target: 80
        published: "8080"
        name: web
`;
    expect(parseCompose(source).services[0].conflicts).toContain("ports");
    expect(setServicePorts(source, "web", [])).toBe(source);
  });

  it("keeps an inherited environment variable inherited", () => {
    const list = "services:\n  api:\n    image: node\n    environment:\n      - API_TOKEN\n      - PORT=3000\n";
    const rows = parseCompose(list).services[0].environment;
    expect(rows).toEqual([
      { key: "API_TOKEN", value: "", inherited: true },
      { key: "PORT", value: "3000", inherited: false },
    ]);
    const next = setServiceEnvironment(list, "api", [...rows, { key: "DEBUG", value: "1", inherited: false }], "list");
    expect(next).toContain("- API_TOKEN");
    // `API_TOKEN=` sets it empty, which stops compose reading it from the environment.
    expect(next).not.toContain("API_TOKEN=");

    const map = "services:\n  api:\n    image: node\n    environment:\n      API_TOKEN:\n      PORT: \"3000\"\n";
    const mapRows = parseCompose(map).services[0].environment;
    expect(mapRows[0].inherited).toBe(true);
    const mapNext = setServiceEnvironment(map, "api", mapRows, "map");
    // An empty map entry is written `API_TOKEN: null`; either spelling means "inherit".
    expect(mapNext).toMatch(/API_TOKEN: (null|)/);
    expect(mapNext).not.toContain('API_TOKEN: ""');
    expect(parseCompose(mapNext).services[0].environment[0].inherited).toBe(true);
  });

  it("keeps an argv command as argv", () => {
    const source = 'services:\n  web:\n    image: nginx\n    command: ["sh", "-c", "sleep 3600"]\n';
    const view = parseCompose(source).services[0];
    expect(view.commandStyle).toBe("list");
    expect(view.commandArgs).toEqual(["sh", "-c", "sleep 3600"]);
    // Writing a string over the list turns exec form into shell form: `sh` would get
    // `sleep` as its script and `7200` as a separate argument.
    expect(setServiceField(source, "web", "command", "sh -c sleep 7200")).toBe(source);
    const next = setServiceCommandArgs(source, "web", ["sh", "-c", "sleep 7200"]);
    expect(parseCompose(next).services[0].commandArgs).toEqual(["sh", "-c", "sleep 7200"]);
    // Argument boundaries survive: the third entry stays one entry, not two.
    expect(next).toContain("- sleep 7200");
  });

  it("writes an anonymous volume without an empty source", () => {
    const source = "services:\n  web:\n    image: nginx\n    volumes:\n      - /data\n";
    const view = parseCompose(source).services[0];
    expect(view.volumes).toEqual([{ source: "", target: "/data", readOnly: false }]);
    const next = setServiceVolumes(source, "web", [
      ...view.volumes,
      { source: "cache", target: "/cache", readOnly: true },
    ]);
    expect(next).toContain("- /data");
    // `:/data` is an empty source, which compose rejects — so one anonymous volume used
    // to make every mount edit unsavable.
    expect(next).not.toContain(":/data");
  });

  it("keeps a random host port a random host port", () => {
    expect(formatPort({ hostIp: "127.0.0.1", host: "", container: "80", protocol: "tcp" })).toBe(
      "127.0.0.1::80",
    );
    const source = "services:\n  web:\n    image: nginx\n    ports:\n      - 127.0.0.1::80\n";
    const view = parseCompose(source).services[0];
    expect(view.ports).toEqual([{ hostIp: "127.0.0.1", host: "", container: "80", protocol: "tcp" }]);
    expect(setServicePorts(source, "web", view.ports)).toBe(source);
  });

  it("will not write through an existing service when adding a new one", () => {
    const source = "services:\n  web:\n    image: nginx:1.27\n";
    // Typing the name of a service that is already there used to change that service.
    expect(addService(source, "web", "redis:7")).toBe(source);
    // And a blank image used to be filled in with one nobody chose.
    expect(addService(source, "api", "")).toBe(source);
    const next = addService(source, "api", " redis:7 ");
    expect(parseCompose(next).services.map((service) => service.name)).toEqual(["web", "api"]);
    expect(next).toContain("image: redis:7");
  });
});

/**
 * Two of the review findings were about the guard itself being wrong, which is worse than
 * having none: an ordinary declaration was reported as uneditable, and an argument list was
 * normalised into a different command.
 */
describe("arguments and network spellings", () => {
  it("writes arguments exactly as typed, spaces and repeats included", () => {
    const source = 'services:\n  web:\n    image: nginx\n    command: ["sleep", "3600"]\n';
    const renamed = setServiceCommandArgs(source, "web", ["sleep ", "7200"]);
    // Trimming here would fuse the next characters into the previous argument.
    expect(parseCompose(renamed).services[0].commandArgs).toEqual(["sleep ", "7200"]);
    const repeated = setServiceCommandArgs(source, "web", ["nginx", "-g", "a", "-g", "b"]);
    expect(parseCompose(repeated).services[0].commandArgs).toEqual(["nginx", "-g", "a", "-g", "b"]);
  });

  it("removes the command only when there are no rows, and keeps explicit empty arguments", () => {
    const source = 'services:\n  web:\n    image: nginx\n    command: ["sleep"]\n';
    expect(setServiceCommandArgs(source, "web", [])).toBe(
      "services:\n  web:\n    image: nginx\n",
    );
    // `sh -c ""` is a valid exec-form command: an empty argument must not be mistaken for
    // an unfinished editor row and silently dropped when another argument is edited.
    const emptyArgs = setServiceCommandArgs(source, "web", ["sh", "-c", "", "echo hello"]);
    expect(parseCompose(emptyArgs).services[0].commandArgs).toEqual([
      "sh",
      "-c",
      "",
      "echo hello",
    ]);
  });

  it("does not lock an ordinary network declaration", () => {
    const spellings = [
      "services:\n  web:\n    image: nginx\n    networks:\n      frontend:\n      back:\n",
      "services:\n  web:\n    image: nginx\n    networks:\n      - frontend\n      - back\n",
      "services:\n  web:\n    image: nginx\n    networks:\n      frontend: {}\n",
    ];
    for (const source of spellings) {
      const view = parseCompose(source).services[0];
      expect(view.conflicts).not.toContain("networks");
      expect(view.networks).toContain("frontend");
      // The map form's values are a network's options, not entries: running them through
      // the entry checker reported every plain `frontend:` as uneditable.
      expect(setServiceNetworks(source, "web", ["frontend"])).not.toBe(source);
    }
  });
});
