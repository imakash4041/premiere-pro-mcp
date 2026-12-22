/**
 * Hue-keyed desaturation ("HSL secondary") as a 3D LUT.
 *
 * Neutralises one hue family, such as a tinted wall, without a global white
 * balance shift that would also move skin and neutral clothing. The key is a
 * vectorscope angle on Rec.709 Cb/Cr (Cb on the x axis, Cr on the y axis),
 * optionally limited to low-chroma pixels so saturated subjects of a similar
 * hue stay untouched. Pure computation: no host or filesystem access.
 */

export const HUE_LUT_SIZES = [17, 33, 65] as const;
export const MAX_SAMPLE_COLORS = 32;
export const MAX_LUT_TITLE_LENGTH = 80;

/** Approximate vectorscope angles of saturated references, for tool guidance. */
export const VECTORSCOPE_REFERENCE_DEGREES = {
  magenta: 50,
  red: 103,
  skinToneLine: 123,
  yellow: 175,
  green: 230,
  cyan: 283,
  blue: 355,
} as const;

export interface HueDesaturationSettings {
  hueStartDegrees: number;
  hueEndDegrees: number;
  softnessDegrees: number;
  desaturation: number;
  /** [start, end] in 8-bit Cb/Cr chroma units; the key fades to zero across it. Null keys every chroma. */
  chromaFade: readonly [number, number] | null;
  lutSize: (typeof HUE_LUT_SIZES)[number];
  title: string;
}

const LUMA = [0.2126, 0.7152, 0.0722] as const;

function finiteNumber(value: unknown, name: string, min: number, max: number): number {
  if (typeof value !== "number" || !Number.isFinite(value) || value < min || value > max) {
    throw new Error(`${name} must be a number from ${min} through ${max}`);
  }
  return value;
}

export function parseHueDesaturationSettings(args: Record<string, unknown>): HueDesaturationSettings {
  const hueStartDegrees = finiteNumber(args.hue_start_degrees, "hue_start_degrees", 0, 360) % 360;
  const hueEndDegrees = finiteNumber(args.hue_end_degrees, "hue_end_degrees", 0, 360) % 360;
  const softnessDegrees = args.softness_degrees === undefined ? 10 : finiteNumber(args.softness_degrees, "softness_degrees", 1, 60);
  const desaturation = args.desaturation === undefined ? 0.85 : finiteNumber(args.desaturation, "desaturation", 0, 1);
  const arc = (hueEndDegrees - hueStartDegrees + 360) % 360;
  if (arc === 0) throw new Error("hue_start_degrees and hue_end_degrees must differ");
  if (arc + 2 * softnessDegrees > 360) throw new Error("The hue range plus softness on both sides must not exceed 360 degrees");
  const hasStart = args.chroma_fade_start !== undefined, hasEnd = args.chroma_fade_end !== undefined;
  if (hasStart !== hasEnd) throw new Error("Provide both chroma_fade_start and chroma_fade_end, or neither");
  let chromaFade: readonly [number, number] | null = null;
  if (hasStart) {
    const start = finiteNumber(args.chroma_fade_start, "chroma_fade_start", 0, 180);
    const end = finiteNumber(args.chroma_fade_end, "chroma_fade_end", 0, 180);
    if (end <= start) throw new Error("chroma_fade_end must be greater than chroma_fade_start");
    chromaFade = [start, end];
  }
  const lutSize = (args.lut_size ?? 33) as (typeof HUE_LUT_SIZES)[number];
  if (!HUE_LUT_SIZES.includes(lutSize)) throw new Error(`lut_size must be one of ${HUE_LUT_SIZES.join(", ")}`);
  const title = args.title === undefined ? "Hue desaturation" : args.title;
  if (typeof title !== "string" || !/^[A-Za-z0-9][A-Za-z0-9 _.\-]{0,79}$/.test(title)) {
    throw new Error(`title must be 1-${MAX_LUT_TITLE_LENGTH} letters, digits, spaces, dots, hyphens, or underscores`);
  }
  return { hueStartDegrees, hueEndDegrees, softnessDegrees, desaturation, chromaFade, lutSize, title };
}

