# CanvasScribble

English · [简体中文](README_ZH.md)
<img width="1407" height="748" alt="1142e931c5e72b533d8d6aa846f8f90b" src="https://github.com/user-attachments/assets/016abad4-6c51-4ad6-bfaf-00526893aa41" />
<img width="1712" height="787" alt="d5413d5275e857e3efc6d0d52092bed2" src="https://github.com/user-attachments/assets/fbb8c97f-669e-4033-8b04-95b4566dea57" />
<img width="1162" height="946" alt="PixPin_2026-11-29_13-22-36" src="https://github.com/user-attachments/assets/1d08028c-eb12-4908-82e6-fb381c3397b2" />
<img width="442" height="440" alt="752b2b4984d1118b7ccb54ced9d44135" src="https://github.com/user-attachments/assets/c2db9ff7-5fba-4e66-a14c-9d91361a612d" />

Freehand drawing, annotations, and a laser pointer for Foundry VTT (v13–v14). Draw on the **map** (moves with pan and zoom, optionally saved to the scene) or on the **screen** (pinned to the viewport, fades out automatically).

## Map vs. Screen

| | Map | Screen |
|---|---|---|
| Anchored to | Scene coordinates | Viewport (9-point anchor, survives resize) |
| Pan & zoom | Moves and scales with the map | Stays put while the map moves |
| Lifetime | Temporary (seconds–1 h) or permanent (saved in Scene) | Temporary only |
| Stacking | Below tokens, above tokens, or top (above fog); each plane holds its own layer tree | Always on top |

## Tools

- **Draw** — 16 brushes: ink (Pen, Pressure pen, Monoline), flat (Flat rect, Calligraphy, Flat bristle, Pixel square), dry media (Pencil, Charcoal, Chalk), wet (Marker, Watercolor, Airbrush, Soft brush), and effects (Neon glow, Splatter). Hold `Shift` for straight lines.
- **Paint** (wet media, map only) — Watercolour, wash, ink, gouache, oil, clear water, blender, and sponge brushes on a choice of papers (cold-pressed, hot-pressed, rough, xuan, canvas). Paint is simulated rather than drawn: pigments mix subtractively, a loaded brush drags and blends wet colour, watercolour spreads along the paper fibres and darkens at its edges, granulating pigment settles into the paper's tooth, ink builds up layer by layer, and paint stays workable until it dries (oil much longer than water). Pigment and water amounts are set per stroke; *Dry now* dries everything at once.
- **Highlight** — Highlighter stroke or lasso area fill.
- **Arrow** — Straight or freehand, single- or double-headed.
- **Shape** — Line, rectangle, ellipse, and polygon (`Shift` snaps 15° / square / circle; `Alt` draws from center; double-click, right-click, or `Enter` closes a polygon). Supports dashed outlines, hand-drawn sketchy lines, solid or patterned fills (hachure, cross-hatch, dots), and grid snap.
- **Laser** — Glowing trail behind the pointer. Ephemeral and excluded from undo history.
- **Text** — Click and type; `Enter` adds a line, `Ctrl/Cmd+Enter` or clicking outside commits, and `Esc` cancels. Text grows to fit by default. Double-click with Select (or click with Text) to edit again. Drag the text to move it, side handles to set a wrapping width, or corner handles to scale the font; use “Restore automatic text width” to remove wrapping.
- **Eraser** — Whole-mark or partial (masked) erasing, with optional rectangular or soft feathered nibs and a *Current layer only* filter.
- **Select & transform** — Marquee or lasso selection (touch or contain; `Shift` adds, `Ctrl` removes, `Ctrl+A` selects all, optional *Current layer only*). Drag to move, or use the transform box to scale, rotate around a movable pivot, skew, distort, apply perspective, flip, rotate 90°, enter an exact scale/angle, duplicate (`Ctrl+D`), recolour, or delete.
- **Eyedropper** — Samples the actual visible colour on canvas (map, tokens, wet paint, annotations, lighting, and fog) with a live swatch and `#RRGGBB` hover preview.

Strokes stream live to other players (~33 ms batches, with optional name tags), and late joiners receive any active temporary marks. Lifetimes and fades run on Foundry's server clock so marks disappear at the same moment for everyone. Each user has their own undo/redo stack and a scoped clear menu (clearing others' marks or permanent annotations always asks for confirmation). Mouse, touch, and stylus are all supported, with hardware pressure/tilt, palm rejection, and velocity-based simulation when no pen is present.

