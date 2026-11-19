---
name: anatomy
description: Use when modelling a human or animal figure with scene3d, Blender or any primitive-based 3D tool — head-unit proportions, hand muscles and phalanges, clothing as colour on the body rather than extra solids, joint offsets, and a call sequence that produces a readable body from boxes. Prevents the "stack of rectangles that looks like a snowman" failure.
alwaysApply: false
---

# Anatomy for primitive modelling

## Read the schematics first

Four referenced schematics ship with this skill. Open them before placing a single part — they
carry the joint counts, muscle masses and landmark lines that the tables below only summarise.
The assets folder also holds JPG copies of two of them; the PNG is the one to read.

| image | read it for |
|---|---|
| `skill://anatomy/assets/hand-proportions.png` | the hand as **five masses**: palm, thenar, hypothenar, interossei, finger pulp; palm `0.46 × 0.55 × 0.18 hu`, finger ratios, phalanx `50/30/20`, two-segment thumb `0.72 × middle` |
| `skill://anatomy/assets/hand-bones.png` | the bone counts: metacarpals inside the palm, **three phalanges per finger**, **two** for the thumb, the carpal block. The thumb's yellow bone is its **metacarpal**, not a phalanx (LadyofHats/Nyks, public domain, Commons `File:Scheme_human_hand_bones-en.svg`) |
| `skill://anatomy/assets/head-proportions.png` | Leonardo's head study: eye line, nose base, mouth, chin, and how the ear spans brow-to-nose |
| `skill://anatomy/assets/vitruvian.jpg` | the whole figure: 8-head canon, arm span = height, wrist at the hip line, fingertips at mid-thigh |

Say which landmark you took from which image before you build. If you build without opening them,
you will place one box per finger, a thumb with three segments, and a head that is too large.

## Coordinate contract — check this before the first part

The body axis is **up**. Which axis is "up" depends on the tool:

| tool | up | notes |
|---|---|---|
| `scene3d` | **+Y** | place parts by `y` = bottom face; the figure stands on `y = 0` |
| Blender (via MCP or `bpy`) | **+Z** | `location = (x, y, z)` with `z` the vertical; the figure stands on `z = 0` |

Mixing them lays the whole figure flat on the ground — every part in a row, nothing standing. If a
render comes back as a horizontal pile of limbs, this is why: you used Y-up coordinates in a
Z-up scene, or the reverse.

In Blender, make the body axis `Z`: feet at `z = 0`, head at `z = H`. Depth is `Y`, width is `X`.

## Primitive mapping

Boxes make a mannequin. Use the shape that matches the volume:

| body part | shape | notes |
|---|---|---|
| head, skull | `sphere` | scale `d` to `0.9 x w`; the cranium is not a cube |
| jaw / chin | `frustum` | taper down to `topWidth = 0.8 * w` |
| neck, upper arm, forearm, thigh, shin | `capsule` | capsules give the limb its round ends |
| palm | `capsule` or `frustum` | rounded edges; a flat sheet reads as a paddle |
| fingers, thumbs | `capsule` | one capsule per phalanx, 3 per finger, 2 per thumb |
| thenar / hypothenar | `capsule` or `ovoid` | one pad each, merged into the palm |
| torso / ribcage | `frustum` | wider at the shoulders than the waist |
| pelvis | `frustum` | taper the other way: narrow at the top |
| nose | `cone` | points away from the face on `+z` |
| eyes | `sphere` | small; `0.18` head diameter |
| feet | `box` | genuinely boxy |

A figure built from boxes reads as human only if the **ratios** are right. These are the numbers;
do not invent them.

## Clothed references: recolour, do not clad

A reference image is usually a dressed person. The body is one set of volumes; the clothes are a
material on those volumes. Never add a shirt, jeans or coat as a second solid over the torso, arms
or legs — it doubles the silhouette, z-fights at the seams, and reads as armour.

1. Build the body once.
2. Split a body part only where a garment boundary crosses it (sleeve hem, waistband, shorts hem).
   The two pieces share a plane; they do not overlap.
