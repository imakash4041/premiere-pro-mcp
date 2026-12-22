import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { getEffectsTools } from "../../src/tools/effects.js";
import {
  applyHueDesaturation,
  buildHueDesaturationCube,
  evaluateSampleColors,
  hueKey,
  parseHueDesaturationSettings,
} from "../../src/ai/hue-desaturation-lut.js";
import { capabilitiesForToolInvocation, toolMayChangeState } from "../../src/security/capabilities.js";

type Result = { success: boolean; error?: string; data?: Record<string, any> };
const tool = getEffectsTools({ tempDir: "/tmp/test" }).create_hue_desaturation_lut;
const call = (args: Record<string, unknown>) => tool.handler(args) as Promise<Result>;

const dirs: string[] = [];
const tempDir = () => { const dir = mkdtempSync(join(tmpdir(), "hue-lut-test-")); dirs.push(dir); return dir; };
afterEach(() => { for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true }); });

// Mint wall key measured on a real clip: wall hue 247-274 and ~183, chroma <= 17.
const WALL_KEY = { hue_start_degrees: 172, hue_end_degrees: 300, desaturation: 0.88, chroma_fade_start: 26, chroma_fade_end: 40 };
const MINT_WALL = [212, 225, 225], LIME_WALL = [226, 228, 213], SKIN = [178, 134, 119], GOLD = [212, 160, 40];

describe("hue desaturation math", () => {
  it("places reference colors at their vectorscope angles", () => {
    const settings = parseHueDesaturationSettings(WALL_KEY);
    expect(hueKey([1, 0, 0], settings).hueDegrees).toBeCloseTo(102.9, 0);
    expect(hueKey([0, 1, 0], settings).hueDegrees).toBeCloseTo(229.7, 0);
    expect(hueKey([0, 0, 1], settings).hueDegrees).toBeCloseTo(354.8, 0);
    expect(hueKey([178 / 255, 134 / 255, 119 / 255], settings).hueDegrees).toBeGreaterThan(110);
    expect(hueKey([178 / 255, 134 / 255, 119 / 255], settings).hueDegrees).toBeLessThan(135);
  });

  it("neutralises the keyed wall and leaves skin and saturated gold untouched", () => {
    const settings = parseHueDesaturationSettings(WALL_KEY);
    const [mint, lime, skin, gold] = evaluateSampleColors([MINT_WALL, LIME_WALL, SKIN, GOLD], settings);
    expect(mint.keyWeight).toBe(1);
    expect(Math.max(...mint.output) - Math.min(...mint.output)).toBeLessThanOrEqual(2);
    expect(Math.max(...lime.output) - Math.min(...lime.output)).toBeLessThanOrEqual(3);
    expect(skin).toMatchObject({ keyWeight: 0, output: SKIN, maxChannelChange: 0 });
    expect(gold).toMatchObject({ keyWeight: 0, output: GOLD, maxChannelChange: 0 });
  });

  it("preserves luma, feathers the arc edges, and wraps through 360", () => {
    const settings = parseHueDesaturationSettings({ hue_start_degrees: 340, hue_end_degrees: 20, softness_degrees: 10, desaturation: 1 });
    const blue: [number, number, number] = [0.2, 0.2, 0.8];
    const out = applyHueDesaturation(blue, settings);
    expect(hueKey(blue, settings).weight).toBe(1);
    expect(out[0]).toBeCloseTo(out[1], 6);
    expect(out[1]).toBeCloseTo(out[2], 6);
    expect(out[0]).toBeCloseTo(hueKey(blue, settings).luma, 6);
    expect(hueKey([1, 0, 0], settings).weight).toBe(0);
    const feather = parseHueDesaturationSettings({ hue_start_degrees: 234.7, hue_end_degrees: 300, softness_degrees: 10 });
    const weight = hueKey([0, 1, 0], feather).weight;
    expect(weight).toBeGreaterThan(0.4);
    expect(weight).toBeLessThan(0.7);
  });

  it("writes a well-formed cube with red varying fastest and an identity outside the key", () => {
    const settings = parseHueDesaturationSettings({ ...WALL_KEY, lut_size: 17, title: "Wall fix" });
    const lines = buildHueDesaturationCube(settings).trimEnd().split("\n");
    expect(lines.slice(0, 4)).toEqual(['TITLE "Wall fix"', "LUT_3D_SIZE 17", "DOMAIN_MIN 0.0 0.0 0.0", "DOMAIN_MAX 1.0 1.0 1.0"]);
    expect(lines).toHaveLength(4 + 17 ** 3);
    expect(lines[4]).toBe("0.000000 0.000000 0.000000");
    expect(lines[5]).toBe("0.062500 0.000000 0.000000");
    expect(lines[lines.length - 1]).toBe("1.000000 1.000000 1.000000");
  });

  it("rejects invalid settings", () => {
    expect(() => parseHueDesaturationSettings({ hue_end_degrees: 10 })).toThrow(/hue_start_degrees/);
    expect(() => parseHueDesaturationSettings({ hue_start_degrees: "1; rm", hue_end_degrees: 10 })).toThrow(/hue_start_degrees/);
    expect(() => parseHueDesaturationSettings({ hue_start_degrees: 10, hue_end_degrees: 370 })).toThrow(/hue_end_degrees/);
    expect(() => parseHueDesaturationSettings({ hue_start_degrees: 10, hue_end_degrees: 10 })).toThrow(/must differ/);
    expect(() => parseHueDesaturationSettings({ hue_start_degrees: 0, hue_end_degrees: 300, softness_degrees: 40 })).toThrow(/360 degrees/);
    expect(() => parseHueDesaturationSettings({ ...WALL_KEY, chroma_fade_end: undefined })).toThrow(/both chroma_fade_start/);
    expect(() => parseHueDesaturationSettings({ ...WALL_KEY, chroma_fade_end: 20 })).toThrow(/greater than/);
    expect(() => parseHueDesaturationSettings({ ...WALL_KEY, lut_size: 20 })).toThrow(/lut_size/);
    expect(() => parseHueDesaturationSettings({ ...WALL_KEY, desaturation: 2 })).toThrow(/desaturation/);
    expect(() => parseHueDesaturationSettings({ ...WALL_KEY, title: 'x"\nLUT_3D_SIZE 2' })).toThrow(/title/);
    const settings = parseHueDesaturationSettings(WALL_KEY);
    expect(() => evaluateSampleColors("no", settings)).toThrow(/sample_colors/);
    expect(() => evaluateSampleColors([[1, 2]], settings)).toThrow(/triple/);
    expect(() => evaluateSampleColors([[1, 2, 999]], settings)).toThrow(/sample_colors\[0\]\[2\]/);
    expect(() => evaluateSampleColors(Array.from({ length: 33 }, () => [1, 2, 3]), settings)).toThrow(/at most 32/);
    expect(evaluateSampleColors(undefined, settings)).toEqual([]);
  });
});