/** Key weight (0..1), vectorscope angle, and 8-bit chroma for one normalized RGB color. */
export function hueKey(rgb: readonly [number, number, number], settings: HueDesaturationSettings): { weight: number; hueDegrees: number; chroma: number; luma: number } {
  const luma = rgb[0] * LUMA[0] + rgb[1] * LUMA[1] + rgb[2] * LUMA[2];
  const cb = (rgb[2] - luma) / 1.8556, cr = (rgb[0] - luma) / 1.5748;
  const chroma = Math.hypot(cb, cr) * 255;
  const hueDegrees = (Math.atan2(cr, cb) * 180 / Math.PI + 360) % 360;
  const arc = (settings.hueEndDegrees - settings.hueStartDegrees + 360) % 360;
  const relative = (hueDegrees - settings.hueStartDegrees + 360) % 360;
  const outside = relative <= arc ? 0 : Math.min(relative - arc, 360 - relative);
  let weight = Math.max(0, 1 - outside / settings.softnessDegrees);
  if (settings.chromaFade) {
    const [start, end] = settings.chromaFade;
    weight *= 1 - Math.min(1, Math.max(0, (chroma - start) / (end - start)));
  }
  return { weight, hueDegrees, chroma, luma };
}

/** Apply the desaturation to one normalized RGB color (exact, not LUT-interpolated). */
export function applyHueDesaturation(rgb: readonly [number, number, number], settings: HueDesaturationSettings): [number, number, number] {
  const { weight, luma } = hueKey(rgb, settings);
  const saturation = 1 - settings.desaturation * weight;
  const clamp = (value: number) => Math.min(1, Math.max(0, value));
  return [clamp(luma + (rgb[0] - luma) * saturation), clamp(luma + (rgb[1] - luma) * saturation), clamp(luma + (rgb[2] - luma) * saturation)];
}

/** Adobe/Resolve .cube text: red varies fastest, then green, then blue. */
export function buildHueDesaturationCube(settings: HueDesaturationSettings): string {
  const size = settings.lutSize;
  const lines = [`TITLE "${settings.title}"`, `LUT_3D_SIZE ${size}`, "DOMAIN_MIN 0.0 0.0 0.0", "DOMAIN_MAX 1.0 1.0 1.0"];
  for (let b = 0; b < size; b++) {
    for (let g = 0; g < size; g++) {
      for (let r = 0; r < size; r++) {
        const out = applyHueDesaturation([r / (size - 1), g / (size - 1), b / (size - 1)], settings);
        lines.push(`${out[0].toFixed(6)} ${out[1].toFixed(6)} ${out[2].toFixed(6)}`);
      }
    }
  }
  return lines.join("\n") + "\n";
}

export interface SampleColorReport {
  input: [number, number, number];
  output: [number, number, number];
  hueDegrees: number;
  chroma: number;
  keyWeight: number;
  maxChannelChange: number;
}

/** Evaluate caller-measured 8-bit RGB patches (wall, skin, product) so the key can be checked before any render. */
export function evaluateSampleColors(value: unknown, settings: HueDesaturationSettings): SampleColorReport[] {
  if (value === undefined) return [];
  if (!Array.isArray(value) || value.length > MAX_SAMPLE_COLORS) throw new Error(`sample_colors must be an array of at most ${MAX_SAMPLE_COLORS} [r, g, b] triples`);
  return value.map((entry, index) => {
    if (!Array.isArray(entry) || entry.length !== 3) throw new Error(`sample_colors[${index}] must be an [r, g, b] triple`);
    const input = entry.map((channel, c) => finiteNumber(channel, `sample_colors[${index}][${c}]`, 0, 255)) as [number, number, number];
    const normalized: [number, number, number] = [input[0] / 255, input[1] / 255, input[2] / 255];
    const key = hueKey(normalized, settings);
    const output = applyHueDesaturation(normalized, settings).map(channel => Math.round(channel * 255)) as [number, number, number];
    return {
      input,
      output,
      hueDegrees: Math.round(key.hueDegrees * 10) / 10,
      chroma: Math.round(key.chroma * 10) / 10,
      keyWeight: Math.round(key.weight * 1000) / 1000,
      maxChannelChange: Math.max(...output.map((channel, c) => Math.abs(channel - Math.round(input[c])))),
    };
  });
}
