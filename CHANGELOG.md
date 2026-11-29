# Changelog

All notable changes to CanvasScribble are documented here. The format follows
[Keep a Changelog](https://keepachangelog.com/en/1.1.0/) and the project uses [Semantic Versioning](https://semver.org/).

## [1.0.0] — unreleased

First release.

### Added

- Map scribbles (world space, scene-relative units; temporary or permanent) and screen scribbles (viewport space, nine
  anchors, always temporary).
- Brushes: pen, pressure pen, pencil (pressure and tilt), marker, monoline, soft, chalk, highlighter; area highlight
  (lasso fill).
- Tools: arrows (straight / freehand path, single / double head), line, rectangle, ellipse, polygon with snapping
  modifiers, laser pointer, text, whole-mark and partial eraser.
- Lifetime and fade on Foundry server time; permanent map annotations stored in Scene flags with a per-scene budget.
- Live multiplayer streaming over a compact socket protocol, late-join synchronisation of temporary marks, name tags.
- Per-user undo / redo, tiered clearing with confirmation.
- Role-based permissions checked by every receiving client against the authenticated sender.
- Map layers below tokens, above tokens and on top (above fog); v14 scene levels respected.
- Quick palette (dockable / floating), colour, size and lifetime popovers, brush-sized cursor.
- Hold-to-draw keys (screen, map, laser, eraser), size keys, cancel / finish keys; all rebindable.
- Pen pressure and tilt, simulated pressure for mouse and touch, palm rejection.
- Debug panel with render, cache and network counters.
- Wet-media paint tool: physically simulated watercolour, wash, ink, gouache, oil, water, smudge and sponge brushes
  on five papers — spectral Kubelka–Munk pigment mixing, bristle reservoirs that pick up and drag wet paint,
  virtual-pipe surface flow, capillary spread along paper fibres, edge darkening, granulation, re-wetting, wet/dry
  state and drying, ink build-up. Runs in a worker (CPU reference, WebGL2 backend after a parity self-test); strokes
  are synchronised as inputs. Local input recovery and periodic GM checkpoints save wet simulation state independently
  of drying; reloading resumes wetness and pigment flow. Dry paint keeps compact deposit bakes in Scene-referenced files.
- Drawing aids: dejitter (One Euro) separate from the stabilizer; lazy-string and time-average stabilizers with
  catch-up on lift; curve smoothing; zoom-independent filtering.
- Symmetry: 3/4/6× kaleidoscopes, draggable per-scene centre and rotatable axis; shapes, polygons and arrows mirror too.
- Rulers: 1/2/3-point perspective and curve rulers (closed, parallel offset) per scene, editable on the canvas;
  Alt draws freely.
- Brush dynamics: pressure, tilt, drawing speed, direction (absolute, relative, across the nib) and random (per dab,
  per stroke, smooth noise) mapped onto size, flow, hardness, angle, flatness, scatter and spacing, with editable
  monotone response curves and presets, several sensors per parameter, and a test pad in the Brush Studio. Marks keep
  their dynamics and look the same on every client; marks without custom dynamics are drawn exactly as before.
- Selection: marquee and lasso (touch / contain, add / subtract), multi-selection, select all, and a free-transform
  frame with scale, rotate, pivot, skew, distort, perspective, flip and numeric scale / angle.
- Concurrent editing (socket protocol 2): every edit, delete, restore, undo and redo of an existing mark is a
  conditional write decided by one arbiter — the active GM for permanent marks, the author for temporary ones. The
  first request based on a revision wins and later ones report a conflict and keep the latest content; permanent
  results are confirmed only after the Scene write. Deletions leave versioned tombstones, undo / redo write new
  revisions, and previews stay in a local overlay that is dropped on conflict, cancel or failure.
- English and Simplified Chinese.

### Fixed

- Concurrent editing: clears and layer removal respect item conflicts, late receipts cannot revive deleted marks,
  and large batches remain undoable while queued for sending. Manager-approved temporary placements sync to peers.
- Wet media: reconcile late bakes per chunk, replay recent paint on scene return, and prevent older saves from
  overwriting newer paint or resurrecting cleared or undone paint. Reserve slots before applying GPU dabs, and cap
  live simulation and display work.

### Known issues

- Wet media: the WebGL2 backend has only been checked with a software renderer (SwiftShader). Large wet areas can
  still update slowly on the CPU; it starts drying older paint early after reaching 16 wet chunks.
- Wet media: every client simulates strokes itself; small floating-point differences between machines can show while
  paint is wet and converge when the GM's bake of the dried area is loaded.
- Wet media: there is no redo for paint, and undo only works while no later stroke touched the same areas. Without an
  active GM viewing the scene, recovery relies on the same browser's bounded input journal until a server checkpoint
  is saved. Clearing or replacing paint leaves the old files on disk.

- Only tested in a browser harness that imitates Foundry's APIs, not yet in a running Foundry v13 or v14 server (see
  [docs/COMPATIBILITY.md](docs/COMPATIBILITY.md)). The concurrent-editing protocol is covered by unit tests only.
- Clients running a module version before protocol 2 cannot interoperate with newer ones; their messages are dropped.
- Edits of others' permanent marks appear on the GM's own screen once the Scene write lands. When the active GM
  changes, already-sent requests waiting for the old GM can end unconfirmed. Temporary marks of offline authors cannot be edited
  or cleared by others and stay until they expire. Only the newest 512 tombstones per scene are kept, so undoing a
  much older deletion may report the mark as missing.
- A text edit refused by the arbiter after the editor closed only shows a notice; the draft is not reopened.
- Switching to a new zoom tier rebuilds the visible permanent-annotation tiles; a dense 512 px tile can take 15–30 ms to
  rasterise on the CPU, which shows as a brief hitch on that frame (the previous tier stays visible meanwhile).
- Text uses the browser's fonts (Signika, then system CJK fonts); it is not editable after placing (erase and re-type).
