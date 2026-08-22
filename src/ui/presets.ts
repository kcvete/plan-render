/**
 * Built-in presets.
 *
 * A {@link Preset} is keyed by CAD **layer name** (ids differ per PDF);
 * `applyPreset(doc, preset)` in `src/core/project.ts` turns one into a concrete
 * id-keyed `Project`. `'*'` is merged into every layer first.
 *
 * Read CONTRACTS.md §8 before touching these — the sample plan's layer names do
 * not mean what they look like:
 *
 *   `plastnice1m`   312 grey polylines  = the CONTOURS (not the hatch layer)
 *   `skica hatchi`  43,642 pink strokes = hatching, plus the green area fills
 *                   and the *filled* tree discs (#6da33e / #436426)
 *   `vegetacija`    1,871 strokes, incl. 292 stroked tree outlines (#436426)
 *   `območje`       one closed polyline = the site boundary
 *   `objekti`       13 strokes          = the buildings
 *   `vodotoki`      water, pure blue #0001ff in the file
 *   `skica`         base sketch: black linework + #f8991e field hatch + labels
 *
 * A tree is drawn twice — a stroked outline on `vegetacija` and a filled disc on
 * `skica hatchi`. Symbol replacement therefore runs on `vegetacija` (which sits
 * on top), while `skica hatchi` is painted with the ground texture so the leftover
 * discs melt into the ground instead of showing as hard green blobs.
 *
 * The visual target is `samples/STYLE-NOTE.md` / `samples/ref-final.png`: a
 * *light* sage-on-white presentation render. The preset is still named `moody`
 * because the screenshot harness and the existing wiring reference that id.
 */

import type { Preset } from '../core/project';

/* ------------------------------------------------------------------ */
/* Moody — the reference look: light sage on white paper               */
/* ------------------------------------------------------------------ */

