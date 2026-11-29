import assert from "node:assert/strict";
import { it } from "node:test";
import type { TestContext } from "node:test";
import { sanitizeTree } from "../src/core/layers.ts";
import type { LayerNode } from "../src/core/layers.ts";
import { MapSpace, ScreenSpace } from "../src/core/space.ts";
import { ItemStore } from "../src/core/store.ts";
import { MediaLayer } from "../src/render/media-layer.ts";
import { SceneRenderer } from "../src/render/renderer.ts";
import type { RenderTargets } from "../src/render/renderer.ts";
import { SpriteSet } from "../src/render/sprites.ts";
import { makeItem } from "./helpers.ts";

interface Draw {
  alpha: number;
  mode: string;
  inner: Draw[];
}

class Raster {
  readonly cells = new Set<string>();
  readonly draws: Draw[] = [];
  readonly #states: [number, string][] = [];
  globalAlpha = 1;
  globalCompositeOperation = "source-over";
  save(): void {
    this.#states.push([this.globalAlpha, this.globalCompositeOperation]);
  }
  restore(): void {
    const state = this.#states.pop();
    if (state) [this.globalAlpha, this.globalCompositeOperation] = state;
  }
  setTransform(): void {}
  drawImage(source: Surface): void {
    this.draws.push({ alpha: this.globalAlpha, mode: this.globalCompositeOperation, inner: [...source.raster.draws] });
  }
  putImageData(): void {}
  fillText(): void {}
  strokeText(): void {}
  clearRect(): void {
    this.cells.clear();
    this.draws.length = 0;
  }
  fillRect(x: number, y: number): void {
    this.cells.add(`${x},${y}`);
  }
}

class Surface {
  readonly raster = new Raster();
  #width = 0;
  #height = 0;
  get width(): number {
    return this.#width;
  }
  set width(value: number) {
    this.#width = value;
    this.raster.clearRect();
  }
  get height(): number {
    return this.#height;
  }
  set height(value: number) {
    this.#height = value;
    this.raster.clearRect();
  }
  getContext(): Raster {
    return this.raster;
  }
}

class BaseTexture {
  readonly canvas: Surface;
  constructor(canvas: Surface) {
    this.canvas = canvas;
  }
  update(): void {}
}

class Texture {
  readonly baseTexture: BaseTexture;
  constructor(baseTexture: BaseTexture) {
    this.baseTexture = baseTexture;
  }
  destroy(): void {}
}

class Container {
  name = "";
  destroyed = false;
  visible = true;
  alpha = 1;
  parent?: Container;
  children: Container[] = [];
  position = { set() {} };
  scale = { set() {} };
  addChild<T extends Container>(child: T): T {
    this.children.push(child);
    child.parent = this;
    return child;
  }
  removeChild(child: Container): void {
    this.children = this.children.filter((x) => x !== child);
  }
  destroy(): void {
    this.destroyed = true;
  }
}

class Sprite extends Container {
  zIndex = 0;
  blendMode: number | string = "normal";
  texture: Texture;
  constructor(texture: Texture) {
    super();
    this.texture = texture;
  }
}

const installRendererStubs = (t: TestContext) => {
  const globals = {
    document: { createElement: () => new Surface() },
    PIXI: { Container, Sprite, Texture, BaseTexture, Rectangle: class {}, UPDATE_PRIORITY: { NORMAL: 0 } },
    ImageData: class {},
    OffscreenCanvas: undefined,
  };
  for (const [key, value] of Object.entries(globals)) {
    const original = Object.getOwnPropertyDescriptor(globalThis, key);
    Object.defineProperty(globalThis, key, { configurable: true, value });
    t.after(() => {
      if (original) Object.defineProperty(globalThis, key, original);
      else Reflect.deleteProperty(globalThis, key);
    });
  }
};

const pixel = (over: Parameters<typeof makeItem>[0] = {}) => makeItem({ tool: "pixel", size: 2, ...over });
const firstSprite = (sprites: SpriteSet) => (sprites.container as unknown as Container).children[0] as Sprite;

it("paints a live pixel-brush corner exactly like a fresh preview of the same points", (t) => {
  installRendererStubs(t);
  const store = new ItemStore();
  const updated = new SpriteSet();
  const fresh = new SpriteSet();
  const frame = { now: 1_000_000, scale: 1, tolerance: 0, view: null, deadline: Infinity };
  const straight = pixel({ points: [1, 0.1, 0.5, 8, 0.1, 0.5] });
  updated.put(store.put(straight, "live"));
  updated.frame(frame);
  const before = firstSprite(updated);
  assert.ok(before.texture.baseTexture.canvas.raster.cells.has("4,0"));
  const turned = store.put({ ...straight, points: [...straight.points, 8, 16, 0.5] }, "live");
  updated.put(turned);
  fresh.put(turned);
  updated.frame(frame);
  fresh.frame(frame);
  const actual = firstSprite(updated).texture.baseTexture.canvas.raster.cells;
  const expected = firstSprite(fresh).texture.baseTexture.canvas.raster.cells;
  assert.ok(expected.has("4,-2") && !expected.has("4,0"));
  assert.deepEqual(actual, expected);
  updated.destroy();
  fresh.destroy();
});