## Brush Studio & Dynamics

Click the Studio button on the palette to tune a brush beyond its defaults: opacity, blend mode (normal, multiply, screen, overlay, add), nib angle and angle mode (fixed, follow stroke, pen tilt, pen twist), flatness, corner radius, hardness, flow, spacing, scatter, and paper grain. Modified brushes can be saved as custom presets and exported or imported as JSON.

Turn on **Custom dynamics** to drive size, flow, hardness, angle, flatness, scatter, or spacing with editable response curves. Available sensors are pressure, tilt, speed, direction (absolute, relative to start, or across the nib), and random (per dab, per stroke, or smooth noise). One parameter can combine several sensors, and the preview doubles as a test pad. Strokes carry their dynamics so they look the same on every client; strokes without custom dynamics use the original brush path unchanged.

## Drawing Aids

The Aids popover on the palette covers input smoothing and canvas guides:

- **Stabilization & smoothing** — One Euro dejitter, lazy-string or time-average stabilizer (zoom-independent, with optional catch-up when the pen lifts), and post-stroke curve smoothing.
- **Smart assists** — *QuickShape* (pause at the end of a freehand stroke to snap it into a clean shape) and *Grid snap* (for shapes, lines, and pixel strokes).
- **Symmetry** — Vertical, horizontal, quad, 4/6/8/12× radial, and 3/4/6× kaleidoscope modes. Drag the centre pin or axis handle directly on the canvas (saved per scene); shapes, polygons, and arrows mirror too.
- **Rulers** — Per-scene 1/2/3-point perspective rulers (with optional horizontal/vertical parallels) and open or closed curve rulers (with optional parallel offset). Edit control points on the canvas; hold `Alt` when starting a stroke to draw freely past active rulers.

## Map Layers

Map marks live inside Foundry's three stacking planes (*Below tokens*, *Above tokens*, and *Top*). Open the floating **Layers** panel to organize any plane into nested layers and groups (up to 128 nodes and 4 levels deep per scene):

- Reorder by drag and drop, adjust per-layer opacity, and pick from 17 blend modes (plus *Pass through* for groups).
- Toggle shared visibility or `Alt+click` to hide a layer locally for yourself only.
- Use layer locks, **Alpha lock** (draw only inside existing pixels), **clipping masks**, and vector **layer masks** (hide/reveal/50% brush, linked or unlinked transforms, `Alt+click` to toggle on/off).
- Duplicate layers, select a layer's contents, clear the active layer, or safely merge down when stacking order and appearance stay intact.
- Set a per-layer minimum drawing role, or switch a layer to *GM display only* (display filtering only — Scene flags remain readable by all clients, so do not use it for secrets).
- Wet-media paint appears as a fixed node at the bottom of *Below tokens* with its own visibility and opacity controls.

Scenes without custom layers skip the extra compositing passes and render identically to a flat plane.

## Controls

Open **CanvasScribble** in the left toolbar to bring up the palette above the hotbar. Drag the left grip (`⠿`) to float it anywhere, double-click the grip to dock it again, or collapse it when you want more room. Use `Shift` + scroll wheel or `[` / `]` to resize the brush, and `Tab` to switch between Screen and Map.

You can also draw without leaving the Token layer (or any other layer) by holding a key and dragging with the left button. All shortcuts can be changed in **Configure Controls**.

| Key | Action |
|---|---|
| Hold `Z` | Draw on screen |
| Hold `X` | Draw on map |
| Hold `V` | Laser pointer |
| `Alt+Z` | Undo your last scribble from any layer (`Ctrl+Z` also works when active) |
| `Ctrl+Shift+Z` / `Ctrl+Y` | Redo (layer active) |
| `[` / `]` | Thinner / thicker |
| `,` / `.` | Rotate brush nib left / right (hold `Shift` for 5° steps) |
| `I` | Eyedropper (layer active) |
| `Shift+X` | Swap foreground & secondary colour (layer active) |
| `Ctrl+D` | Duplicate selected mark (layer active) |
| `Ctrl+A` | Select all marks (Select tool, layer active) |
| `Delete` | Delete selected marks (layer active) |
| `Tab` | Switch Screen / Map (layer active) |
| `Esc` | Cancel stroke, polygon, text draft, or selection |
| `Enter` | Finish polygon |

*(Unbound by default: hold-to-erase, toggle CanvasScribble layer, new map layer, toggle clipping mask, toggle Alpha lock, and toggle Layers panel.)*