export const moody: Preset = {
  name: 'Moody',
  background: {
    mode: 'color',
    color: '#ffffff',
    textureId: 'paper',
    opacity: 1,
    vignette: 0,
    grain: 0.03,
    seed: 11,
  },
  post: { exposure: 0.02, contrast: 0.07, saturation: 0.02, temperature: 0.02 },
  layers: {
    // Start from "nothing paints" — CAD linework is black and would muddy the
    // render. Each layer below opts its stroke back in.
    '*': {
      stroke: { enabled: false },
      fill: { mode: 'none' },
      // Labels are the one bit of CAD linework worth keeping legible: dark grey
      // rather than black, with a thin white halo so they survive the sage
      // ground texture and the tree canopies underneath.
      text: {
        visible: true,
        mode: 'color',
        color: '#3b3d38',
        opacity: 0.92,
        fontFamily: 'sans',
        sizeScale: 1,
        halo: { enabled: true, color: '#ffffff', width: 0.55, opacity: 0.8 },
      },
    },

    // Site boundary: the sage ground plane, floating on white with a soft shadow.
    'območje': {
      fill: {
        mode: 'texture',
        textureId: 'sage',
        color: '#94a877',
        tint: 0.45,
        scale: 1.6,
        rotation: 0,
        opacity: 1,
      },
      effects: {
        dropShadow: {
          enabled: true,
          blur: 26,
          offsetX: 6,
          offsetY: 12,
          color: '#4a4a42',
          opacity: 0.3,
        },
      },
      stroke: { enabled: true, color: '#8d9a78', width: 0.8, opacity: 0.5, useSourceWidth: false },
    },

    // The heavy hatch layer: kill the 43.6k pink strokes, keep the area fills as
    // a second, slightly different pass of ground so the meadow reads as mottled.
    'skica hatchi': {
      opacity: 0.85,
      fill: {
        mode: 'texture',
        textureId: 'meadow',
        color: '#a8b78d',
        tint: 0.45,
        scale: 1.1,
        rotation: 24,
        opacity: 0.9,
        blend: 'multiply',
      },
      effects: { feather: 2.6, grain: 0.05, grainScale: 1.4 },
      stroke: { enabled: false },
    },

    // Base sketch: the tan field/vineyard hatching plus the black linework.
    // Only the light sandy lines survive.
    // `skica` also carries all 144 text runs. Layer opacity multiplies the
    // labels too, so the old `opacity: 0.4` is folded into the stroke/fill
    // alphas instead (0.4×0.5 and 0.4×0.7) — same linework weight, but the
    // labels stay at full strength, and the layer keeps the unbuffered fast path.
    'skica': {
      opacity: 1,
      stroke: {
        enabled: true,
        color: '#cbbe98',
        width: 0.45,
        opacity: 0.2,
        useSourceWidth: false,
      },
      fill: { mode: 'color', color: '#d6c79a', opacity: 0.28 },
    },

    // Contours — thin, warm and faint, sitting on top of the ground texture.
    'plastnice1m': {
      stroke: {
        enabled: true,
        color: '#f4f1e8',
        width: 0.55,
        opacity: 0.38,
        useSourceWidth: false,
      },
    },

    // Roads / access paths: light sandy strokes.
    'Ceste_obm_Buffer': {
      stroke: {
        enabled: true,
        color: '#d9cfae',
        width: 2.6,
        opacity: 0.95,
        useSourceWidth: false,
      },
      effects: { feather: 0.6 },
    },

    // Water: slate blue-grey, darker at the edges.
    'vodotoki': {
      fill: {
        mode: 'texture',
        textureId: 'water',
        color: '#8399a9',
        tint: 0.92,
        scale: 1.3,
        opacity: 1,
      },
      stroke: {
        enabled: true,
        color: '#6b8193',
        width: 0.6,
        opacity: 0.65,
        useSourceWidth: false,
      },
      effects: {
        innerShadow: {
          enabled: true,
          blur: 7,
          offsetX: 0,
          offsetY: 2,
          color: '#33424e',
          opacity: 0.45,
        },
        feather: 0.5,
      },
    },

    // Dry-stone walls: pale warm grey.
    'suhozidi': {
      fill: { mode: 'color', color: '#cfc8b6', opacity: 0.9 },
      stroke: {
        enabled: true,
        color: '#a89f8c',
        width: 0.5,
        opacity: 0.7,
        useSourceWidth: false,
      },
    },
    'suhozidi_kartirani': {
      fill: { mode: 'color', color: '#cfc8b6', opacity: 0.7 },
      stroke: {
        enabled: true,
        color: '#a89f8c',
        width: 0.4,
        opacity: 0.5,
        useSourceWidth: false,
      },
    },

    // Buildings: pale, crisp outline, small drop shadow.
    'objekti': {
      fill: { mode: 'color', color: '#fbfaf7', opacity: 1 },
      stroke: {
        enabled: true,
        color: '#8e8a80',
        width: 0.6,
        opacity: 0.9,
        useSourceWidth: false,
      },
      effects: {
        dropShadow: {
          enabled: true,
          blur: 5,
          offsetX: 2,
          offsetY: 3,
          color: '#3d3a33',
          opacity: 0.4,
        },
      },
    },
    'KN_SLO_STAVBE__ExportFeature': {
      fill: { mode: 'color', color: '#f7f5f0', opacity: 0.95 },
      stroke: {
        enabled: true,
        color: '#9a958c',
        width: 0.45,
        opacity: 0.7,
        useSourceWidth: false,
      },
      effects: {
        dropShadow: {
          enabled: true,
          blur: 4,
          offsetX: 1.5,
          offsetY: 2.5,
          color: '#3d3a33',
          opacity: 0.32,
        },
      },
    },

    // Trees. The 292 stroked circles here become sprites; the layer's own
    // strokes stay off so no ring survives underneath.
    'vegetacija': {
      stroke: { enabled: false },
      fill: { mode: 'none' },
      symbols: {
        mode: 'trees',
        spriteSet: 'mixed',
        scale: 1.26,
        scaleJitter: 0.3,
        rotationJitter: 1,
        positionJitter: 0.08,
        seed: 20240521,
        minRadius: 2.5,
        maxRadius: 40,
        colorFilter: ['#436426', '#6da33e'],
        shadow: {
          enabled: true,
          blur: 9,
          offsetX: 5,
          offsetY: 7,
          color: '#2f3a24',
          opacity: 0.34,
        },
      },
    },
  },
  // Back to front.
  order: [
    'območje',
    'skica hatchi',
    'suhozidi_kartirani',
    'plastnice1m',
    'Ceste_obm_Buffer',
    'vodotoki',
    'suhozidi',
    'KN_SLO_STAVBE__ExportFeature',
    'objekti',
    // `skica` carries the 144 labels, so it has to paint *after* the buildings
    // it names — otherwise "center za obiskovalce" disappears under the opaque
    // white roof of the visitor centre. Its own linework is faint enough
    // (20% / 28% alpha) that crossing a building costs nothing.
    'skica',
    'vegetacija',
  ],
};

