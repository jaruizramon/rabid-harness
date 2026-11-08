---
name: anatomy
description: Use when modelling a human or animal figure with scene3d or any other primitive-based 3D tool — proportions in head units, segment ratios, joint offsets, and a call sequence that produces a readable body from boxes. Prevents the "stack of rectangles that looks like a snowman" failure.
alwaysApply: false
---

# Anatomy for primitive modelling

## Read the schematics first

Three reference images ship with this skill. Open them before placing a single part — they carry
the joint counts and landmark lines that the tables below only summarise.

| image | read it for |
|---|---|
| `skill://anatomy/assets/hand-bones.png` | the hand: **three phalanges per finger** (labelled 4-5-6), one metacarpal each (7), the thumb's **two** phalanges, the carpal block |
| `skill://anatomy/assets/head-proportions.png` | Leonardo's head study: eye line, nose base, mouth, chin, and how the ear spans brow-to-nose |
| `skill://anatomy/assets/vitruvian.jpg` | the whole figure: 8-head canon, arm span = height, wrist at the hip line, fingertips at mid-thigh |

Say which landmark you took from which image before you build. If you build without opening them,
you will place one box per finger and a head that is too large.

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
| fingers, thumbs | `capsule` | one capsule per phalanx, 3 per finger |
| torso / ribcage | `frustum` | wider at the shoulders than the waist |
| pelvis | `frustum` | taper the other way: narrow at the top |
| nose | `cone` | points away from the face on `+z` |
| eyes | `sphere` | small; `0.18` head diameter |
| feet | `box` | genuinely boxy |


A figure built from boxes reads as human only if the **ratios** are right. These are the numbers;
do not invent them.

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
| palm | `0.55` head long, `0.50` head wide, `0.15` head thick |
| finger | `0.45` head, in three phalanges |
| thigh | `2.0` heads |
| shin | `2.0` heads |
| foot | `0.5` head tall, `1.0` head long |
| arm span | ≈ `H` (fingertip to fingertip) |

Rule of thumb: if the head, the hand and the foot are each within 10% of the table above, the
figure reads correctly even when everything else is crude.

## Hands and fingers

- Four fingers plus a thumb. Finger length ratio middle : index : ring : little =
  `1.0 : 0.92 : 0.94 : 0.78`.
- Three phalanges per finger, lengths `1.0 : 0.72 : 0.55` of that finger's length.
- Knuckle pitch across the palm = `palm width / 4.5`; fingers are `0.6 × pitch` thick.
- Thumb: two phalanges, `0.6` and `0.45` of the middle finger's length, set at **45°** off the
  palm plane and rooted at the wrist end, not the knuckle line.
- Fingers slightly splayed: `3°` per finger is enough to stop them merging into one block.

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
3. Feet and hands: one box each, at the ends of the limbs.
4. Fingers: loop the four fingers, then add the thumb offset by 45°.
5. Face: nose, eyes, ears as small boxes on the head's front face.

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
| head, neck, chest, abdomen, pelvis | 5 |
| nose, eyes, ears | 5 |
| upper arm + forearm, both sides | 4 |
| palms | 2 |
| **fingers: 4 per hand x 3 phalanges x 2 hands** | **24** |
| thumbs: 2 phalanges x 2 hands | 4 |
| thighs + shins | 4 |
| feet | 2 |
| **total** | **50** |

If your finger count is 8, you built one box per finger — wrong. Each finger is three stacked
boxes with heights in the ratio `1.0 : 0.72 : 0.55`. If the total is under 40, you skipped
phalanges.

## Failure modes to check before finishing

- **Head too big** — the single most common error. It must be `H/8`, not `H/5`.
- **Shoulders too narrow** — under `1.5` heads reads as a child or a mannequin.
- **Fingers merged** — the pitch must be at least `1.2 ×` finger thickness.
- **Arms below the crotch when hanging** — fingertips land at mid-thigh, roughly `0.38H` from
  the ground, not at the knee.
- **No neck** — 0.35 head of neck is what stops the head looking bolted on.

## Scenes vs figures

`scene3d`'s `massing` op builds a tapered stack; it is for towers, not bodies. For a figure use
`box` for every part, with `y` as the bottom face and the figure standing on `y = 0`. Compute each
`y` as the sum of the heights below it, and let the tool's returned extents chain the rest.
