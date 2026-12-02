// 設定パネルで開いて見せるグループの決め方の検査（mise run unit）。
import * as assert from "node:assert/strict";
import * as test from "node:test";
import * as groups from "./groups.ts";
import type * as model from "./model.ts";

const filters = (): model.Filters => ({
  preset: "none",
  brightness: 0,
  contrast: 0,
  saturation: 0,
  hue: 0,
  tint: "#ff8a00",
  tintAmount: 0,
  blur: 0,
});

const base = () => ({
  id: "a",
  parent: null,
  name: "レイヤー",
  visible: true,
  opacity: 100,
  x: 10,
  y: 20,
  width: 100,
  height: 50,
  filters: filters(),
  backdrop: filters(),
  warp: {
    tiltX: 0,
    tiltY: 0,
    style: "none" as model.WarpStyle,
    bend: 0,
    corners: [
      [0, 0],
      [0, 0],
      [0, 0],
      [0, 0],
    ] as [number, number][],
  },
});

const box = (): model.Box => ({
  padding: { top: 0, right: 0, bottom: 0, left: 0 },
  fill: "#ffffff",
  fillEnabled: false,
  borderWidth: 0,
  borderColor: "#1b1f24",
  radius: 0,
});

const text = (): model.TextLayer => ({
  ...base(),
  type: "text",
  runs: [],
  align: "center",
  lineHeight: 130,
  strokeColor: "#1b1f24",
  strokeWidth: 0,
  shadow: false,
  outline: null,
  box: box(),
});

const rect = (): model.ShapeLayer => ({
  ...base(),
  type: "rect",
  fill: "#06c755",
  fillEnabled: true,
  stroke: "#ffffff",
  strokeWidth: 0,
  radius: 0,
});

const frame = (): model.FrameLayer =>
  ({ ...base(), type: "frame", box: box() }) as model.FrameLayer;

const all: groups.Group[] = [
  "char",
  "paragraph",
  "effect",
  "paint",
  "layout",
  "box",
  "geometry",
  "warp",
  "filters",
  "backdrop",
];

const open = (layer: model.Layer) =>
  all.filter((group) => groups.inUse(group, layer));

/** 1 か所だけ変えたレイヤーで、そのグループだけが増えることを確かめる */
const opens = <T extends model.Layer>(
  make: () => T,
  change: (layer: T) => void,
  group: groups.Group,
) => {
  const layer = make();
  assert.equal(groups.inUse(group, layer), false, "変える前は閉じている");
  const before = open(layer);
  change(layer);
  assert.deepEqual(open(layer).toSorted(), [...before, group].toSorted());
};

test.describe("何も設定していないレイヤー", () => {
  test.test("テキストは文字の書式だけ", () => {
    assert.deepEqual(open(text()), ["char", "paint", "layout"]);
  });
  test.test("図形も、いつも使うグループだけ", () => {
    assert.deepEqual(open(rect()), ["char", "paint", "layout"]);
  });
});

test.describe("段落", () => {
  test.test("揃えを変えたら開く", () => {
    opens(text, (layer) => (layer.align = "left"), "paragraph");
    opens(text, (layer) => (layer.align = "right"), "paragraph");
  });
  test.test("行間を変えたら開く", () => {
    opens(text, (layer) => (layer.lineHeight = 131), "paragraph");
    opens(text, (layer) => (layer.lineHeight = 100), "paragraph");
  });
  test.test("テキスト以外では開かない", () => {
    assert.equal(groups.inUse("paragraph", rect()), false);
  });
});

test.describe("効果", () => {
  test.test("縁取りがあれば開く", () => {
    opens(text, (layer) => (layer.strokeWidth = 1), "effect");
  });
  test.test("影があれば開く", () => {
    opens(text, (layer) => (layer.shadow = true), "effect");
  });
  test.test("テキスト以外では、線があっても開かない", () => {
    const layer = rect();
    layer.strokeWidth = 4;
    assert.equal(groups.inUse("effect", layer), false);
  });
});

test.describe("ボックス", () => {
  test.test("背景を塗っていれば開く", () => {
    opens(text, (layer) => (layer.box.fillEnabled = true), "box");
  });
  test.test("枠線があれば開く", () => {
    opens(text, (layer) => (layer.box.borderWidth = 1), "box");
  });
  test.test("角を丸めていれば開く", () => {
    opens(text, (layer) => (layer.box.radius = 1), "box");
  });
  for (const side of ["top", "right", "bottom", "left"] as const)
    test.test(`余白（${side}）があれば開く`, () => {
      opens(text, (layer) => (layer.box.padding[side] = 1), "box");
    });
  test.test("フレームでも同じ", () => {
    opens(frame, (layer) => (layer.box.padding.left = 8), "box");
  });
  test.test("ボックスの無いレイヤーでは開かない", () => {
    assert.equal(groups.inUse("box", rect()), false);
  });
});

test.describe("位置と大きさ", () => {
  test.test("位置や大きさだけでは開かない", () => {
    assert.equal(groups.inUse("geometry", text()), false);
  });
  test.test("不透明度を変えていれば開く", () => {
    opens(text, (layer) => (layer.opacity = 99), "geometry");
    opens(rect, (layer) => (layer.opacity = 0), "geometry");
  });
});

test.describe("空間変形", () => {
  test.test("奥に倒していれば開く", () => {
    opens(text, (layer) => (layer.warp.tiltX = 1), "warp");
    opens(text, (layer) => (layer.warp.tiltY = -1), "warp");
  });
  test.test("曲げ方を選んでいれば開く", () => {
    opens(text, (layer) => (layer.warp.style = "arc"), "warp");
  });
  test.test("4 隅を動かしていれば開く", () => {
    opens(rect, (layer) => (layer.warp.corners[2] = [0.1, 0]), "warp");
    opens(rect, (layer) => (layer.warp.corners[3] = [0, -0.1]), "warp");
  });
  test.test("フレームでは開かない", () => {
    const layer = frame();
    layer.warp.tiltX = 10;
    assert.equal(groups.inUse("warp", layer), false);
  });
});

for (const [group, key] of [
  ["filters", "filters"],
  ["backdrop", "backdrop"],
] as const)
  test.describe(group === "filters" ? "フィルター" : "背面のフィルター", () => {
    test.test("カラーフィルターを選んでいれば開く", () => {
      opens(rect, (layer) => (layer[key].preset = "mono"), group);
    });
    for (const name of [
      "brightness",
      "contrast",
      "saturation",
      "hue",
      "tintAmount",
      "blur",
    ] as const)
      test.test(`${name} を変えていれば開く`, () => {
        opens(rect, (layer) => (layer[key][name] = 1), group);
        opens(rect, (layer) => (layer[key][name] = -1), group);
      });
    test.test("色かぶせの色だけ変えても（強さ 0 なら）開かない", () => {
      const layer = rect();
      layer[key].tint = "#000000";
      assert.equal(groups.inUse(group, layer), false);
    });
  });