/* ------------------------------------------------------------------ */
/* Night — the optional dark variant CONTRACTS.md §6 allows            */
/* ------------------------------------------------------------------ */

export const night: Preset = {
  name: 'Night',
  background: {
    mode: 'texture',
    textureId: 'moody-green',
    color: '#141a13',
    scale: 3,
    opacity: 1,
    vignette: 0.45,
    grain: 0.06,
    seed: 3,
  },
  post: { exposure: -0.05, contrast: 0.12, saturation: -0.1, temperature: -0.12 },
  layers: {
    '*': { stroke: { enabled: false }, fill: { mode: 'none' } },
    'območje': {
      fill: { mode: 'texture', textureId: 'moody-green', color: '#33452c', tint: 0.3, scale: 2 },
      effects: {
        dropShadow: { enabled: true, blur: 30, offsetX: 0, offsetY: 0, color: '#000000', opacity: 0.6 },
      },
    },
    'skica hatchi': {
      opacity: 0.8,
      fill: { mode: 'texture', textureId: 'canopy', color: '#2d3d26', tint: 0.5, scale: 1.2, blend: 'multiply' },
      effects: { grain: 0.06, grainScale: 1.5 },
    },
    'skica': {
      opacity: 0.4,
      stroke: { enabled: true, color: '#8f8367', width: 0.4, opacity: 0.5, useSourceWidth: false },
    },
    'plastnice1m': {
      stroke: { enabled: true, color: '#cfe3c4', width: 0.5, opacity: 0.22, useSourceWidth: false },
    },
    'Ceste_obm_Buffer': {
      stroke: { enabled: true, color: '#b6a887', width: 2.4, opacity: 0.7, useSourceWidth: false },
    },
    'vodotoki': {
      fill: { mode: 'texture', textureId: 'water', color: '#2c4356', tint: 0.7, scale: 1.4 },
      effects: {
        innerShadow: { enabled: true, blur: 9, offsetX: 0, offsetY: 2, color: '#0d161d', opacity: 0.6 },
      },
    },
    'suhozidi': { fill: { mode: 'color', color: '#6b6455', opacity: 0.8 } },
    'objekti': {
      fill: { mode: 'color', color: '#e8e4d8', opacity: 0.95 },
      effects: {
        dropShadow: { enabled: true, blur: 8, offsetX: 3, offsetY: 5, color: '#000000', opacity: 0.55 },
      },
    },
    'KN_SLO_STAVBE__ExportFeature': { fill: { mode: 'color', color: '#cfcabc', opacity: 0.8 } },
    'vegetacija': {
      symbols: {
        mode: 'trees',
        spriteSet: 'mixed',
        scale: 1.2,
        scaleJitter: 0.3,
        rotationJitter: 1,
        positionJitter: 0.08,
        seed: 20240521,
        minRadius: 2.5,
        maxRadius: 40,
        colorFilter: ['#436426', '#6da33e'],
        shadow: { enabled: true, blur: 12, offsetX: 4, offsetY: 6, color: '#000000', opacity: 0.5 },
      },
    },
  },
  order: moody.order,
};

/* ------------------------------------------------------------------ */
/* Blueprint                                                           */
/* ------------------------------------------------------------------ */