describe("create_hue_desaturation_lut", () => {
  it("describes every parameter and previews without writing", async () => {
    for (const [name, schema] of Object.entries(tool.parameters.properties)) expect((schema as { description?: string }).description, name).toBeTruthy();
    const result = await call({ ...WALL_KEY, sample_colors: [MINT_WALL, SKIN] });
    expect(result.success).toBe(true);
    expect(result.data).toMatchObject({ written: false, settings: { lutSize: 33, softnessDegrees: 10, chromaFade: [26, 40] } });
    expect(result.data?.samples).toHaveLength(2);
    expect(result.data?.samples[1].keyWeight).toBe(0);
    expect(result.data?.outputPath).toBeUndefined();
  });

  it("writes a new cube, reads it back, and never overwrites", async () => {
    const outputPath = join(tempDir(), "wall.cube");
    const result = await call({ ...WALL_KEY, lut_size: 17, output_path: outputPath });
    expect(result).toMatchObject({ success: true, data: { written: true, verified: true, outputPath, entries: 4913 } });
    const text = readFileSync(outputPath, "utf8");
    expect(text.startsWith('TITLE "Hue desaturation"\nLUT_3D_SIZE 17\n')).toBe(true);
    expect(result.data?.sizeBytes).toBe(Buffer.byteLength(text));
    const again = await call({ ...WALL_KEY, output_path: outputPath });
    expect(again).toMatchObject({ success: false, error: expect.stringMatching(/already exists/) });
    expect(readFileSync(outputPath, "utf8")).toBe(text);
  });

  it("refuses bad paths and bad arguments without writing", async () => {
    const dir = tempDir();
    expect(await call({ ...WALL_KEY, output_path: "relative.cube" })).toMatchObject({ success: false, error: expect.stringMatching(/absolute path ending in \.cube/) });
    expect(await call({ ...WALL_KEY, output_path: join(dir, "wall.txt") })).toMatchObject({ success: false, error: expect.stringMatching(/\.cube/) });
    expect(await call({ ...WALL_KEY, output_path: 5 })).toMatchObject({ success: false });
    expect(await call({ ...WALL_KEY, output_path: join(dir, "missing", "wall.cube") })).toMatchObject({ success: false, error: expect.stringMatching(/folder must already exist/) });
    const blocked = join(dir, "bad.cube");
    expect(await call({ hue_start_degrees: 10, hue_end_degrees: 10, output_path: blocked })).toMatchObject({ success: false, error: expect.stringMatching(/must differ/) });
    expect(existsSync(blocked)).toBe(false);
    expect(await call({ ...WALL_KEY, sample_colors: [[1, 2]] })).toMatchObject({ success: false, error: expect.stringMatching(/triple/) });
    writeFileSync(join(dir, "keep.cube"), "keep");
    expect(readFileSync(join(dir, "keep.cube"), "utf8")).toBe("keep");
  });

  it("needs filesystem authority only when it writes", () => {
    expect(capabilitiesForToolInvocation("create_hue_desaturation_lut", WALL_KEY)).toEqual(["inspect"]);
    expect(capabilitiesForToolInvocation("create_hue_desaturation_lut", { ...WALL_KEY, output_path: "/approved/wall.cube" })).toEqual(["inspect", "filesystem"]);
    expect(toolMayChangeState("create_hue_desaturation_lut")).toBe(true);
  });
});
