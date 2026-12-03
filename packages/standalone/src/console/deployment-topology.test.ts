import { afterEach, describe, expect, it, vi } from "vitest";
import { currentDeploymentTopology, deploymentTopology } from "./deployment-topology";

function setRuntimeConfig(config: Record<string, unknown> | undefined) {
  Object.defineProperty(window, "__KUBERNAUT_CONFIG__", { value: config, configurable: true, writable: true });
}

describe("UT-CONSOLE-169-040: deployment topology fails closed (N04)", () => {
  it("keeps an explicit fleet authoritative even with one visible cluster", () => {
    expect(deploymentTopology("fleet")).toBe("fleet");
  });

  it("only local mode is local", () => {
    expect(deploymentTopology("local")).toBe("local");
  });

  it("unknown or absent mode never silently becomes local", () => {
    expect(deploymentTopology(undefined)).toBe("unknown");
    expect(deploymentTopology(null)).toBe("unknown");
  });
});

describe("UT-CONSOLE-226-001: chart-templated deployment mode input (#226)", () => {
  afterEach(() => {
    setRuntimeConfig(undefined);
  });

  it("resolves fleet from the runtime-config field", () => {
    setRuntimeConfig({ deploymentMode: "fleet" });
    expect(currentDeploymentTopology()).toBe("fleet");
  });

  it("resolves local from the runtime-config field", () => {
    setRuntimeConfig({ deploymentMode: "local" });
    expect(currentDeploymentTopology()).toBe("local");
  });

  it("keeps unknown for an absent field — never a silent local default", () => {
    setRuntimeConfig({ enableRawThinking: true });
    expect(currentDeploymentTopology()).toBe("unknown");
    setRuntimeConfig(undefined);
    expect(currentDeploymentTopology()).toBe("unknown");
  });

  it("keeps unknown for unrecognized or malformed values", () => {
    for (const mode of ["Fleet", "local-mode", "", "single", "true", 1, null]) {
      setRuntimeConfig({ deploymentMode: mode });
      expect(currentDeploymentTopology()).toBe("unknown");
    }
  });
});