export const blueprint: Preset = {
  name: 'Blueprint',
  background: {
    mode: 'color',
    color: '#0d2b45',
    textureId: 'paper',
    opacity: 1,
    vignette: 0.3,
    grain: 0.04,
    seed: 5,
  },
  post: { exposure: 0, contrast: 0.1, saturation: -0.25, temperature: -0.25 },
  layers: {
    '*': {
      fill: { mode: 'none' },
      stroke: {
        enabled: true,
        color: '#a9d5ef',
        width: 0.5,
        opacity: 0.7,
        useSourceWidth: false,
      },
    },
    'območje': {
      fill: { mode: 'color', color: '#14395c', opacity: 0.55 },
      stroke: { enabled: true, color: '#dcefff', width: 1.4, opacity: 0.9 },
    },
    // 43.6k hatch strokes at full opacity would be a solid slab — keep them
    // barely there.
    'skica hatchi': {
      opacity: 0.35,
      stroke: { enabled: true, color: '#5b8fb5', width: 0.35, opacity: 0.35 },
      fill: { mode: 'color', color: '#17456d', opacity: 0.5 },
    },
    'skica': {
      stroke: { enabled: true, color: '#9ccbe8', width: 0.4, opacity: 0.5 },
    },
    'plastnice1m': {
      stroke: { enabled: true, color: '#7fb3d5', width: 0.4, opacity: 0.45, dash: [3, 3] },
    },
    'Ceste_obm_Buffer': {
      stroke: { enabled: true, color: '#ffffff', width: 1.6, opacity: 0.75, dash: [10, 5] },
    },
    'vodotoki': {
      fill: { mode: 'color', color: '#1d5c86', opacity: 0.8 },
      stroke: { enabled: true, color: '#cfeaff', width: 0.6, opacity: 0.85 },
    },
    'suhozidi': { stroke: { enabled: true, color: '#cfe6f6', width: 0.6, opacity: 0.7 } },
    'suhozidi_kartirani': {
      stroke: { enabled: true, color: '#cfe6f6', width: 0.5, opacity: 0.5, dash: [2, 2] },
    },
    'objekti': {
      fill: { mode: 'color', color: '#0a2038', opacity: 0.8 },
      stroke: { enabled: true, color: '#ffffff', width: 1, opacity: 1 },
    },
    'KN_SLO_STAVBE__ExportFeature': {
      stroke: { enabled: true, color: '#e8f4ff', width: 0.7, opacity: 0.7 },
    },
    'vegetacija': {
      stroke: { enabled: true, color: '#8fd6c0', width: 0.5, opacity: 0.6 },
      symbols: { mode: 'none' },
    },
  },
  order: moody.order,
};

/* ------------------------------------------------------------------ */
/* Paper — warm ink-on-paper                                           */
/* ------------------------------------------------------------------ */

export const paper: Preset = {
  name: 'Paper',
  background: {
    mode: 'texture',
    textureId: 'paper',
    color: '#f4efe3',
    scale: 2.5,
    rotation: 0,
    opacity: 1,
    vignette: 0.12,
    grain: 0.06,
    seed: 17,
  },
  post: { exposure: 0.03, contrast: 0.05, saturation: -0.35, temperature: 0.18 },
  layers: {
    '*': {
      fill: { mode: 'none' },
      stroke: {
        enabled: true,
        color: '#4a4236',
        width: 0.4,
        opacity: 0.55,
        useSourceWidth: false,
      },
    },
    'območje': {
      fill: { mode: 'texture', textureId: 'paper', color: '#efe8d8', tint: 0.6, scale: 2 },
      stroke: { enabled: true, color: '#3b352c', width: 1.2, opacity: 0.8 },
      effects: {
        dropShadow: { enabled: true, blur: 14, offsetX: 3, offsetY: 6, color: '#7a6f5c', opacity: 0.3 },
      },
    },
    'skica hatchi': {
      opacity: 0.32,
      stroke: { enabled: true, color: '#8a7f6b', width: 0.3, opacity: 0.3 },
      fill: { mode: 'color', color: '#d8ceb4', opacity: 0.5 },
    },
    'skica': { stroke: { enabled: true, color: '#6b6252', width: 0.35, opacity: 0.5 } },
    'plastnice1m': { stroke: { enabled: true, color: '#a1937a', width: 0.35, opacity: 0.5 } },
    'Ceste_obm_Buffer': { stroke: { enabled: true, color: '#b9a884', width: 2, opacity: 0.8 } },
    'vodotoki': {
      fill: { mode: 'color', color: '#a8bcc6', opacity: 0.75 },
      stroke: { enabled: true, color: '#6d8593', width: 0.5, opacity: 0.7 },
    },
    'suhozidi': { fill: { mode: 'color', color: '#cbbfa4', opacity: 0.8 } },
    'objekti': {
      fill: { mode: 'color', color: '#fffdf7', opacity: 1 },
      stroke: { enabled: true, color: '#3b352c', width: 0.8, opacity: 0.9 },
      effects: {
        dropShadow: { enabled: true, blur: 3, offsetX: 1, offsetY: 2, color: '#5a5245', opacity: 0.35 },
      },
    },
    'KN_SLO_STAVBE__ExportFeature': {
      fill: { mode: 'color', color: '#f6f2e6', opacity: 0.9 },
      stroke: { enabled: true, color: '#6b6252', width: 0.5, opacity: 0.6 },
    },
    'vegetacija': {
      stroke: { enabled: false },
      symbols: {
        mode: 'trees',
        spriteSet: 'olive',
        scale: 1.05,
        scaleJitter: 0.2,
        rotationJitter: 1,
        positionJitter: 0.05,
        seed: 7,
        minRadius: 2.5,
        maxRadius: 40,
        colorFilter: ['#436426', '#6da33e'],
        shadow: { enabled: true, blur: 4, offsetX: 2, offsetY: 3, color: '#6b6252', opacity: 0.25 },
      },
    },
  },
  order: moody.order,
};