const layer = (over: Partial<LayerNode> = {}): LayerNode => ({
  id: "TestLayer000001",
  kind: "layer",
  parent: null,
  plane: "top",
  key: "W",
  name: "Ink",
  vis: true,
  op: 1,
  blend: "normal",
  rev: 0,
  ...over,
});

function layerRenderer(t: TestContext) {
  installRendererStubs(t);
  let tree = sanitizeTree([]);
  let frame: () => void = () => undefined;
  let now = 1_000_100;
  const viewport = { left: 0, top: 0, width: 1100, height: 1000 };
  const store = new ItemStore();
  const space = new MapSpace(
    { sceneX: 0, sceneY: 0, sceneWidth: 1100, sceneHeight: 1000, refW: 1100, refH: 1000, gridSize: 100 },
    { zoom: () => 1, toCanvas: (x, y) => ({ x, y }), toClient: (x, y) => ({ x, y }) },
  );
  const top = new Container();
  const renderer = new SceneRenderer(
    {
      store,
      shows: () => true,
      map: () => space,
      screen: () => new ScreenSpace(viewport),
      viewport: () => viewport,
      layerTree: () => tree,
      layerOf: () => "top",
      now: () => now,
      resolution: () => 1,
    },
    {
      top,
      primary: new Container(),
      overlay: new Container(),
      ticker: { add: (tick: () => void) => (frame = tick), remove() {} },
    } as unknown as RenderTargets,
  );
  t.after(() => renderer.destroy());
  return {
    renderer,
    store,
    top,
    frame: () => frame(),
    setNow: (value: number) => (now = value),
    setLayers: (nodes: LayerNode[]) => {
      tree = sanitizeTree(nodes);
      renderer.syncLayers();
    },
  };
}

it("composites a temporary stroke and its fade inside the same opacity and mask as saved marks", (t) => {
  const { renderer, store, top, frame, setNow, setLayers } = layerRenderer(t);
  const group = layer({
    id: "TestGroup000001",
    kind: "group",
    op: 0.5,
    blend: "pass",
    mask: { on: true, link: true, fill: "reveal" },
  });
  const child = layer({ parent: group.id });
  setLayers([group, child]);
  const mark = pixel({ lid: child.id, points: [551, 501, 0.5], expiresAt: 1_001_000 });
  store.put(mark, "temp");
  const mask = pixel({ lid: group.id, role: "mask", style: { mop: "hide" }, points: [551, 501, 0.5], expiresAt: null });
  store.put(mask, "live");
  const paint = () => {
    for (let i = 0; i < 20; i++) frame();
    const tiles = top.children[0]!.children[0]!.children[0]!;
    const sprite = tiles.children.find((child) => child.visible) as Sprite;
    return sprite.texture.baseTexture.canvas.raster.draws[0]!;
  };
  const first = paint();
  assert.equal(renderer.debugInfo().sprites, 0);
  assert.equal(first.alpha, 0.5);
  assert.equal(first.inner[0]?.alpha, 1);
  assert.equal(first.inner[1]?.mode, "destination-in");
  assert.equal(first.inner[1]?.inner[0]?.mode, "destination-out", "live mask affects the same composition");
  setNow(mark.expiresAt! + mark.fadeDuration / 2);
  assert.equal(paint().inner[0]?.alpha, 0.5, "tile updates during the fade without a store event");
});

it("synchronizes sprite additions and removals while replacement segments warm up", (t) => {
  const { renderer, store, top, frame, setLayers } = layerRenderer(t);
  let perf = 0;
  t.mock.method(performance, "now", () => (perf += 10));
  const ink = layer();
  setLayers([ink]);
  const saved = pixel({ lid: ink.id, points: [551, 501, 0.5], expiresAt: null });
  const removed = pixel({ lid: ink.id, points: [551, 501, 0.5], opacity: 0.3 });
  const added = pixel({ lid: ink.id, points: [552, 501, 0.5], opacity: 0.8 });
  store.put(saved, "stored");
  store.put(removed, "temp");
  frame();
  assert.equal(renderer.debugInfo().sprites, 0, "replacement still warming");
  store.remove(removed.id);
  store.put(added, "temp");
  for (let i = 0; i < 22; i++) frame();
  assert.equal(renderer.debugInfo().sprites, 1);
  const hot = top.children[0]!.children.find((child) => child.name === `canvas-scribble:hot:${ink.id}`)!;
  assert.equal(hot.children[1]!.children[0]?.alpha, added.opacity);
});

it("applies wet-media opacity once, even to a chunk created after the slider changes", (t) => {
  installRendererStubs(t);
  const media = new MediaLayer();
  t.after(() => media.destroy());
  media.opacity = 0.5;
  media.show("0_0", new Uint8ClampedArray(16 * 16 * 8));
  const root = media.container as unknown as Container;
  const actual = () => root.children.map((group) => root.alpha * group.alpha * group.children[0]!.alpha);
  assert.deepEqual(actual(), [0.5, 0.5]);
  media.opacity = 0.25;
  assert.deepEqual(actual(), [0.25, 0.25]);
});

