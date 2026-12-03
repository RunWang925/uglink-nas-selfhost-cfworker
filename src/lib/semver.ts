/**
 * Numeric-aware comparison for SELFHOST version strings like "v1.3.15".
 * String comparison would rank v1.3.9 above v1.3.15, so segments are
 * compared as numbers. Non-numeric suffixes are ignored.
 */
export function compareVersions(a: string, b: string): number {
  const parse = (value: string): number[] => {
    const cleaned = value.trim().toLowerCase().replace(/^v/u, '');
    const [major, minor, patch] = cleaned.split('.');
    return [
      Number.parseInt(major ?? '0', 10) || 0,
      Number.parseInt(minor ?? '0', 10) || 0,
      Number.parseInt(patch ?? '0', 10) || 0
    ];
  };
  const left = parse(a);
  const right = parse(b);
  for (let i = 0; i < 3; i += 1) {
    const x = left[i] ?? 0;
    const y = right[i] ?? 0;
    if (x !== y) return x < y ? -1 : 1;
  }
  return 0;
}
