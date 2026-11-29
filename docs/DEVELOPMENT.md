# Development

## Requirements

- Node.js ≥ 22.18 (the build strips TypeScript types with Node's built-in `module.stripTypeScriptTypes`; tests run
  `.ts` files directly with `node --test`).
- `npm ci` installs the runtime dependencies (`perfect-freehand`, `lazy-brush`, `roughjs`, `simplex-noise`, `fflate`;
  each vendored into the build with its license) and the dev tools (TypeScript, Prettier, `@types/node`, and
  `spectral.js`, the reference the pigment tables and tests are checked against).

## Commands

| Command                           | What it does                                                                              |
| --------------------------------- | ----------------------------------------------------------------------------------------- |
| `npm run typecheck`               | `tsc --noEmit` over `src/`, `tests/`, `dev/`                                              |
| `npm test`                        | unit tests (`node --test tests/*.test.ts`)                                                |
| `npm run lint:i18n`               | both language files have the same keys and placeholders; every key used in `src/` exists  |
| `npm run format` / `format:check` | Prettier                                                                                  |
| `npm run build`                   | `src/` → `dist/` (one `.js` per `.ts`, runtime dependencies vendored with their licenses) |
| `npm run validate`                | checks `dist/module.json` and that every referenced file exists                           |
| `npm run check`                   | typecheck + i18n + tests + build + validate (what CI runs)                                |
| `npm run package`                 | build, then `release/module.zip` + `release/module.json`                                  |
| `npm run harness`                 | build plus the browser harness into `dist-dev/`                                           |
| `npm run watch`                   | harness build on every change                                                             |

To try the module in Foundry, copy or link `dist/` to `Data/modules/canvas-scribble/`.

## Release versions

Publish a GitHub Release with a tag such as `v1.0.2` or `1.0.2`. The Release workflow passes `RELEASE_TAG` and
`MODULE_REPO` to both build and packaging. They generate the version and repository, manifest, download and issue
URLs in `dist/module.json`, `release/module.json` and the manifest inside `release/module.zip`.
Prerelease and build suffixes such as `v1.1.0-beta.1+build.2` are accepted; the download URL preserves the exact tag.
The stable update URL uses GitHub's latest release.

The source `module.json` contains module metadata without a version. Without `RELEASE_TAG`, builds use the version
in `package.json`; releases do not require updating `package.json` or the lockfile. Neither script writes back to
source JSON files. To preview a release locally, set both environment variables and run `npm run package`, or build
first and run `node tools/package.mjs --repo owner/name --tag v1.0.2`.

## Layout

```
src/
  main.ts              hooks, wiring, public API (game.modules.get("canvas-scribble").api)
  session.ts           per-client controller: tools, items, network handling, permissions, history
  constants.ts         ids and hard limits
  core/                platform-independent model: types, codec, sanitize, store, history, lifetime,
                       permissions, coordinate spaces, geometry
  brush/               brush registry, perfect-freehand wrapper, input recorder, Canvas2D painters, shapes
  tools/               gestures (freehand, shape, polygon, laser, eraser) and hit tests
  render/              PIXI integration: tile cache, item sprites, laser trails, renderer, stats
  net/                 protocol (message shapes, validation, cost) and socket wrapper (rate limits)
  foundry/             compat layer, settings, keybindings, canvas layer + scene controls, Scene persistence
  media/               wet-media paint: brushes, pigment optics, papers, dab exchange, engine (worker), bakes,
                       controller; sim/ holds the CPU reference and the WebGL2 backend
  input/               pointer capture
  ui/                  palette, popovers, clear menu, cursor, text editor, name tags, debug panel
  types/foundry.d.ts   the slice of Foundry / PIXI typings the module uses
tests/                 node:test suites
dev/                   browser harness (Foundry stand-in) and brush gallery — never shipped
tools/                 build, package, manifest and i18n checks
```

## Data model

