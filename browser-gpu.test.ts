import { expect, test } from "bun:test";
import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { gpuFlags } from "./browser";

const dir = mkdtempSync(join(tmpdir(), "gpu-")), node = join(dir, "node"), empty = mkdtempSync(join(tmpdir(), "gpu-"));
writeFileSync(node, ""); writeFileSync(join(dir, "radeon_icd.json"), "{}");
test("no graphics card: no flags", () => expect(gpuFlags(join(dir, "missing"), dir)).toEqual([]));
test("a card without a Vulkan driver: no flags", () => { expect(gpuFlags(node, empty)).toEqual([]); expect(gpuFlags(node, join(dir, "missing"))).toEqual([]); });
test("a card and a driver: Vulkan", () => expect(gpuFlags(node, dir)).toContain("--use-angle=vulkan"));