/* ------------------------------------------------------------------ */
/* Flat — clean vector, no textures, no effects                        */
/* ------------------------------------------------------------------ */

export const flat: Preset = {
  name: 'Flat',
  background: {
    mode: 'color',
    color: '#ffffff',
    opacity: 1,
    vignette: 0,
    grain: 0,
    seed: 1,
  },
  post: { exposure: 0, contrast: 0, saturation: 0, temperature: 0 },
  layers: {
    '*': { fill: { mode: 'none' }, stroke: { enabled: false } },
    'območje': {
      fill: { mode: 'color', color: '#eef1e8', opacity: 1 },
      stroke: { enabled: true, color: '#9aa48c', width: 1, opacity: 1, useSourceWidth: false },
    },
    'skica hatchi': {
      opacity: 0.9,
      fill: { mode: 'color', color: '#d8e3cb', opacity: 1 },
      stroke: { enabled: false },
    },
    'skica': {
      stroke: { enabled: true, color: '#c8ba97', width: 0.4, opacity: 0.6, useSourceWidth: false },
    },
    'plastnice1m': {
      stroke: { enabled: true, color: '#b9c0ae', width: 0.4, opacity: 0.6, useSourceWidth: false },
    },
    'Ceste_obm_Buffer': {
      stroke: { enabled: true, color: '#e0d6bb', width: 2.4, opacity: 1, useSourceWidth: false },
    },
    'vodotoki': {
      fill: { mode: 'color', color: '#9db6c6', opacity: 1 },
      stroke: { enabled: true, color: '#6e8b9d', width: 0.6, opacity: 1, useSourceWidth: false },
    },
    'suhozidi': { fill: { mode: 'color', color: '#ded7c6', opacity: 1 } },
    'suhozidi_kartirani': { fill: { mode: 'color', color: '#ded7c6', opacity: 0.7 } },
    'objekti': {
      fill: { mode: 'color', color: '#ffffff', opacity: 1 },
      stroke: { enabled: true, color: '#8a8579', width: 0.7, opacity: 1, useSourceWidth: false },
    },
    'KN_SLO_STAVBE__ExportFeature': {
      fill: { mode: 'color', color: '#f4f3ef', opacity: 1 },
      stroke: { enabled: true, color: '#a8a496', width: 0.5, opacity: 1, useSourceWidth: false },
    },
    'vegetacija': {
      stroke: { enabled: false },
      symbols: {
        mode: 'trees',
        spriteSet: 'broadleaf',
        scale: 1,
        scaleJitter: 0.15,
        rotationJitter: 0.5,
        positionJitter: 0,
        seed: 42,
        minRadius: 2.5,
        maxRadius: 40,
        colorFilter: ['#436426', '#6da33e'],
        shadow: { enabled: false },
      },
    },
  },
  order: moody.order,
};

/* ------------------------------------------------------------------ */
/* Registry                                                            */
/* ------------------------------------------------------------------ */

export const presets: Record<string, Preset> = { moody, blueprint, paper, flat, night };

/** `[id, label]` pairs for the preset dropdown, in menu order. */
export const presetOptions: readonly (readonly [string, string])[] = [
  ['moody', moody.name],
  ['blueprint', blueprint.name],
  ['paper', paper.name],
  ['flat', flat.name],
  ['night', night.name],
];

export function presetById(id: string): Preset | null {
  return presets[id] ?? null;
}
