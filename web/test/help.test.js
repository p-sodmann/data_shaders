import { describe, it, expect } from 'vitest';
import { REGISTRY, resolveOptions } from '../src/instruments/registry.js';
import { HELP, panelHelp } from '../src/instruments/help.js';

describe('module help', () => {
  it('has a card for every panel type, and none for a type that is gone', () => {
    expect(Object.keys(HELP).sort()).toEqual(Object.keys(REGISTRY).sort());
  });

  it('gives every type, under every enum option, what it shows and how to read it', () => {
    for (const [type, def] of Object.entries(REGISTRY)) {
      const variants = [{}];
      for (const [k, spec] of Object.entries(def.options)) {
        if (spec.type === 'enum') for (const v of spec.values) variants.push({ [k]: v });
      }
      for (const o of variants) {
        const h = panelHelp(type, resolveOptions(def, o));
        expect(h.shows, type).toMatch(/\S/);
        expect(h.read.length, type).toBeGreaterThan(0);
      }
    }
  });

  it('follows the options where they change what is shown', () => {
    expect(panelHelp('readout', { signal: 'errors' }).shows).toMatch(/failed/);
    expect(panelHelp('log', { only: 'containers' }).shows).toMatch(/Docker/);
    expect(panelHelp('nope')).toBeNull();
  });
});
