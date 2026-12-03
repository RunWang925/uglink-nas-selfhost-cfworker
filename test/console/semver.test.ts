import { describe, expect, it } from 'vitest';
import { compareVersions } from '../../src/lib/semver';

describe('compareVersions', () => {
  it('treats equal versions as 0', () => {
    expect(compareVersions('v1.3.15', 'v1.3.15')).toBe(0);
    expect(compareVersions('1.3.15', 'v1.3.15')).toBe(0);
  });

  it('compares segments numerically, not lexically', () => {
    expect(compareVersions('v1.3.9', 'v1.3.15')).toBe(-1);
    expect(compareVersions('v1.3.15', 'v1.3.9')).toBe(1);
    expect(compareVersions('v1.2.99', 'v1.3.0')).toBe(-1);
    expect(compareVersions('v1.9.0', 'v2.0.0')).toBe(-1);
  });

  it('treats missing segments as zero', () => {
    expect(compareVersions('v1.3', 'v1.3.0')).toBe(0);
    expect(compareVersions('v1', 'v1.0.0')).toBe(0);
  });

  it('handles malformed input defensively', () => {
    expect(compareVersions('', 'v0.0.1')).toBe(-1);
    expect(compareVersions('vX.Y.Z', 'v1.3.15')).toBe(-1);
  });
});