`ScribbleItem` (`src/core/types.ts`) carries `schemaVersion`, `id`, `author`, `scene`, `mode` (`map` | `screen`),
`kind` (`stroke` | `shape` | `area` | `text` | `laser`), `tool`, colour, opacity, size, flat `[x, y, z]` points, style
flags, optional text, `createdAt` / `expiresAt` (server time; `expiresAt: null` = permanent) / `fadeDuration`, map
`layer`, screen `anchor`, scene `level`, partial-eraser masks and a `revision`. Strokes may add per-point `angles`
(nib angle) and the dynamics channels `tilt` and `speed` (0..1), each parallel to the points.

- Map coordinates are scene-relative units against a reference scene size stored once per scene
  (`flags.canvas-scribble.ref`), so marks follow when the scene is resized.
- Screen coordinates are relative to one of nine viewport anchors, with 1000 units = the shorter viewport side.
- On the wire and in flags, points are quantised (0.1 unit; pressure 1/255; laser time 1 ms), delta + zig-zag + varint
  encoded and base64'd (`src/core/codec.ts`), about 4 characters per point. Angles and the `tilt` / `speed` channels
  use 8 bits per point (≈ 1 byte); a channel whose length differs from the point count is dropped.
- `sanitizeItem` validates every untrusted item (schema version, ids, scene, enums, colours, ranges, extents, clock skew,
  lifetime, text control characters, mask count) and always sets `author` from the authenticated sender.
- Text keeps its original string (including explicit newlines). Optional `textWidth` is a wrapping width in space
  units; absent means natural width, preserving compatibility with existing schema-1 items. `core/text-layout.ts`
  shares font metrics, line layout and padded bounds between the painter, editor and hit tests. Font loading
  invalidates these derived caches. Width changes do not change the font size; uniform scaling changes both.
  Optional `textRotation` is clockwise degrees around the text's first point (absent = zero). Shared text-local
  geometry drives rotated painting, editor placement, padded raster bounds, hit tests and selection quads.
