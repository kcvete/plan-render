/**
 * `BlendMode` → `GlobalCompositeOperation`.
 *
 * Every mode in `BlendMode` except `'normal'` has an identically-named canvas
 * composite operation, so the mapping is the identity plus one rename. Kept in
 * its own module so both the layer painter and the compositor agree, and so an
 * unknown value from an imported preset degrades to `source-over` instead of
 * throwing.
 */

import type { BlendMode } from '../types';

const MODES = new Set<string>([
  'multiply',
  'screen',
  'overlay',
  'darken',
  'lighten',
  'color-burn',
  'color-dodge',
  'soft-light',
  'hard-light',
  'hue',
  'saturation',
  'color',
  'luminosity',
]);

export function blendToComposite(blend: BlendMode): GlobalCompositeOperation {
  if (blend === 'normal') return 'source-over';
  return MODES.has(blend) ? (blend as GlobalCompositeOperation) : 'source-over';
}
