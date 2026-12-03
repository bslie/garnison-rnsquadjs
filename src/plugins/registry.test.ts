import { describe, expect, it } from 'vitest';
import { nativeManifest } from './registry';

describe('plugin registry', () => {
  it('starts panelBridge before every other native plugin', () => {
    expect(nativeManifest[0].name).toBe('panelBridge');
  });

  it('has no two native plugins with one name', () => {
    const names = nativeManifest.map((plugin) => plugin.name);
    expect(new Set(names).size).toBe(names.length);
  });
});