- The native textarea edits a local draft. Existing items keep their ids, authors and lifetimes; commits are one
  conditional write (see [Concurrent edits](#concurrent-edits-and-history)) recorded as one history step. Unchanged
  drafts do nothing, Escape cancels, and clearing an existing text is an undoable delete. Stale/deleted/expired or
  unauthorized drafts are refused locally and kept for copying; a conflict reported later by the arbiter only shows a
  notice. The renderer excludes the edited id from both sprites and tiles until editing ends.
  Text and Select both single-click to select/drag and double-click to edit. The selection frame also operates on
  local text drafts: borders move, corners scale proportionally, side handles reflow and the top handle rotates
  (Shift: 15°). Draft transforms never touch the store or network; text and geometry commit together. Text-containing
  selections support translation, rotation and uniform scaling, without skew, perspective or reflection. Native
  textarea caret/selection/IME remain active inside the frame; IME composition blocks frame transforms and commits.

## Network

Socket `module.canvas-scribble`, envelope `{ v, t, scene, … }` (`src/net/protocol.ts`). The protocol version is 2;
messages with another version are dropped and the user is told once that a peer runs an incompatible version.

| `t`                       | Meaning                                                                                      |
| ------------------------- | -------------------------------------------------------------------------------------------- |
| `s`                       | live item starts                                                                             |
| `p`                       | live points replacing the tail from index `from` (with `ang` / `tl` / `sp` channel tails)    |
| `b`                       | up to 12 live `s`/`p` updates in one 33 ms batch; `s` can replace an existing live preview   |
| `e`                       | final canonical item; `persist: true` asks the active GM to store it                         |
| `x`                       | live item cancelled                                                                          |
| `w`                       | up to 50 conditional write requests `{ opId, id, baseRevision, kind, payload }` to an arbiter |
| `W`                       | the arbiter's per-request results `{ opId, id, ok, revision, reason? }` to the requester     |
| `a`                       | a temporary mark's author publishes accepted versions and tombstones `[id, revision]`        |
| `g`                       | the authenticated operator authorises an accepted temporary placement at one revision; also replayed on join |
| `c`                       | clear wet media only (`scope: "media"`)                                                     |
| `L`                       | upsert up to 50 layer / group nodes (create, rename, reorder, opacity, blend, mask, lock…)   |
| `Ld`                      | request that the active GM remove empty layer / group metadata; it replies with `W`         |
| `q` / `r`                 | late joiner asks for temporary marks / a peer replies with its own                           |
| `ms` / `mp` / `me` / `mu` | wet-media stroke start / points / end / undo                                                 |
| `mq` / `mr`               | late joiner asks for wet-media strokes / a peer replays its own recent ones                  |
| `n`                       | the GM refused to store an item (permission, budget, count)                                  |

Receivers drop messages from themselves or unknown users, over 256 KB, or malformed, and apply per-sender token buckets
for messages, points and items. Preview traffic has its own budget so it cannot crowd out final items. Each handler
re-checks the sender's role against the world permission settings and whether they may modify the target item.
The sender paces non-preview messages in order when a batch exceeds the burst budget. A large edit may arrive at
other clients in stages, but later undo or delete messages stay behind it in the queue.

**Permanent marks.** The author sends `e` with `persist`; the active GM validates, checks the budget and batches a Scene
update (60 ms); every client then reads the flags (`updateScene`) and shows the mark from the tile cache. The GM's
`SceneWriter` also knows items that are queued or being written, so a request that arrives before the write lands is
decided against the newest state. Deleting writes a tombstone `flags.canvas-scribble.tombs.<id> = { r, a, t }`
(revision, author, time; the newest 512 are kept). `e` / `s` never recreate a tombstoned id.

### Concurrent edits and history

Every change to an existing mark — move, transform, recolour, partial erase, text, layer move or mask change, delete,
clear, layer deletion, undo and redo — goes through one path (`#edit` / `#submit` in `session.ts`): a
request `{ opId, id, baseRevision, kind: update | delete | restore, payload }` sent to the mark's **arbiter**.

- The active GM arbitrates permanent marks, reading `SceneWriter`'s queued, in-flight and stored state. The author's
  client arbitrates its temporary marks, so authors keep editing them without a GM. When the author is offline, a
  manager's edit of their temporary mark returns `unavailable`. The GM's and the author's own edits use the same
  arbitration locally.
- The arbiter re-checks permission, ownership, layer locks and budgets against the authenticated sender, accepts only
  a request whose `baseRevision` equals the current revision (or, for `restore`, the tombstone's revision) and
  assigns the next revision. The first valid request wins; later ones get `conflict` with the current revision.
  Results are de-duplicated by `opId`. A permanent result is sent only after the Scene write succeeded (`failed`
  otherwise); a temporary one is published with `a` at once. Results only count from the user the request went to,
  and known versions and tombstones prevent a late `W`, Scene update or `a` copy from stepping back.
  The receipt timer starts when a request leaves the send queue. A missing receipt triggers a retry with the
  same `opId`; an authenticated later answer can still settle an unconfirmed operation locally.
- The author remains responsible for temporary `a` / `r` snapshots. When a manager can write to a layer the author
  cannot, the manager's separate `g` authorises that placement without giving the author write permission there.
  Receivers can process the snapshot and its authorisation in either order.
- Edits show at once in a display overlay (`core/display.ts`) over the store; previews (drag, text, partial eraser)
  live there too. A refusal, cancel or failure only drops the overlay — the gesture-start snapshot is never written
  back. A second own edit built on a pending preview of the same base continues from the confirmed revision.
- History (`core/history.ts`) stores per object the before / after content and each side's last confirmed revision.
  Undo and redo are new conditional writes, serialized behind pending edits; only accepted objects move to the other
  stack, and a refused step is dropped. After an accepted step the neighbouring command's expected revision moves to
  the new revision only when it was exactly the revision just replaced (the local confirmed chain), so
  v0 → v1 → v2, undo → v3 (v1 content), undo → v4 (v0 content) works, while a remote edit in between makes undo
  report a conflict instead of rebasing.
- Clear uses the requester's confirmed snapshot. Layer removal applies explicit item changes first and removes
  metadata only after those changes are accepted and the GM checks for remaining occupants. Conflicts leave the
  layer in place; accepted item changes are still undoable. Temporary marks of offline authors stay until they expire.

## Drawing aids

All aids are client-side: they shape the points before an item exists, so the protocol, validation and permissions are
unchanged. Per-user preferences live in `state/prefs.ts`; per-scene guides in a hidden client setting (`guides`,
validated by `assist/guides-model.ts`, debounced writes, newest 40 scenes).

- **Input pipeline** (`tools/gestures.ts` → `brush/recorder.ts`): raw samples → dejitter (One Euro filter) →
  stabilizer (`lazy` string or time-window `average`, fed by a 16 ms tick while the pen rests) → streamline →
  ruler constraint → points. Filters work in CSS pixels (`unitsPerPx`), so zoom does not change their feel. On lift
  the stabilizer can catch up to the pen tip; optional Laplacian post-smoothing keeps point count and endpoints.
- **Symmetry** (`brush/symmetry.ts`): mirror, quad, radial and kaleidoscope modes as 3×3 matrices around a per-scene,
  per-mode centre with a rotatable axis. Copies are ordinary items made by `transformItem`, so they sync like any
  other mark. Shapes, polygons and arrows get companions too.
- **Rulers** (`assist/`): perspective rulers with 1–3 vanishing points (optional parallels) and centripetal
  Catmull–Rom curve rulers (open / closed, optional parallel offset). A stroke starting within 32 px of a curve follows
  it; otherwise the perspective lock picks the closest direction after 10 px of travel. Line and arrow tools use the
  perspective lock only. Alt at pointer down draws freely.
- **Selection & free transform** (`session.ts`, `tools/transform.ts`, `tools/lasso.ts`): marquee or lasso,
  touch / contain, Shift adds, Ctrl removes. Every transform is a 3×3 matrix in a reference space (map units, or
  screen units around the viewport centre) conjugated into each item's anchor space. `transformItem` maps points,
  per-point and nib angles, size (√|det|), erase masks and text; rectangles and ellipses stay native when the
  transform keeps them axis-aligned and otherwise become closed polygons. Items being dragged are drawn as sprites
  (renderer transient set) and committed once as a single undoable conditional write (chunked `w`). Committed geometry
  uses the same validation locally and remotely; items the user may no longer modify or that would leave the scene
  extent are restored.

## Brush dynamics

Sensors mapped through response curves onto brush parameters (`brush/dynamics.ts`, `brush/curve.ts`; Brush Studio
section in `ui/dynamics-editor.ts`). Code and data use short ids: sensors `p` pressure, `t` tilt, `v` speed,
`d` direction, `r` random; targets `size`, `flw` flow, `hrd` hardness, `ang` angle, `asp` flatness, `sct` scatter,
`spc` spacing.

- **Recorded vs. derived.** The recorder stores raw, normalised sensor data only when the stroke's dynamics use it:
  pressure in the points' z, pen tilt (`altitudeAngle`, else `tiltX`/`tiltY`) and drawing speed (from client positions
  in CSS px/ms, smoothed over ≈ 30 ms, `1 − exp(−v / 1.2)`). Simplification keeps channels aligned and checks
  sensor changes along the path both before and after the mapped curves. Direction comes from the stroke tangent at
  render time (`abs`, `rel` to the first heading, `axial` = |sin(heading − nib)|). Random uses a counter hash of the
  item id per dab and mapping (`dab`), one value per stroke (`stroke`), or simplex noise along the stroke (`smooth`).
  Reading that sensor does not advance the painter's random number generator.
- **Mapping.** `style.brush.dyn` holds per target `{ lo, hi, m?, src[] }`: each source's curve output is combined
  (`mul`, `min`, `max`, `add`) into f ∈ [0, 1], then `value = base × lerp(lo, hi, f)`, or `base + lerp(lo, hi, f)`
  degrees for `ang`. At most 4 sources per target. `sanitizeDynamics` validates and canonicalises every spec from
  sockets, flags, preferences and imported presets.
- **Curves.** Codes `lin`, `inv`, `s`, `pow:g`, `thr:t`, or `p:x,y;…` with 2–8 control points (0..255 integers,
  increasing x) interpolated by a Fritsch–Carlson monotone cubic (no overshoot) and baked into a 1024-entry table.
  Parametric curves evaluate analytically.
- **Renderers.** The dab engine supports every target, per dab. Spacing scales the distance to the next dab, still
  capped by `MAX_DABS_PER_ITEM`. Dynamic hardness is quantised to tenths, and dynamic flatness stretches the
  base-aspect sprite, so the tip-sprite cache stays small. Splatter angles rotate the droplet cloud. Chisel nibs
  support size, flatness and angle per footprint. Reflections reverse dynamic angle offsets. Ribbon brushes (ink,
  pencil, soft, watercolour, neon) support size: they sample in stroke space independent of the view and pass the
  width multiplier m to perfect-freehand as z = m / 2 with thinning 1, giving a diameter of exactly size × m.
  Monoline and pixel brushes have no dynamics. `itemBounds` grows with the largest size / scatter multiplier.
- **Compatibility.** Items without `dyn` use the original painter code, and an identical draw-call trace was checked
  for every brush. `diffBrushOverride` drops a `dyn` equal to the brush's built-in response (`defaultDynamics`), so
  default strokes stay small and look as before. A custom `dyn` with no mappings (`{}`) turns the built-in pressure
  response off.
- **Studio.** Turn on custom dynamics, pick a target, add sensors, and edit their curves: drag points, click to add,
  double-click or right-click to remove. The preview doubles as a test pad: a stroke drawn there with the pen is
  kept (per brush) and re-rendered as settings change, while a marker shows the current sensor value on the
  selected curve. Wet-media (paint tool) brushes do not use these dynamics.

## Wet media (paint tool)

The paint tool simulates the medium instead of drawing a shape: a stroke is a list of input points, and what ends up
on the map is the result of brush ↔ paper exchange and fluid physics. Code in `src/media/`.

- **Grid.** World-anchored cells of 2 map units (`layout.ts`), in chunks of 128 × 128 cells, created on demand. A chunk
  is _wet_ (awake: water, saturation, oil, outflows, suspended pigment) or _dry_ (deposited pigment only).
- **Pigment** (`pigment.ts`, `spectral-tables.ts`). Twelve channels per cell: absorption K in 8 spectral groups,
  scattering S, amount A, granulation G, staining F. Colours are turned into K/S with the spectral reflectance model
  of spectral.js (tables generated by `tools/gen-spectral.mjs`). Display uses two-constant Kubelka–Munk for a layer
  of finite thickness: reflectance R and transmittance T per group, projected to sRGB. Body paint (gouache, oil)
  scatters and covers; glazes (watercolour, ink) mostly absorb, so layers darken and mix subtractively.
- **Brush** (`dabs.ts`, `brushes.ts`). Strokes are resampled into dabs at fixed spacing (deterministic). The brush is
  a reservoir of 8 bristle bands, each holding pigment and water. Each dab deposits from the bands and picks up the
  wet paint under them (gathered before the batch), so wet colour is dragged along and mixed; as the load runs out a
  contact threshold on the paper relief produces dry-brush breaks. Bands even out between dabs (wicking).
- **Paper** (`paper.ts`). A periodic 256² tile per scene (seeded by the scene id): relief, absorbency, fibre
  direction. Papers differ in absorption, capacity, capillary diffusion and anisotropy, how much pigment the capillary
  flow carries, how long pigment stays mobile in damp fibres (`bleed`), tooth and evaporation.
- **Physics** (`sim/cpu.ts`, constants in `sim/physics.ts`), every 50 ms: (A) virtual-pipe outflows from water and
  relief pressure, with surface tension at dry cells and viscosity from suspended pigment; (B) mass-conserving
  transport of water and suspended pigment; (C) capillary diffusion of saturation along the fibres carrying a capped
  share of pigment; (D) absorption, evaporation (faster at wet edges → edge darkening), settling (faster for
  granulating pigment in the paper's valleys, and once the cell dries), re-wetting lift of non-staining deposits.
  Oil keeps paint mobile far longer than water.
- **Backends.** `CpuBackend` is the reference: Float32 planes, only an activity rectangle per chunk is processed.
  `GpuBackend` (`sim/gpu.ts`) runs the same passes as WebGL2 fragment shaders over an atlas of RGBA32F textures
  (2×2 chunk slots, growing to 6×6). The engine reserves every chunk needed by a batch before gathering paint and
  can dry the oldest wet chunks early to fit it (up to 16 wet chunks on CPU and 36 on GPU). The GPU backend is only used
  after `gpuSelfTest` ran the same strokes on both and they agreed (state, gather and display); `auto` also
  skips software rasterisers. Setting _Paint simulation backend_ (client) forces `cpu` or `gpu`.
- **Engine** (`engine.ts`) runs in a module worker (`worker.ts`; inline fallback if workers are unavailable). It
  queues dabs, steps the wet chunks, dries a chunk when its wet time ends or it and its neighbours are quiet, posts
  chunk displays (R on top, T² below) and handles undo snapshots, bakes and loads. Dry chunks keep compressed
  deposits; display buffers cover the viewport only, with reduced resolution at low zoom and a cap per engine tick.
- **Display** (`render/media-layer.ts`). Per chunk a MULTIPLY sprite with T² and an ADD sprite with R reproduce the
  composite `R + T²·map` in the primary group (sort layer 645: under the "below" scribbles and tokens, under fog).
- **Network.** Strokes travel as inputs (`ms` start, `mp` points, `me` end, `mu` undo). Each client simulates locally,
  then reconciles with the GM's bakes. Late joiners load the bakes and ask (`mq`) peers for their recent strokes
  (`mr`, ≤ 20 per message). Each bake records which dabs it covers for that chunk so a cross-chunk stroke can replay
  where it is still missing. When a bake arrives after local paint, the engine reapplies the missing dabs from its
  bounded replay log; if that history is incomplete, it keeps the local paint. Clients cache recent inputs for scene
  switches; the GM also receives strokes from scenes it is not viewing. Receivers sanitize strokes and check the
  sender's `media` permission (default Trusted Player).
- **Persistence.** Saving and drying are independent. Local strokes are synchronously recorded on pen down and pen up,
  with live points refreshed alongside the 33 ms input batches, in a bounded browser recovery journal scoped to world,
  scene and authenticated user (200 strokes / 40,000 points / 1 MiB). An interrupted gesture recovers as an ended stroke.
  The active GM checkpoints the viewed scene after stroke ends (300 ms batching) and approximately every 10 seconds,
  and also checkpoints when leaving a scene. Wet checkpoints carry lossless Float32 water, saturation, oil, outflows,
  suspended and deposited pigment, plus the remaining wet time, in a versioned compressed `csWt` PNG chunk. Reload
  resumes that state; time spent closed does not advance drying. Dry chunks keep the smaller binary16 deposit format.
  Checkpoints retain per-chunk dab coverage so recovered inputs and peer replays do not double-paint saved strokes.
  After files and flag references are durable, the GM publishes bounded input receipts (`media.saved`, 512 ids) so
  clients can release their recovery journals. `media.clearedAt` prevents offline journals from reviving cleared paint;
  successful undo also drops its recovery input. Journal recovery re-checks the local user's paint permission.
  Unavailable/full local storage reports a warning; unsent or unacknowledged inputs remain dependent on that browser.
  The GM wraps the exact checkpoint PNG bytes in a versioned base64 JSON envelope and uploads it with `FilePicker` to
  `worlds/<world>/canvas-scribble/<scene>/<cx>_<cy>_<f>.json`. This prevents image-optimization modules from converting
  simulation data to WebP or altering its pixels. The Scene flag `flags.canvas-scribble.media` keeps
  `{ paper, chunks: { c<cx>_<cy>: { r, t, n, f, format: "json" } } }`. Each upload gets a new file ID.
  Paths are derived from validated IDs; older flags without `format` still load PNG, and those without `f` use
  `<cx>_<cy>.png`. The _Paint storage
  budget_ covers current Scene references, including pending writes (2048 chunks at most). Superseded or cleared
  files remain on disk.
  Natural drying and _Dry now_ produce stable deposit bakes. _Dry now_ waits for uploads and Scene flag writes before
  confirming a save and guards page refresh while saving; it is not required for autosave.
  Uploads must confirm the expected file path. Failed uploads and flag writes receive bounded retries; failed flag
  writes remain queued, and failed uploads leave the dry chunk available for another _Dry now_. Failed bake loads
  are retried and report a warning even when debug logging is disabled. Confirmed HTTP 404/410 or corrupt files are
  skipped for that revision without deleting their references; new paint can replace the missing checkpoint.
  Permissions/network/server failures still block replacing an unloaded base. Upload retries invalidate the directory
  cache so a deleted folder can be recreated. Missing or converted old paint requires an intact backup to restore.

## Rendering

- **Tile cache** (stored marks below the first non-normal blend in each map layer): 512 px canvases (508 px inner + 2 px
  bleed), resolution tier = next power of two of device pixels per unit (1/16 … 8). Visible tiles are built nearest-first
  within a 6 ms frame budget (at least one per
  frame); the shown tier only switches when all visible tiles of the new tier are ready. New marks are painted onto
  existing tiles in place when they are the newest; other changes rebuild the affected tiles. Least-recently-used
  tiles are evicted across all segments by a shared global `TextureBudget` (default 128 MiB).
- **Layers & segment compiler** (`core/layers.ts`, `render/compose.ts`, `render/composite2d.ts`, `render/segments.ts`,
  `render/backdrop-blend.ts`): the three Foundry stacking positions (`below`, `above`, `top`) act as fixed root planes
  holding a validated, depth-bounded (≤ 4), cycle-free layer/group tree persisted one node per Scene flag key
  (`flags.canvas-scribble.layers.<id>`) using lexicographic base62 fractional indexing. Unmodified scenes keep three
  virtual base layers and compile to one `PassSegment` per plane (identical to the legacy pipeline). Multi-layer planes
  compile consecutive flattenable layers/groups (including arbitrary opacities, all 16 W3C blend modes inside Canvas2D,
  Alpha Lock `style.atop`, clipping groups, and vector-item layer masks `role: "mask"`) into `FlatSegment`s, splitting
  plane-level non-normal blends (`BlendSegment`), scene-facing per-item blends (`PassSegment`), and live or preview
  layers (`HotSegment`, ≤ 3 per plane, 1.5 s cooldown). Marks whose appearance depends on group opacity, clipping,
  masks, Alpha Lock or stacking order stay in the tile program while live or fading. Updates are routed to both
  sets of segments while a replacement warms up. Stage-4 WebGL `BackdropBlendFilter` for plane-level advanced blends
  is opt-in (`advancedBlend` client setting, off by default until verified in real Foundry). Wet media sits as a fixed
  node at the bottom of `below`, supporting visibility and exact Kubelka–Munk opacity (`lerp(map, R + T²·map, α)`).
  Merge down is offered only when both layers' settings and the existing stroke timestamps preserve their appearance.
- **Advanced blend test** (`ui/blend-guide.ts`, `ui/blend-dialog.ts`, `render/blend-benchmark.ts`): once `ready` and
  `canvasReady` make the first scene usable, the guide leaves a short delay for the initial render. The hidden
  `advancedBlendGuideSeen` client flag records presentation, including dismissal. Clients that already enabled
  `advancedBlend` skip the prompt. Players and GMs can reopen it through **Advanced blend: test and preview** in
  module settings. Only an explicit choice updates `advancedBlend` through its normal settings change callback.
- **Benchmark scope.** The three side-by-side previews draw fixed local artwork with the real backdrop filter or
  the W3C reference; drawing and readback are outside the timed runs. The benchmark uses the client's WebGL
  renderer at its physical drawing buffer size: an opaque ground, one fixed ink texture and one Overlay blend
  segment. It draws to an isolated single-sample target using its own filter pool. The off path uses normal
  sprite blending; the on path must execute the framebuffer copy and shader in `backdrop-blend.ts`. The renderer's
  target, projection and state are restored after each submission without emitting Foundry scene render events.
  No Scene data is read into the test artwork or changed by the test.
- **Timing.** After the pixel sanity check, three full-size A/B warm-up pairs use the same GPU query path as the
  test. Their results are discarded. Ten measured A/B pairs alternate submission order; medians, sample spread
  and order bias decide whether an estimate is reportable. If a sample is disjoint or the statistics are unstable,
  the attempt releases its resources and the dialog waits 1.5 seconds before starting a fresh attempt. The wait
  and retry repeat while the dialog and scene remain active. Each attempt has its own 3.5 second deadline;
  timeouts, failures, unsupported timing and differences below measurement precision end the sequence.
  The percentage divides the median render time difference by the off median. It describes this fixed blend
  workload, not Foundry FPS or the relative cost of rendering a real map. No CPU timing fallback is used.
  Requests above 8,847,360 physical pixels, unavailable queries and timeouts suppress the estimate. Resize stops
  an active measurement. Hiding the tab, losing the context, unloading the scene or closing the window also
  stops any pending retry.
- **Item sprites** (live, temporary, pending, and stored marks from the first blend upward): sprites blend against
  the scene in drawing order. Each item is rasterised into its own canvas, sized to its bounds
  (capped at 4096 px edge / 8 Mpx), re-rasterised only when it changes or the zoom tier changes; alpha follows the
  lifetime fade.
- **Laser**: one `Graphics` per root, redrawn each frame from point timestamps.
- **Eyedropper**: reads one physical pixel from the next completed screen frame, including map, tokens, wet paint,
  annotations, lighting and fog. It never substitutes an item's source colour. PIXI 7 screen extraction happens
  inside `postrender` (offscreen passes are ignored), so it works without `preserveDrawingBuffer`. Canvas2D uses
  `getImageData` at the same point in the frame. New clicks, preference changes, Escape and scene teardown cancel
  pending picks; failed or timed-out picks preserve the current colour and show a localized warning.
  A DOM hover preview follows the pointer with a swatch and `#RRGGBB`, flips away from viewport edges and cannot
  intercept input or enter the sampled canvas. It keeps at most one read pending and refreshes even when the
  pointer is stationary. Leaving the board, switching tools, touch input, blur and teardown stop preview sampling;
  hovering never changes the selected colour or recent colours.

The debug panel (client setting) shows these counters live; `game.modules.get("canvas-scribble").api.stats` exposes
them to the console.

## Browser harness

`npm run harness`, then serve `dist-dev/` over HTTP with any static server (for example
`python3 -m http.server 8791 --directory dist-dev`) and open:

- `harness.html?user=gm|alice|bob` — one tab per user; tabs talk through `BroadcastChannel`, which plays the server
  (relays sockets with the sender id, applies Scene updates, tracks who is online). Only the GM may update the Scene,
  as in Foundry. Extra parameters: `lang=zh`, `theme=light`, `fog=1`, `zoom=0.5`, `gen=14` (v14 mode, `_del`),
  `latency=ms` (Scene update latency), `skew=ms` (server clock offset).
- `brushes.html` — every brush, shape and item kind rendered with the real painters on dark and light backgrounds.

The harness stores uploaded bakes in IndexedDB (`sim-data/`) and serves them through a patched `fetch`; _reset scene_
clears them.

`window.__cs` offers scripted input for QA: `stroke(points, { pointerType, pressure, shift, dt, hold })` dispatches real
`PointerEvent`s on the board, `wave(...)` makes test paths, `key(code, "keydown" | "keyup", mods)`, `summary()` counts
items by mode and state, `sceneFlags()`.

If Foundry's own stylesheet is available locally, link it into `dist-dev/foundry/` (`foundry2.css`, `all.min.css`) to
compare the UI with the real look; otherwise a Font Awesome fallback is loaded.

## Conventions

- Strict TypeScript, ES modules, `.ts` import specifiers (rewritten to `.js` by the build).
- Only erasable TypeScript syntax (no enums, namespaces or parameter properties) so types can be stripped.
- All user-facing strings go through `lang/*.json` under `CANVAS_SCRIBBLE.*`; run `npm run lint:i18n`.
- Version-dependent Foundry calls belong in `src/foundry/compat.ts`.
- Never trust identity, role or permission data from a payload; use the socket sender id.
