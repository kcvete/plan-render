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
 * Two facts about the plan's vegetation are not in CONTRACTS.md §8 and drive the
 * `symbols` blocks below:
 *
 *   - `vegetacija` holds 292 true circles **and 798 hand-drawn crowns** at
 *     circularity 0.6–0.8 (bbox 11–40 pt). Core flags circle-likeness at 0.9, so
 *     those 798 are invisible unless `symbols.minCircularity` is lowered. They
 *     are two thirds of the plan's individual trees.
 *   - The perimeter tree **belts are not overlapping circles**: they are 17
 *     merged `#436426` fill polygons on `skica hatchi`, 9.5k–98k pt² each. Only
 *     `symbols.mode: 'forest'` turns those into canopy.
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
    grain: 0.05,
    seed: 11,
  },
  // Faintly lifted and cooled rather than warmed: measured against
  // ref-final.png the plate was running ~15 points low on blue, which is what
  // reads as 'olive' where STYLE-NOTE asks for 'sage'.
  post: { exposure: 0.04, contrast: 0.06, saturation: -0.03, temperature: -0.02 },

  // Clip the plate to the site boundary.
  //
  // The CAD sheet does not stop at the property line — the meadow fills, the
  // 43k hatch strokes, the road buffers, the contours and the stream
  // centrelines all run on across the paper, and the forest scatter throws
  // canopies wherever a belt polygon reaches. The reference render is a *plate*:
  // everything areal is cut to `območje` and the shape floats on white.
  //
  // `affectsLayers` is an explicit list rather than `'fills'` because `'fills'`
  // only catches passes that lay down an *area* — it would leave the road
  // buffers, the contour polylines and the base sketch's linework running off
  // across the paper, which is the one thing the reference plate never does.
  // The list is therefore every layer except `vegetacija`, which is left out on
  // purpose so canopies may overhang the edge exactly as the reference's do.
  //
  // `skica` is clipped along with the rest, and that takes its text with it —
  // deliberately. The 144 runs it carries are the on-plan labels (all inside the
  // site) plus the contour spot-heights and the "M 1:500" note, and those last
  // two scatter across the empty paper where the legend and scale bar live. The
  // scale bar prints the ratio itself, so nothing is lost and the margins come
  // back clean.
  //
  // The site shadow replaces the drop shadow `območje` used to carry: that one
  // was cast by one layer, sat under only the layers above it, and — now that
  // the boundary layer is itself clipped — would be masked away by its own
  // outline. This one is cast by the mask, straight onto the paper.
  clip: {
    enabled: true,
    layerName: 'območje',
    mode: 'inside',
    // Enough to kill the stair-stepping on a long diagonal boundary without
    // reading as a blur.
    feather: 6,
    // `območje` is one *stroke-only* closed polyline (CONTRACTS §8).
    fillOverride: 'closed',
    affectsLayers: [
      'območje',
      'skica hatchi',
      'skica',
      'Ceste_obm_Buffer',
      'plastnice1m',
      'vodotoki',
      'suhozidi',
      'suhozidi_kartirani',
      'objekti',
      'KN_SLO_STAVBE__ExportFeature',
    ],
    // Deliberately bigger than the drop shadow it replaces. That one was cast
    // by a layer at 4 × 9 pt and blur 17, which on a 3370 pt sheet is a hairline
    // nobody sees; this is a plate lifted off the paper, so the offset has to be
    // readable at page scale.
    shadow: {
      enabled: true,
      blur: 28,
      offsetX: 12,
      offsetY: 26,
      color: '#585a4e',
      opacity: 0.55,
    },
  },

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
        // CAD writes contour elevations and path names along the feature; on a
        // presentation plan that is a head-tilt per label.
        upright: true,
        halo: { enabled: true, color: '#ffffff', width: 0.55, opacity: 0.8 },
      },
    },

    // Site boundary: the sage ground plane, floating on white with a soft shadow.
    //
    // The layer is a single *stroke-only* closed polyline (CONTRACTS §8), so
    // under the default 'source' override its fill — and therefore its drop
    // shadow, which is cast from the filled silhouette — never painted at all.
    // 'closed' is what turns that one outline into the ground plane the whole
    // render sits on.
    'območje': {
      fillOverride: 'closed',
      fill: {
        mode: 'texture',
        textureId: 'sage',
        // STYLE-NOTE's base sage is #9aa882; the tint below lands the tile a
        // shade under it once the layer grain and the two washes are on top.
        color: '#96a67c',
        tint: 0.42,
        // 614 pt per tile edge, not 179. The `sage` recipe carries real
        // low-frequency structure now, and a tile that repeats fourteen times
        // across the site turns that structure into a chequerboard — the big
        // shape is exactly the one the eye catches recurring on a lattice.
        // Four repeats reads as weather. (`textureSizeFor` answers 1024² here
        // at export dpi, so the tile is *more* finely sampled per page point
        // than the old 256² one, not less.)
        scale: 1.2,
        rotation: 0,
        opacity: 1,
      },
      effects: {
        // The `sage` recipe carries its own mottle now (two cloud scales, tone
        // sd ~0.21 against ~0.08 before), so the layer grain no longer has to
        // stand in for structure — at 0.22 over the new tile it read as film
        // grain sitting on top of the ground rather than as the ground.
        grain: 0.19,
        grainScale: 1.6,
        // No drop shadow here any more — `clip.shadow` above casts it from the
        // mask instead, which puts it under the *whole* stack rather than under
        // one layer, and survives this layer being clipped to its own outline.
        dropShadow: { enabled: false },
      },
      stroke: { enabled: true, color: '#8d9a78', width: 0.8, opacity: 0.5, useSourceWidth: false },
    },

    // The heavy hatch layer, taken apart by colour.
    //
    // One CAD layer, four materials (CONTRACTS §8): 43,642 pink hatch strokes,
    // the pale-green area fills, the two darker greens that are the *filled*
    // tree discs, and — in plans that put them here — blue water. Each gets its
    // own pass so textures, effects and symbols apply per material instead of
    // per layer. The base pass is left holding only the six images.
    //
    // The layer also carries the 17 merged `#436426` tree-belt polygons
    // (9.5k–98k pt² each) — the perimeter forest. Painted as flat fills they are
    // the translucent bands the reference replaces with canopy, so that colour
    // gets its own rule with `symbols.mode: 'forest'`, which skips the belts and
    // scatters crowns through them instead. That pass composites `normal`, not
    // `multiply`: a pass blends as a whole, so a multiplying pass would make
    // every canopy on it translucent.
    'skica hatchi': {
      opacity: 1,
      fill: {
        mode: 'texture',
        textureId: 'meadow',
        color: '#9aa882',
        tint: 0.4,
        scale: 0.3,
        rotation: 24,
        // A pale wash (mean luminance 196) laid over the whole site. Every
        // point it adds is a point of the ground's own mottle it takes away:
        // at 0.25 it flattened the sage tile's standard deviation by a
        // quarter and pushed the open meadow up to 168. 0.15 keeps the
        // second-material reading — the hatch areas are still a shade
        // different from the boundary fill — at a third of the cost.
        opacity: 0.15,
        blend: 'normal',
      },
      effects: { feather: 0, grain: 0 },
      stroke: { enabled: false },
      rules: [
        {
          id: 'sh-water',
          name: 'Blue water fills',
          // Nothing in `samples/tloris.pdf` matches (its water sits on
          // `vodotoki`), but CAD operators routinely drop ponds into the hatch
          // layer — this is what stops them rendering as green.
          match: { kind: 'fill', fillColor: ['#0001ff', '#2776bb'], tolerance: 0.18 },
          style: {
            fill: {
              mode: 'texture',
              textureId: 'water',
              color: '#6f8698',
              tint: 0.95,
              scale: 0.15,
              opacity: 1,
              blend: 'normal',
            },
            effects: {
              feather: 0.4,
              innerShadow: {
                enabled: true,
                blur: 6,
                offsetX: 0,
                offsetY: 2,
                color: '#33424e',
                opacity: 0.35,
              },
            },
          },
        },
        {
          id: 'sh-forest',
          name: 'Tree belts (dark green)',
          // The 17 merged `#436426` polygons are the perimeter forest; the 78
          // exact-radius discs sharing the colour fall under `minArea` and stay
          // fills (their sprite is planted from `vegetacija`).
          match: { kind: 'fill', fillColor: ['#436426'] },
          style: {
            fill: {
              mode: 'texture',
              textureId: 'sage',
              color: '#6d8355',
              tint: 0.75,
              scale: 0.4,
              opacity: 0.8,
              // Not `multiply`: the pass blends as a whole and would make the
              // canopies it carries translucent.
              blend: 'normal',
            },
            effects: { feather: 2.5, grain: 0.04, grainScale: 1.4 },
            symbols: {
              mode: 'forest',
              spriteSet: 'broadleaf',
              scale: 1,
              scaleJitter: 0.3,
              rotationJitter: 1,
              positionJitter: 0.07,
              // Deliberately the same seed as `vegetacija` below. A sprite set
              // is cached by `(set, seed, size, count)`, and `spriteSizeFor`
              // now bands the two consumers' canopy radii together — so
              // matching the seed collapses what used to be two synthesis jobs
              // per zoom bucket into one. It costs nothing visually: the
              // per-crown variant and jitter come from `rngFor(seed, index)`,
              // and a scattered crown's index is a `(polygon, sample)` hash
              // that no individual tree shares.
              seed: 20240521,
              // In `forest` mode these two are the canopy size range, not a filter.
              minRadius: 9,
              maxRadius: 22,
              // Above the largest stray sliver and the 25.3 pt discs, below the
              // smallest real belt (9,500 pt²).
              minArea: 4000,
              // Well above 1: a belt is a closed canopy, so the crowns have to
              // overlap into a mass rather than sit apart like an orchard.
              density: 2.3,
              floorOpacity: 0.5,
              colorFilter: ['#436426'],
              shadow: {
                enabled: true,
                blur: 6,
                offsetX: 4,
                offsetY: 5,
                color: '#2f3a24',
                opacity: 0.35,
              },
            },
          },
        },
        {
          id: 'sh-sage',
          name: 'Green areas & tree discs',
          // `#436426` is claimed by `sh-forest` above; what is left here is
          // the pale-green area fill and the small filled tree discs.
          match: { kind: 'fill', fillColor: ['#6da33e'] },
          style: {
            fill: {
              mode: 'texture',
              textureId: 'sage',
              color: '#9aa882',
              tint: 0.5,
              scale: 0.32,
              opacity: 0.32,
              // 'normal', not 'multiply': a blended pass costs a separate
              // full-viewport blend every frame, and over 214 small discs the
              // two are visually indistinguishable at 32% fill opacity.
              blend: 'normal',
            },
            // Most of these are the *filled* half of a tree (the sprite is
            // planted from `vegetacija`); feathering melts the leftover disc
            // into the ground instead of leaving a hard green blob.
            effects: { feather: 3, grain: 0.09, grainScale: 0.8 },
          },
        },
        {
          id: 'sh-hatch',
          name: 'Pink hatch strokes',
          match: { kind: 'stroke', strokeColor: ['#d19cc7'] },
          style: {
            fill: { mode: 'none' },
            // 43,642 strokes: a faint tan wash rather than a pink slab. Drop
            // `enabled` to false to hide them outright.
            stroke: {
              enabled: true,
              mode: 'color',
              color: '#b6b184',
              width: 0.35,
              opacity: 0.3,
              useSourceWidth: false,
            },
            effects: { feather: 0, grain: 0 },
          },
        },
      ],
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
      // Flat sand at 16% was the third pale wash over the ground; two are
      // enough. See the `skica hatchi` fill note.
      fill: { mode: 'color', color: '#d6c79a', opacity: 0.12 },
      rules: [
        {
          id: 'sk-water',
          name: 'Pond',
          // The sample's only real water body: one `#2776bb` fill+stroke,
          // 127 × 173 pt, sitting on the base sketch layer rather than on
          // `vodotoki` (which holds the stream centrelines). Without a rule it
          // renders as a faint tan blob under the layer's 40% opacity.
          match: { kind: 'fill', fillColor: ['#2776bb', '#0001ff'], tolerance: 0.2 },
          style: {
            opacity: 1,
            fill: {
              mode: 'texture',
              textureId: 'water',
              color: '#6f8698',
              tint: 0.95,
              scale: 0.15,
              opacity: 1,
              blend: 'normal',
            },
            stroke: {
              enabled: true,
              mode: 'color',
              color: '#5e7385',
              width: 0.7,
              opacity: 0.8,
              useSourceWidth: false,
            },
            effects: {
              feather: 0.4,
              innerShadow: {
                enabled: true,
                blur: 11,
                offsetX: 0,
                offsetY: 2,
                color: '#33424e',
                opacity: 0.62,
              },
            },
          },
        },
        {
          id: 'sk-orange',
          name: 'Orange field hatch',
          match: { kind: 'stroke', strokeColor: ['#f8991e'] },
          // The engine cannot texture a stroke, so "sand" here is the sand
          // colour STYLE-NOTE names for fields/hatches (#d6c79a), warmer and
          // denser than the black linework around it.
          //
          // `opacity: 1` with the fade folded into `stroke.opacity` on purpose:
          // a pass with layer opacity < 1 has to be composited through its own
          // buffer, and this one is 280 strokes that need no such thing.
          style: {
            opacity: 1,
            stroke: {
              enabled: true,
              mode: 'color',
              color: '#d6c79a',
              width: 0.5,
              opacity: 0.36,
              useSourceWidth: false,
            },
          },
        },
      ],
    },

    // Contours — thin, warm and faint, sitting on top of the ground texture.
    'plastnice1m': {
      stroke: {
        enabled: true,
        color: '#f6f2e6',
        width: 0.55,
        opacity: 0.5,
        useSourceWidth: false,
      },
    },

    // Roads / access paths.
    //
    // All 13 items are stroke-only polylines and *none* of them closes — the
    // two long yellow ones leave a 1,690 pt gap — so `fillOverride: 'all'` is
    // what turns the buffer outline into a filled gravel corridor.
    // `'closed'` (a ≤2 pt gap) fills nothing here; it is the right setting for
    // CAD polygons that were written out a hair open.
    'Ceste_obm_Buffer': {
      fillOverride: 'all',
      fill: {
        mode: 'texture',
        textureId: 'gravel',
        color: '#d9cfae',
        tint: 0.85,
        scale: 0.45,
        opacity: 0.8,
      },
      stroke: {
        enabled: true,
        mode: 'color',
        color: '#8c8570',
        width: 0.5,
        opacity: 0.65,
        useSourceWidth: false,
      },
      effects: { feather: 0.4 },
      rules: [
        {
          id: 'cb-long',
          name: 'Long access roads',
          // The three long buffers (half-bbox 733–1,236 pt) are the ones with
          // the 1,690 pt gap. Closing them to fill does produce the corridor,
          // but it also produces the spurious triangle between the two far-apart
          // ends — a 2,472 × 1,415 pt sand wedge hanging off the site's
          // south-west edge. They read as STYLE-NOTE's "light sandy strokes"
          // instead; the short buffers, which do close, keep the gravel corridor.
          match: { minRadius: 400 },
          style: {
            fillOverride: 'source',
            fill: { mode: 'none' },
            // STYLE-NOTE calls for readable "light sandy" paths, and at 2.6 pt /
            // 0.9 over the mottled sage these were losing to the ground: the
            // access network is a thing the plan is *about*, so it is carried a
            // shade lighter and half a point wider than the linework around it.
            stroke: {
              enabled: true,
              mode: 'color',
              color: '#dccfa6',
              width: 3.2,
              opacity: 0.95,
              useSourceWidth: false,
            },
            effects: { feather: 0 },
          },
        },
      ],
    },

    // Water: the stream centrelines stay thin slate strokes; the closed pond /
    // stream polygons are picked out by colour and given the water texture.
    'vodotoki': {
      fill: { mode: 'none' },
      stroke: {
        enabled: true,
        mode: 'color',
        color: '#6b8193',
        width: 0.6,
        opacity: 0.65,
        useSourceWidth: false,
      },
      effects: { feather: 0 },
      rules: [
        {
          id: 'vt-water',
          name: 'Blue water fills',
          match: { kind: 'fill', fillColor: ['#0001ff'], tolerance: 0.18 },
          style: {
            fill: {
              mode: 'texture',
              textureId: 'water',
              color: '#6f8698',
              tint: 0.95,
              scale: 0.15,
              opacity: 1,
            },
            effects: {
              feather: 0.5,
              innerShadow: {
                enabled: true,
                blur: 10,
                offsetX: 0,
                offsetY: 2,
                color: '#33424e',
                opacity: 0.6,
              },
            },
          },
        },
      ],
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

    // Individual trees. 292 of the outlines here are true circles; another 798
    // are hand-drawn crowns at circularity 0.6–0.8, which the core's 0.9 flag
    // misses — `minCircularity` picks those up too, and without it two thirds
    // of the plan's trees simply never render. The layer's own strokes stay off
    // so no ring survives underneath.
    'vegetacija': {
      stroke: { enabled: false },
      fill: { mode: 'none' },
      symbols: {
        mode: 'trees',
        spriteSet: 'broadleaf',
        scale: 1.2,
        scaleJitter: 0.3,
        rotationJitter: 1,
        positionJitter: 0.08,
        seed: 20240521,
        minRadius: 2.5,
        maxRadius: 40,
        minCircularity: 0.58,
        colorFilter: ['#436426', '#6da33e'],
        // Hundreds of crowns overlap here, and each shadow multiplies into the
        // last: at 0.35 the gaps between them silted up into one muddy wash.
        shadow: {
          enabled: true,
          blur: 6,
          offsetX: 4,
          offsetY: 6,
          color: '#2f3a24',
          opacity: 0.24,
        },
      },
    },
  },
  // Back to front.
  //
  // `skica hatchi` used to sit second, straight on top of the ground — fine
  // while it was only area fills, wrong once it carries the forest canopies:
  // the tan field hatch on `skica` and the contour lines on `plastnice1m` were
  // painting *over* every crown and washing the belts out to a pale band. It
  // now sits above both, which costs nothing (what is left of its own fill is
  // 292 small tree discs, all of them under a sprite anyway) and puts the
  // canopy where canopy belongs: on top.
  order: [
    'območje',
    'suhozidi_kartirani',
    'plastnice1m',
    'Ceste_obm_Buffer',
    'skica hatchi',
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

  // The presentation furniture. Positions, sizes and the legend's whole layout
  // are page-relative defaults (`defaultAnnotations` in src/core/project.ts),
  // which on the sample's 3370 × 2384 pt sheet land in the three empty corners
  // the plan leaves: legend and scale bar down the left margin, north arrow
  // bottom-right. The scale bar reads the drawing's own `M 1 : 500` label, so
  // its metres are the plan's metres and not a guess.
  annotations: {
    north: { enabled: true, style: 'needle' },
    scaleBar: { enabled: true },
    // A legend is a reader's key, not a layer dump. Left to itself
    // `legendEntries` emits one row per painting pass — fifteen of them here,
    // half named in CAD shorthand (`KN_SLO_STAVBE__ExportFeature`,
    // `skica hatchi`) and several carrying a wash so faint the swatch reads as
    // blank paper. So the rows that describe a *material* are renamed in plain
    // language and the rest are switched off, which also drops the block to one
    // column of eight.
    //
    // Keys are layer names here (`applyPreset` re-keys them onto this
    // document's OCG ids); `name#ruleId` addresses one colour sub-rule.
    legend: {
      enabled: true,
      title: 'Legend',
      columns: 1,
      columnWidth: 300,
      labels: {
        'območje': 'Meadow / site',
        'skica hatchi#sh-forest': 'Tree belt',
        'skica hatchi#sh-sage': 'Grassland',
        'vegetacija': 'Individual trees',
        'skica#sk-water': 'Water',
        'plastnice1m': 'Contours (1 m)',
        'Ceste_obm_Buffer': 'Access roads',
        'objekti': 'Buildings',
      },
      hidden: [
        // Base passes that only carry a pale wash or the source linework —
        // their swatch is indistinguishable from the paper.
        'skica hatchi',
        'skica',
        'skica hatchi#sh-hatch',
        'skica#sk-orange',
        // Stream centrelines: hairlines at this scale, and `sk-water` already
        // stands for everything blue on the sheet — as does `sh-water`, which
        // matches nothing in this sample but would still claim a row.
        'vodotoki',
        'vodotoki#vt-water',
        'skica hatchi#sh-water',
        // The long buffers are the same access roads as the base pass, drawn as
        // a stroke rather than a corridor; one "Access roads" row covers both.
        'Ceste_obm_Buffer#cb-long',
        // Dry-stone walls and the cadastral building outlines duplicate
        // `objekti` visually; two near-white swatches say nothing.
        'suhozidi',
        'suhozidi_kartirani',
        'KN_SLO_STAVBE__ExportFeature',
      ],
    },
  },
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
      opacity: 0.85,
      fill: { mode: 'texture', textureId: 'canopy', color: '#2d3d26', tint: 0.5, scale: 1.2, blend: 'multiply' },
      effects: { grain: 0.06, grainScale: 1.5 },
      symbols: {
        mode: 'forest',
        spriteSet: 'mixed',
        scale: 1,
        scaleJitter: 0.3,
        rotationJitter: 1,
        positionJitter: 0.07,
        seed: 90731,
        minRadius: 6.5,
        maxRadius: 15,
        minArea: 4000,
        density: 1.5,
        floorOpacity: 0.55,
        colorFilter: ['#436426'],
        shadow: { enabled: true, blur: 8, offsetX: 3, offsetY: 5, color: '#0b120a', opacity: 0.45 },
      },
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
        minCircularity: 0.58,
        colorFilter: ['#436426', '#6da33e'],
        shadow: { enabled: true, blur: 10, offsetX: 3, offsetY: 5, color: '#000000', opacity: 0.4 },
      },
    },
  },
  order: moody.order,

  // Same furniture as Moody, inverted for the dark sheet: light ink, a smoked
  // card instead of a white one.
  annotations: {
    north: { enabled: true, style: 'compass', color: '#e8efe3', accent: '#20281f' },
    scaleBar: { enabled: true, color: '#e8efe3', altColor: '#1b241a' },
    legend: {
      enabled: true,
      color: '#e8efe3',
      card: { color: '#141a13', opacity: 0.72, borderColor: '#3d4a39' },
    },
  },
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

  // A drawing-office sheet, so the areas are *hatched*, not washed — which is
  // what `fill.mode: 'pattern'` is for. The clip runs in `'fills'` mode: it
  // catches every pass that lays down an area (the plate, the fields, the water)
  // and leaves the linework crossing the sheet edge to edge, which is the look.
  // No site shadow — a soft grey blob does nothing over a navy ground.
  clip: {
    enabled: true,
    layerName: 'območje',
    mode: 'inside',
    feather: 1.5,
    fillOverride: 'closed',
    affectsLayers: 'fills',
    shadow: { enabled: false },
  },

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
    // The plate is graph paper: a wide grid over the navy wash. `fillOverride`
    // is what makes it paint at all — the boundary is one stroke-only polyline,
    // so under the default reading this layer never had a fill to colour.
    'območje': {
      fillOverride: 'closed',
      fill: {
        mode: 'pattern',
        color: '#3f7fae',
        opacity: 0.85,
        pattern: {
          id: 'grid',
          spacing: 26,
          weight: 0.4,
          angle: 0,
          cross: false,
          crossAngle: 90,
          crossColor: null,
          background: '#14395c',
          backgroundOpacity: 0.62,
        },
      },
      stroke: { enabled: true, color: '#dcefff', width: 1.4, opacity: 0.9 },
    },
    // 43.6k hatch strokes at full opacity would be a solid slab — keep them
    // barely there. The green *area* fills on the same layer become the field
    // hatch: ANSI31, the 45° rule every CAD user reads as "material here".
    'skica hatchi': {
      opacity: 0.35,
      stroke: { enabled: true, color: '#5b8fb5', width: 0.35, opacity: 0.35 },
      fill: { mode: 'color', color: '#17456d', opacity: 0.5 },
      rules: [
        {
          id: 'bp-fields',
          name: 'Field areas (ANSI31)',
          match: { kind: 'fill', fillColor: ['#6da33e', '#436426', '#afd9aa'], tolerance: 0.22 },
          style: {
            // The layer's 0.35 would halve the hatch again; fold the fade into
            // the fill instead and keep this pass on the unbuffered path.
            opacity: 1,
            fill: {
              mode: 'pattern',
              color: '#8fc4e6',
              opacity: 0.8,
              scale: 1,
              rotation: 0,
              pattern: {
                id: 'ansi31',
                spacing: 4.5,
                weight: 0.32,
                angle: 45,
                cross: false,
                crossAngle: 90,
                crossColor: null,
                background: '#17456d',
                backgroundOpacity: 0.55,
              },
            },
          },
        },
      ],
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
        minCircularity: 0.58,
        colorFilter: ['#436426', '#6da33e'],
        shadow: { enabled: true, blur: 4, offsetX: 2, offsetY: 3, color: '#6b6252', opacity: 0.2 },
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
        minCircularity: 0.58,
        colorFilter: ['#436426', '#6da33e'],
        shadow: { enabled: false },
      },
    },
  },
  order: moody.order,
};

