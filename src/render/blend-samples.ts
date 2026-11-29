/** GPU time per fixed render, in milliseconds. The pairs alternate their submission order. */
export type BlendPair = readonly [off: number, on: number];

export type BlendStatistics =
  | { status: "complete"; off: number; on: number; extra: number; percent: number }
  | { status: "unstable" | "belowPrecision" };

function median(values: readonly number[]): number {
  const sorted = [...values].sort((a, b) => a - b);
  const i = sorted.length >> 1;
  return sorted.length % 2 ? sorted[i]! : (sorted[i - 1]! + sorted[i]!) / 2;
}

export function summarizeBlendSamples(pairs: readonly BlendPair[]): BlendStatistics {
  if (pairs.length < 8 || pairs.some((pair) => pair.some((n) => !Number.isFinite(n) || n < 0)))
    return { status: "unstable" };

  const off = pairs.map(([a]) => a);
  const on = pairs.map(([, b]) => b);
  const deltas = pairs.map(([a, b]) => b - a);
  const a = median(off);
  const b = median(on);
  const extra = b - a;
  const delta = median(deltas);
  const mad = (values: number[], center: number) => median(values.map((n) => Math.abs(n - center)));
  const noisy = (values: number[], center: number) => {
    const tolerance = Math.max(0.02, center * 0.2);
    return values.filter((n) => Math.abs(n - center) > tolerance).length > values.length / 4;
  };
  // A cache or clock effect correlated with submission order can bias the comparison.
  const orderGap = Math.abs(median(deltas.filter((_, i) => i % 2 === 0)) - median(deltas.filter((_, i) => i % 2)));
  if (noisy(off, a) || noisy(on, b) || orderGap > Math.max(0.04, Math.abs(extra) * 0.4)) return { status: "unstable" };
  const noise = Math.max(0.02, a * 0.001, 3 * mad(deltas, delta), 2 * (mad(off, a) + mad(on, b)));
  if (a < 0.05 || extra <= noise || delta <= noise) return { status: "belowPrecision" };
  return { status: "complete", off: a, on: b, extra, percent: (extra / a) * 100 };
}
