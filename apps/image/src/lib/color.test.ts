// 色の 16 進数コードの読み取りの検査（mise run unit）。
import * as assert from "node:assert/strict";
import * as test from "node:test";
import * as color from "./color.ts";

test.describe("16 進数コードを読む", () => {
  test.test("#rrggbb はそのまま", () => {
    assert.equal(color.parseHex("#12abef"), "#12abef");
  });
  test.test("大文字は小文字にそろえる", () => {
    assert.equal(color.parseHex("#12ABEF"), "#12abef");
    assert.equal(color.parseHex("#F80"), "#ff8800");
  });
  test.test("# が無くても読む", () => {
    assert.equal(color.parseHex("12abef"), "#12abef");
    assert.equal(color.parseHex("f80"), "#ff8800");
  });
  test.test("3 桁は 1 桁ずつ 2 回繰り返す", () => {
    assert.equal(color.parseHex("#1a9"), "#11aa99");
  });
  test.test("前後の空白は無視する", () => {
    assert.equal(color.parseHex("  #12abef\n"), "#12abef");
  });
  test.test("桁数が合わないものは読まない", () => {
    for (const input of ["", "#", "#1", "#12", "#1234", "#12345", "#1234567"])
      assert.equal(color.parseHex(input), null, input);
  });
  test.test("16 進数でない文字や、余計な文字があるものは読まない", () => {
    for (const input of [
      "#12abeg",
      "red",
      "##12abef",
      "#12 abef",
      "x#12abef",
      "#12abefx",
      "#fffx",
      "x#fff",
    ])
      assert.equal(color.parseHex(input), null, input);
  });
});