it("keeps a saved blend on the scene, with earlier cached strokes below it and later strokes above it", (t) => {
  installRendererStubs(t);
  const viewport = { left: 0, top: 0, width: 500, height: 500 };
  const space = new MapSpace(
    { sceneX: 0, sceneY: 0, sceneWidth: 500, sceneHeight: 500, refW: 500, refH: 500, gridSize: 100 },
    { zoom: () => 1, toCanvas: (x, y) => ({ x, y }), toClient: (x, y) => ({ x, y }) },
  );
  let frame: () => void = () => undefined;
  const top = new Container();
  const targets = {
    top,
    primary: new Container(),
    overlay: new Container(),
    ticker: { add: (tick: () => void) => (frame = tick), remove() {} },
  } as unknown as RenderTargets;
  const store = new ItemStore();
  const renderer = new SceneRenderer(
    {
      store,
      shows: () => true,
      viewport: () => viewport,
      map: () => space,
      screen: () => new ScreenSpace(viewport),
      layerOf: () => "top",
      resolution: () => 1,
      now: () => 1_000_100,
    },
    targets,
  );
  const early = pixel({ color: "#0000ff", expiresAt: null, points: [25, 25, 0.5] });
  const blend = pixel({ ...early, id: "blend", createdAt: early.createdAt + 1, style: { blend: "multiply" } });
  const late = pixel({ ...early, id: "late", color: "#00ff00", createdAt: early.createdAt + 2 });
  const [tiles, sprites] = top.children[0]!.children as [Container, Container];
  const paintOrder = () =>
    (sprites.children as Sprite[])
      .slice()
      .sort((a, b) => a.zIndex - b.zIndex)
      .map((s) => s.blendMode);
  store.put(early, "stored");
  store.put(late, "stored");
  store.put(blend, "pending");
  frame();
  assert.deepEqual(paintOrder(), ["multiply"]);

  store.put(blend, "stored");
  for (let i = 0; i < 10; i++) frame();
  assert.ok(
    tiles.children.some((c) => c.visible),
    "the earlier normal stroke is still cached",
  );
  assert.deepEqual(paintOrder(), ["multiply", "normal"], "the later normal stroke stays above the blend");
  assert.equal(renderer.debugInfo().stored, 3);

  store.remove(blend.id);
  for (let i = 0; i < 10; i++) frame();
  assert.deepEqual(paintOrder(), [], "ordinary strokes return to the tile cache when the blend is gone");
  assert.ok(tiles.children.some((c) => c.visible));
  renderer.destroy();
});

it("hides an edited item from saved tiles and temporary sprites without mutating canonical data", (t) => {
  installRendererStubs(t);
  const viewport = { left: 0, top: 0, width: 500, height: 500 };
  const space = new MapSpace(
    { sceneX: 0, sceneY: 0, sceneWidth: 500, sceneHeight: 500, refW: 500, refH: 500, gridSize: 100 },
    { zoom: () => 1, toCanvas: (x, y) => ({ x, y }), toClient: (x, y) => ({ x, y }) },
  );
  let frame: () => void = () => undefined;
  const top = new Container();
  const store = new ItemStore();
  const renderer = new SceneRenderer(
    {
      store,
      shows: () => true,
      viewport: () => viewport,
      map: () => space,
      screen: () => new ScreenSpace(viewport),
      layerOf: () => "top",
      resolution: () => 1,
      now: () => 1_000_100,
    },
    {
      top,
      primary: new Container(),
      overlay: new Container(),
      ticker: { add: (tick: () => void) => (frame = tick), remove() {} },
    } as unknown as RenderTargets,
  );
  const item = makeItem({ kind: "text", tool: "text", text: "original", points: [25, 25, 0.5], expiresAt: null });
  const [tiles, sprites] = top.children[0]!.children as [Container, Container];
  store.put(item, "stored");
  frame();
  assert.ok(tiles.children.some((c) => c.visible));
  renderer.setEditingText(item.id);
  frame();
  assert.ok(tiles.children.every((c) => !c.visible));
  assert.equal(store.get(item.id)?.item, item);
  const changed = { ...item, text: "remote", revision: 1 };
  store.put(changed, "stored");
  renderer.refresh();
  frame();
  assert.ok(tiles.children.every((c) => !c.visible));
  renderer.setEditingText(null);
  frame();
  assert.ok(tiles.children.some((c) => c.visible));
  assert.equal(store.get(item.id)?.item.text, "remote");
  store.put({ ...changed, expiresAt: 1_060_000 }, "temp");
  frame();
  assert.equal(sprites.children.length, 1);
  renderer.setEditingText(item.id);
  frame();
  assert.equal(sprites.children.length, 0);
  renderer.setEditingText(null);
  frame();
  assert.equal(sprites.children.length, 1);
  renderer.destroy();
});