## Permissions & Persistence

GMs set the minimum role for each action in World Settings (GMs can always do everything, and everyone can always erase their own marks):

| Action | Default |
|---|---|
| Screen drawing | Player |
| Map drawing (incl. laser) | Player |
| Permanent annotations | Player |
| Erase / clear others' marks | Assistant GM |
| Wet-media paint | Player |
| Manage layers | Assistant GM |

Permissions are re-checked on every receiving client against the sender ID attached by Foundry's server—author or role fields inside socket payloads are ignored.

Because players cannot write to Scene documents directly, permanent annotations (`flags.canvas-scribble.items.<id>`) and custom layer trees (`flags.canvas-scribble.layers.<id>`) are saved by the active GM's client. If no GM is connected or the user lacks permission, a permanent mark falls back to a 60-second temporary map mark with a notice instead of being lost. Scene storage is capped at 1 MB (configurable), 3,000 permanent items, and 128 layers/groups per scene.

Paint saves automatically while it is wet. Strokes are recorded locally from pen down for refresh recovery; the active GM saves the viewed scene after strokes and approximately every 10 seconds, including wetness and moving pigment. Reload resumes the saved simulation; time spent closed does not dry the paint. *Dry now* ends the flow and saves stable deposits. Checkpoint files are wrapped in JSON (so image-optimization modules do not alter simulation data) and stored under `worlds/<world>/canvas-scribble/`, referenced by Scene flags (32 MB per scene by default). Server saves need an active GM; local recovery is limited to the same browser and reports a warning if storage is unavailable or full. The simulation runs in a background worker; a WebGL2 GPU backend is used when it passes a self-test against the CPU reference, otherwise the CPU runs it (client setting *Paint simulation*).

## Install

**From a GitHub Release:** in Foundry VTT, open **Add-on Modules → Install Module**, paste the `module.json` URL from the latest release into **Manifest URL**, and enable the module in your world.

**From source** (requires Node.js `>= 22.18`):

```bash
npm ci
npm run build
```

Copy or symlink `dist/` to `Data/modules/canvas-scribble`.

## Compatibility & Notes

- Targets Foundry VTT **v13** and **v14** (`minimum: 13`, `maximum: 14`).
- So far the module has only been tested with Node unit tests, standalone Chromium fixtures, and a browser harness imitating Foundry's APIs, not on a live v13/v14 server. See [docs/COMPATIBILITY.md](docs/COMPATIBILITY.md) for details and [CHANGELOG.md](CHANGELOG.md#known-issues) for known issues.
- Vector marks (strokes, shapes, text, masks) are stored and sent as compact vector data (quantized delta-varint paths, ~4 chars/point), rendered via segmented compositing and a 512 px tiled cache with power-of-two zoom tiers; live and temporary strokes render as cached sprites. Plane-level WebGL scene backdrop blending for advanced layer blend modes is opt-in (off by default; open **Advanced blend: test and preview** in module settings to compare effects, run the client GPU test and choose whether to enable it). Wet-media paint stores compressed checkpoints/bakes as files in the world folder.

## Development

See [docs/DEVELOPMENT.md](docs/DEVELOPMENT.md) for architecture and harness notes.

```bash
npm ci           # install dependencies
npm run check    # typecheck, i18n check, unit tests, build, manifest validation
npm run harness  # build browser test harness into dist-dev/
npm run package  # build dist/ -> release/module.zip
```

Publish a GitHub release tagged `vX.Y.Z` (or `X.Y.Z`); [`.github/workflows/release.yml`](.github/workflows/release.yml) automatically derives the module version from the tag, fills in the repository URLs and attaches `module.json` and `module.zip`. No source JSON version edits are needed. Local `npm run package` uses `package.json`'s version and leaves those URL fields empty.

## License

MIT ([LICENSE](LICENSE)). Ships vendored MIT libraries: [perfect-freehand](https://github.com/steveruizok/perfect-freehand), [simplex-noise](https://github.com/jwagner/simplex-noise.js), [roughjs](https://github.com/rough-stuff/rough), [lazy-brush](https://github.com/dulnan/lazy-brush), and [fflate](https://github.com/101arrowz/fflate), plus spectral reflectance tables derived from [spectral.js](https://github.com/rvanwijnen/spectral.js) (MIT); see [THIRD_PARTY_NOTICES.md](THIRD_PARTY_NOTICES.md).
