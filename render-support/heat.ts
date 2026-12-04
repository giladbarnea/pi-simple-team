/** A theme that can also report each token's live foreground escape, as Pi's `Theme` does. */
export interface HeatTheme {
	fg(token: string, text: string): string;
	getFgAnsi?(token: string): string;
	getColorMode?(): string;
}

type Rgb = readonly [number, number, number];
type HeatStop = { at: number; token: string; quiet?: boolean };

/** Quiet at empty, loud at full. Mirrors the context ramp of the `custom-footer` extension. */
const CONTEXT_HEAT_STOPS: readonly HeatStop[] = [
	{ at: 0, token: "success", quiet: true },
	{ at: 40, token: "success" },
	{ at: 70, token: "warning" },
	{ at: 100, token: "error" },
];
const QUIET_BLEND = 0.38;
const GAUGE_GLYPHS = "▁▂▃▄▅▆▇█";

/** @example contextGauge(16) // "▂" */
export function contextGauge(percent: number): string {
	return GAUGE_GLYPHS[Math.min(GAUGE_GLYPHS.length - 1, Math.floor(percent / (100 / GAUGE_GLYPHS.length)))]!;
}

function tokenRgb(theme: HeatTheme, token: string): Rgb | undefined {
	const match = theme.getFgAnsi?.(token).match(/\x1b\[38;2;(\d+);(\d+);(\d+)m/);
	return match ? [Number(match[1]), Number(match[2]), Number(match[3])] : undefined;
}

/** @example blendRgb([0, 0, 0], [100, 200, 50], 0.5) // [50, 100, 25] */
function blendRgb(start: Rgb, end: Rgb, ratio: number): Rgb {
	return [0, 1, 2].map((channel) => Math.round(start[channel]! + (end[channel]! - start[channel]!) * ratio)) as unknown as Rgb;
}

function stopRgb(theme: HeatTheme, stop: HeatStop): Rgb | undefined {
	const base = tokenRgb(theme, stop.token);
	if (!stop.quiet) return base;
	const dim = tokenRgb(theme, "dim");
	return base && dim ? blendRgb(base, dim, QUIET_BLEND) : undefined;
}

const linear = (channel: number): number => (channel / 255 <= 0.04045 ? channel / 255 / 12.92 : ((channel / 255 + 0.055) / 1.055) ** 2.4);
const encode = (value: number): number => Math.round(255 * Math.min(1, value <= 0.0031308 ? value * 12.92 : 1.055 * value ** (1 / 2.4) - 0.055));

/** OKLab lightness. Scaling a color's linear channels by `k` scales it by `cbrt(k)`. */
function lightness(rgb: Rgb): number {
	const [red, green, blue] = rgb.map(linear) as [number, number, number];
	const long = Math.cbrt(0.4122214708 * red + 0.5363325363 * green + 0.0514459929 * blue);
	const medium = Math.cbrt(0.2119034982 * red + 0.6806995451 * green + 0.1073969566 * blue);
	const short = Math.cbrt(0.0883024619 * red + 0.2817188376 * green + 0.6299787005 * blue);
	return 0.2104542553 * long + 0.793617785 * medium - 0.0040720468 * short;
}

/**
 * Colors `text` in `hueToken`'s hue at `toneToken`'s OKLab lightness. Without truecolor theme values, it uses `hueToken` as is.
 * @example toneOf({ fg: (_token, text) => text, getFgAnsi: (token) => token === "muted" ? "\x1b[38;2;118;118;118m" : "\x1b[38;2;86;182;194m" }, "mdCode", "muted", "x") // "\x1b[38;2;60;130;139mx\x1b[39m"
 */
export function toneOf(theme: HeatTheme, hueToken: string, toneToken: string, text: string): string {
	const hue = tokenRgb(theme, hueToken);
	const tone = tokenRgb(theme, toneToken);
	if (theme.getColorMode?.() === "256color" || !hue || !tone) return theme.fg(hueToken, text);
	const scale = (lightness(tone) / lightness(hue)) ** 3;
	const [red, green, blue] = hue.map((channel) => encode(linear(channel) * scale));
	return `\x1b[38;2;${red};${green};${blue}m${text}\x1b[39m`;
}

/**
 * Colors `text` by where `percent` sits on the context ramp. Without truecolor theme values
 * (a 256-color terminal or palette-index tokens), it uses the nearest stop's token instead of a blend.
 */
export function contextHeat(theme: HeatTheme, percent: number, text: string): string {
	const value = Math.min(100, Math.max(0, percent));
	const upper = Math.max(1, CONTEXT_HEAT_STOPS.findIndex((stop) => stop.at >= value));
	const low = CONTEXT_HEAT_STOPS[upper - 1]!;
	const high = CONTEXT_HEAT_STOPS[upper]!;
	const lowRgb = stopRgb(theme, low);
	const highRgb = stopRgb(theme, high);
	if (theme.getColorMode?.() === "256color" || !lowRgb || !highRgb) {
		const nearest = value - low.at <= high.at - value ? low : high;
		return theme.fg(nearest.token, text);
	}
	const [red, green, blue] = blendRgb(lowRgb, highRgb, (value - low.at) / (high.at - low.at));
	return `\x1b[38;2;${red};${green};${blue}m${text}\x1b[39m`;
}