3. Recolour every part the garment covers, one hex per garment. In `scene3d`, `part` keeps the hex
   in `color`; a part with **no material**, or `stone` with a hex, is auto-promoted to `accent`,
   which is the family that renders the hex. `glass`, `metal` and `window` keep their surface and
   ignore `color`. Pass `material: "accent"` explicitly when you want the colour to be certain.
4. One garment = one hex, and the parts are named by anatomy, not by garment. Jeans: pelvis (hips)
   + both thighs + both knees + both shins, all the same denim hex. The crotch is the pelvis's own
   underside — **there is no separate crotch part**, and nothing extra to colour at the crotch. A
   t-shirt: chest + shoulder caps + upper arms; split at the sleeve hem if short.
5. Waistband split: if a shirt covers the upper pelvis and jeans the lower, split the pelvis at the
   waistband — the upper piece takes the `top` hex, the lower piece the trousers hex. One plane,
   two colours, no overlapping pieces.
6. Add geometry only for things that stand off the body: shoe soles, belt buckles, cap peaks, hard
   armor. A fitted garment gets no volume of its own.

| reference | recolour these parts | one hex |
|---|---|---|
| jeans / trousers | pelvis (hips) + thighs + knees + shins; crotch is the pelvis underside, not a part | yes |
| t-shirt / shirt | chest + shoulder caps + upper arms; split at the sleeve hem | yes |
| shorts | pelvis + upper thighs; split each thigh at the hem | yes |
| shoes | feet (and ankles for high-tops); a thin sole only if visible | shoes |
| bare arms / hands | forearms and hands stay skin | — |

Loose garments **replace** the covered body volume: a skirt is a frustum from waist to hem with the
legs below, a baggy hoodie or coat is a thicker chest and arm, a hood is the head's own mass. They
are never a shell around the body, and a baggy hood is never listed as stand-off geometry.

The `figure` op takes the clothing as colours and adds no parts:

```
figure { height: 8, skin: "#c98d68", top: "#b03a2e", trousers: "#33465f",
         shoes: "#20242b", sleeves: "short" }
```

`top` recolours chest, shoulders and upper arms; `trousers` recolours the pelvis (hips), thighs,
knees, shins and the pelvis underside (crotch) — the crotch is part of the pelvis, never a separate
part; `sleeves: "long"` also recolours the forearms; `shoes` recolours the feet. If the reference
wears something `figure` cannot express (a skirt, a coat), build that region with `part` and
recolour it the same way.

Check before finishing: `validate` reports zero `overlap`; if you can hide a part named "shirt" or
"jeans" and the body is still complete, it was a shell — delete it and recolour the body instead.

## Canon of proportions

Set the figure's total height to `H`. Everything below is a fraction of `H`, so it scales.

| landmark | value |
|---|---|
| total height | `H` |
| head unit | `H / 8` (an adult is 7.5–8 heads tall) |
| head height | `1.0` head |
| head width | `0.75` head |
| head depth | `0.90` head |
| neck | `0.35` head tall, `0.45` head wide |
| shoulder width | `2.0` heads (male), `1.7` (female) |
| chest depth | `0.90` head |
| shoulder → waist | `1.6` heads |
| waist → crotch | `1.0` head |
| pelvis width | `1.4` heads |
| upper arm | `1.5` heads |
| forearm | `1.2` heads |
| palm | `0.55` head long, `0.46` head wide, `0.18` head thick |
| finger | `0.45` head, in three phalanges |
| thigh | `2.0` heads |
| shin | `2.0` heads |
| foot | `0.5` head tall, `1.0` head long |
| arm span | ≈ `H` (fingertip to fingertip) |

Rule of thumb: if the head, the hand and the foot are each within 10% of the table above, the
figure reads correctly even when everything else is crude.

## Hands and fingers

A hand is **15 volumes** before muscles: one palm, four fingers × three phalanges, one thumb × two
phalanges. It reads as a hand only when the **five masses** are in the right places:

| mass | where | shape / size (hu) |
|---|---|---|
| palm | wrist to knuckles | one capsule or frustum, `0.46` wide × `0.55` long × `0.18` thick; round the distal edge |
| thenar | radial palm, thumb base | one capsule/ovoid, `0.20` long × `0.14` wide, proud `0.05–0.08`; this is the thumb's root |
| hypothenar | ulnar palm, little-finger base | `0.16` long × `0.12` wide, proud `0.04–0.06` |
| first dorsal interosseous | web between thumb and index | `0.12–0.16` ovoid/wedge; fills the gap at the thumb root |
| interossei / knuckle pads | between the metacarpals | widen the palm by ~10% at the knuckle line; never four beads |
| finger pulp | distal phalanx | `1.05–1.10 ×` the middle-phalanx width |

Muscles are **body volumes**: same skin colour, merged into the palm silhouette. Do not model them
as four separate sausages on the back of the hand.

Proportions:

- Four fingers plus a thumb. Finger length ratio middle : index : ring : little =
  `1.00 : 0.91 : 0.92 : 0.75`.
- Three phalanges per finger, lengths **`50 : 30 : 20`** of the finger. The proximal is the
  longest; three equal segments is the "string of beads" failure.
- Knuckle pitch = `palm width / 4.6`; finger width = `0.90 × pitch`. Fingers nearly touch; if you
  see daylight between every finger, they are too thin.
- Knuckle line is an **arch**: middle most distal, index `~0.02` hu, ring `~0.01` hu, little
  `~0.05` hu nearer the wrist. A flat palm cannot show this — round the palm's distal edge or
  accept a flat line; never let a finger root float.
- Splay `2–3°` per finger, not a 15° fan.
- Thumb: **two** phalanges, total **`0.72 × middle finger`**, split **`0.42 + 0.30`**. Root it on
  the radial edge at the thenar mass, `30–45°` across the palm and forward of the palm plane; its
  tip reaches the index MCP / lower proximal phalanx. It is not a fifth finger.
- Rest curl: `10–15°` at the MCP, `10–20°` at the PIP, `5–10°` at the DIP. A straight rake reads
  as a comb.

`figure` is a straight mannequin: it does not curl fingers. For a curled hand, build with `part`
using the rest-curl values above.

Build a hand in this order:

1. Palm as one capsule/frustum; round the distal edge so the knuckle arch exists.
2. Thenar and hypothenar pads, same skin; overlap the palm by `0.03–0.05` hu so they merge.
3. Four fingers from the knuckle line; root each proximal phalanx `0.02` hu into the palm; stack
   the three phalanges with `0.02–0.03` hu overlap so the joints do not bead.
4. Thumb: two segments from the thenar mass; root the first `0.03–0.05` hu inside the palm; angle
   it out and forward; add the first dorsal interosseous wedge in the web.
5. Finger pulp: widen the distal segment `1.05–1.10×`; a small sphere at the tip is optional.
6. Mirror the other hand; thumbs point to opposite sides.

## Head and face

Eyes sit on the **half-height line** of the head. Then, downward:

| feature | position (from top of head) |
|---|---|
| brow | `0.42` head |
| eye line | `0.50` head |
| nose base | `0.66` head |
| mouth | `0.78` head |
| chin | `1.00` head |

- Nose: width `0.25` head, protrusion `0.25` head, height from eye line to nose base.
- Ears: from eyebrow to nose base, width `0.18` head.
- Eyes: `0.18` head wide, separated by one eye width.
- Skull is wider at the cranium than the jaw: taper the head box by making the jaw box `0.8` of
  the cranium width if you are modelling the head in two boxes.

## Build order

Place pieces bottom-up or top-down, but place **landmarks first** and fill between them:

1. Head, neck, chest, pelvis as four boxes spanning `H`. Verify the stack reaches `H` exactly.
2. Limbs: two per side (upper, lower), rooted at the shoulder and hip boxes, hanging straight.
3. Feet and hands: one palm each, at the ends of the limbs.
4. Fingers: loop the four fingers, then add the thumb offset by 30–45°.
5. Face: nose, eyes, ears as small boxes on the head's front face.
6. Muscles: thenar, hypothenar and web pads on the hand; merge, do not stack.

