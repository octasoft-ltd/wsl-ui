import { describe, expect, it } from "vitest";
import { emptyModel, parseDaemonConfig, serializeDaemonConfig } from "./daemonFields";

const read = (text: string) => JSON.parse(text) as Record<string, unknown>;

describe("parseDaemonConfig", () => {
  it("reports a file the form cannot represent instead of pretending it is empty", () => {
    // The old preset button silently did nothing in exactly this case.
    expect(parseDaemonConfig("{ mirrors: ").error).toBe("invalidJson");
    expect(parseDaemonConfig("[]").error).toBe("notAnObject");
    expect(parseDaemonConfig("  ").error).toBeNull();
    expect(parseDaemonConfig("").empty).toBe(true);
  });

  it("reads the modelled keys", () => {
    const model = parseDaemonConfig(
      JSON.stringify({
        "registry-mirrors": ["https://a.example", "https://b.example"],
        "insecure-registries": ["insecure:5000"],
        dns: ["1.1.1.1"],
        "log-driver": "json-file",
        "log-opts": { "max-size": "10m", "max-file": "3" },
        "live-restore": true,
        "data-root": "/mnt/docker",
      }),
    );
    expect(model.error).toBeNull();
    expect(model.fields.registryMirrors).toEqual(["https://a.example", "https://b.example"]);
    expect(model.fields.logMaxSize).toBe("10m");
    expect(model.fields.liveRestore).toBe("on");
    expect(model.fields.dataRoot).toBe("/mnt/docker");
    expect(model.knownPresent).toHaveLength(7);
    expect(Object.keys(model.other)).toEqual([]);
  });
});

describe("serializeDaemonConfig", () => {
  it("keeps unmodelled keys, and extra log-opts entries, byte-for-byte", () => {
    // This is the whole point of the form: editing one field must not rewrite the
    // rest of the file the user set up by hand.
    const text = JSON.stringify({
      "authorization-plugins": ["crd"],
      "registry-mirrors": ["https://kept"],
      "log-opts": { "max-size": "10m", tag: "{{.ImageName}}", labels: "[a,b]" },
      "default-shm-size": 67108864,
    });
    const model = parseDaemonConfig(text);
    expect(read(serializeDaemonConfig(model))).toEqual(read(text));
  });

  it("omits fields the form leaves empty rather than writing nulls", () => {
    const model = parseDaemonConfig('{"data-root":"/srv/docker"}');
    model.fields.registryMirrors = [];
    model.fields.liveRestore = "unset";
    const out = read(serializeDaemonConfig(model));
    expect(out).toEqual({ "data-root": "/srv/docker" });
    expect("registry-mirrors" in out).toBe(false);
    expect("live-restore" in out).toBe(false);
  });

  it("writes live-restore false when the user turns it off explicitly", () => {
    const model = parseDaemonConfig('{"live-restore":true}');
    model.fields.liveRestore = "off";
    expect(read(serializeDaemonConfig(model))["live-restore"]).toBe(false);
  });

  it("leaves values it cannot model untouched", () => {
    const text = '{"dns": 5, "iptables": false, "log-opts": "raw"}';
    const model = parseDaemonConfig(text);
    // `dns: 5` and a string `log-opts` are not form-editable, so they must survive
    // a round trip exactly, and `dns` must not appear as an empty list.
    expect(model.fields.dns).toEqual([]);
    expect(read(serializeDaemonConfig(model))).toEqual(read(text));
  });

  it("produces an empty object for an empty model", () => {
    expect(serializeDaemonConfig(emptyModel())).toBe("{}\n");
  });
});
