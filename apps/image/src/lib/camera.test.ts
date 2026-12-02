// キャンバスの拡大・縮小と視点移動の計算の検査（mise run unit）。
import * as assert from "node:assert/strict";
import * as test from "node:test";
import * as camera from "./camera.ts";

const near = (actual: number, expected: number) =>
  assert.ok(Math.abs(actual - expected) < 1e-9, `${actual} ≠ ${expected}`);

test.describe("ホイールの量を px にそろえる", () => {
  test.test("px はそのまま", () => {
    assert.equal(camera.wheelPixels(37, 0, 600), 37);
  });
  test.test("行は 1 行 16px", () => {
    assert.equal(camera.wheelPixels(3, 1, 600), 48);
  });
  test.test("ページは表示の高さ", () => {
    assert.equal(camera.wheelPixels(-1, 2, 600), -600);
  });
});

test.describe("Ctrl+ホイールの倍率", () => {
  test.test("動かしていなければ変わらない", () => {
    assert.equal(camera.wheelZoom(0), 1);
  });
  test.test("トラックパッドの細かい入力は、そのままの量で変わる", () => {
    near(camera.wheelZoom(-4), Math.exp(0.04));
    near(camera.wheelZoom(4), Math.exp(-0.04));
    near(camera.wheelZoom(10), Math.exp(-0.1));
    near(camera.wheelZoom(-10), Math.exp(0.1));
  });
  test.test("マウスのホイール 1 目盛りは約 10%（何倍にも飛ばない）", () => {
    near(camera.wheelZoom(-100), Math.exp(0.1));
    near(camera.wheelZoom(100), Math.exp(-0.1));
    near(camera.wheelZoom(-120), camera.wheelZoom(-11));
    near(camera.wheelZoom(120), camera.wheelZoom(11));
  });
  test.test("手前に回すと縮小、奥に回すと拡大", () => {
    assert.ok(camera.wheelZoom(100) < 1);
    assert.ok(camera.wheelZoom(-100) > 1);
  });
  test.test("拡大と縮小を同じだけ行うと元に戻る", () => {
    near(camera.wheelZoom(100) * camera.wheelZoom(-100), 1);
    near(camera.wheelZoom(3) * camera.wheelZoom(-3), 1);
  });
});

test.describe("ホイールでの視点移動", () => {
  test.test("縦・横はそのまま", () => {
    assert.deepEqual(camera.wheelPan(5, 40, false), { x: 5, y: 40 });
    assert.deepEqual(camera.wheelPan(0, 40, false), { x: 0, y: 40 });
  });
  test.test("Shift を押しながらの縦は横に動かす", () => {
    assert.deepEqual(camera.wheelPan(0, 40, true), { x: 40, y: 0 });
  });
  test.test("Shift でも、横の量が来ていればそのまま", () => {
    assert.deepEqual(camera.wheelPan(40, 0, true), { x: 40, y: 0 });
    assert.deepEqual(camera.wheelPan(7, 3, true), { x: 7, y: 3 });
  });
});

test.describe("2 本指", () => {
  test.test("間隔と中点", () => {
    assert.deepEqual(camera.pinch({ x: 10, y: 20 }, { x: 40, y: 60 }), {
      distance: 50,
      x: 25,
      y: 40,
    });
    assert.deepEqual(camera.pinch({ x: 40, y: 60 }, { x: 10, y: 20 }), {
      distance: 50,
      x: 25,
      y: 40,
    });
  });
  test.test("指が重なっても間隔は 0 にならない（割り算に使う）", () => {
    assert.equal(camera.pinch({ x: 5, y: 5 }, { x: 5, y: 5 }).distance, 1);
    assert.equal(camera.pinch({ x: 5, y: 5 }, { x: 5.5, y: 5 }).distance, 1);
  });
});