## Camera and render (Blender)

A correct figure renders as an empty frame if the camera is wrong — this happens more often than
bad geometry. Before rendering:

1. Compute the world-space bounds of every mesh (`matrix_world @ bound_box` corners), take the
   centre and the largest dimension `r`.
2. Place the camera at `centre + (1.55r, -2.4r, sizeZ * 0.15)` and aim it with
   `direction.to_track_quat('-Z', 'Y').to_euler()`. A 50 mm lens at that distance frames a figure.
3. Set a visible world background. A uniform grey frame with `std < 1` means nothing is in shot.
4. **Blender appends the frame number to `render.filepath`.** `filepath = "/tmp/figure"` writes
   `/tmp/figure0001.png`, so a loop that re-reads `/tmp/figure.png` keeps looking at a stale
   image and concludes the render failed. Either glob `figure*.png` or set the path to the exact
   file you will read back.
5. Render with `CYCLES` on `CPU`; EEVEE needs a GPU context that a headless session may not have.

## Count check — do this before emitting

Small models under-segment hands. Count the boxes you placed:

| group | expected boxes |
|---|---|
| head, neck, chest, shoulders, pelvis | 5 |
| nose, eyes, ears | 5 |
| upper arm + forearm, both sides | 4 |
| shoulder caps | 2 |
| palms | 2 |
| **fingers: 4 per hand x 3 phalanges x 2 hands** | **24** |
| thumbs: 2 phalanges x 2 hands | 4 |
| thighs + shins + knees | 6 |
| feet | 2 |
| **total before muscle pads** | **54** |
| thenar + hypothenar pads | +2 per hand |
| first dorsal interosseous / web | +1 per hand |
| **`figure` op total (thenar + hypothenar)** | **58** |

If your finger count is 8, you built one box per finger — wrong. Each finger is three stacked
capsules with lengths `50 / 30 / 20`. If the total is under 40, you skipped phalanges. If the
thumb has three segments, it is a finger.

## Failure modes to check before finishing

- **Clothing as a second solid** — a shirt or jeans box over the torso, arms or legs. Recolour the
  covered body parts instead; split at the hem or waistband, never shell.
- **Head too big** — the single most common error. It must be `H/8`, not `H/5`.
- **Shoulders too narrow** — under `1.5` heads reads as a child or a mannequin.
- **All fingers the same length** — middle longest, then ring, index, little; tips form one arc.
- **Three equal phalanges** — the finger reads as a string of beads. Use `50 / 30 / 20` and
  overlap the capsules.
- **Thumb as a fifth finger** — three segments, or a short stub. It is two segments, `0.72` of
  the middle finger, rooted at the thenar mass.
- **Paddle palm** — a flat sheet with no thenar or hypothenar. Add the two pads and round the palm.
- **Muscle sausages** — thenar/hypothenar/interossei as separate pills on the back of the hand.
  Merge them into the palm silhouette.
- **Fingers merged** — pitch must be at least `1.1 ×` finger thickness; with `0.90 × pitch` width,
  the gaps stay visible.
- **Arms below the crotch when hanging** — fingertips land at mid-thigh, roughly `0.38H` from
  the ground, not at the knee.
- **No neck** — 0.35 head of neck is what stops the head looking bolted on.

## Scenes vs figures

`scene3d`'s `massing` op builds a tapered stack; it is for towers, not bodies. For a whole figure
use `figure`, which owns the canon and accepts `height`, `build`, `fingers`, `face`, and the
clothing colours `skin`, `top`, `trousers`, `shoes`, `sleeves`. For a reference pose, a loose
garment, or hands that must read close-up, build with `part`, using the hand tables above.

`figure` recolours body parts; it never adds garment geometry. That is the contract for a clothed
reference: the jeans hex runs from the pelvis (hips) through both thighs, both knees and both shins,
the crotch is the pelvis underside and not a part, and there is no extra solid anywhere on the body.