/* ------------------------------------------------------------------ */
/* Original — the PDF as the file draws it                             */
/* ------------------------------------------------------------------ */

/**
 * The plan exactly as the CAD file draws it: every layer keeps its own fills and
 * its own stroke colours and widths, on white paper, with no textures, no
 * effects, no symbols, no clip and no grade.
 *
 * There is deliberately nothing to write down. `applyPreset(doc, original)`
 * reduces to `createProject(doc, name)`, and *those* defaults are the
 * source-faithful ones — `fill.mode: 'none'` means "use the item's own PDF
 * fill", `stroke.useSourceWidth` is on, `stroke.color` is still the
 * `DEFAULT_STROKE_COLOR` sentinel that `resolveStrokeMode` reads as "keep the
 * source colour", `symbols.mode` is `'none'`, the background is white and the
 * post grade is the identity. An empty {@link Preset} therefore *is* the
 * feature; expressing it that way, rather than special-casing the id in
 * `applyPresetById`, keeps every entry point — the dropdown, "Open without
 * preset", `api.applyPreset('original')`, `?preset=original`, and the fallback
 * for a PDF with no OCG layers — on one path.
 */
export const original: Preset = {
  name: 'Original (no styling)',
  layers: {},
};

/* ------------------------------------------------------------------ */
/* Registry                                                            */
/* ------------------------------------------------------------------ */

export const presets: Record<string, Preset> = {
  original,
  moody,
  blueprint,
  paper,
  flat,
  night,
};

/**
 * `[id, label]` pairs for the preset dropdown, in menu order — also the order
 * the `1`…`9` shortcuts and "Export all presets" walk.
 *
 * `original` is first because it is the answer to "what does this file actually
 * look like?", which is the question a user asks before they style anything.
 */
export const presetOptions: readonly (readonly [string, string])[] = [
  ['original', original.name],
  ['moody', moody.name],
  ['blueprint', blueprint.name],
  ['paper', paper.name],
  ['flat', flat.name],
  ['night', night.name],
];

/** The id that applies no styling at all. See {@link original}. */
export const NO_STYLING_PRESET = 'original';

export function presetById(id: string): Preset | null {
  return presets[id] ?? null;
}
