// 設定パネルのグループ（折りたたみ）のうち、選んだレイヤーで使っているものを決める。
// model.ts はブラウザ用の部品も読み込むので、型だけを借りる（単体テストから読めるようにする）
import type * as model from "./model.ts";

export type Group =
  | "char"
  | "paragraph"
  | "effect"
  | "paint"
  | "layout"
  | "box"
  | "geometry"
  | "warp"
  | "filters"
  | "backdrop";

/** 新しいテキストの段落の設定（model.createText と同じ値） */
const PARAGRAPH = { align: "center", lineHeight: 130 };

const boxInUse = (box: model.Box) =>
  box.fillEnabled ||
  box.borderWidth > 0 ||
  box.radius > 0 ||
  box.padding.top !== 0 ||
  box.padding.right !== 0 ||
  box.padding.bottom !== 0 ||
  box.padding.left !== 0;

const filtersInUse = (filters: model.Filters) =>
  filters.preset !== "none" ||
  filters.brightness !== 0 ||
  filters.contrast !== 0 ||
  filters.saturation !== 0 ||
  filters.hue !== 0 ||
  filters.tintAmount !== 0 ||
  filters.blur !== 0;

/** 曲げ方を選んだだけ（強さ 0）でも、設定の途中なので使っている扱いにする */
const warpInUse = (warp: model.Warp) =>
  warp.tiltX !== 0 ||
  warp.tiltY !== 0 ||
  warp.style !== "none" ||
  warp.corners.some(([x, y]) => x !== 0 || y !== 0);

/**
 * そのグループの設定を、このレイヤーが使っているか（使っているグループだけ開いて見せる）。
 * 文字の書式・塗りと線・並べ方は、そのレイヤーの見た目そのものなので、いつも使っている扱いにする。
 * それ以外は、何もしない値（余白 0、フィルターなし、不透明度 100% など）から変えてあれば使っている
 */
export const inUse = (group: Group, layer: model.Layer): boolean => {
  switch (group) {
    case "char":
    case "paint":
    case "layout":
      return true;
    case "paragraph":
      return (
        layer.type === "text" &&
        (layer.align !== PARAGRAPH.align ||
          layer.lineHeight !== PARAGRAPH.lineHeight)
      );
    case "effect":
      return layer.type === "text" && (layer.strokeWidth > 0 || layer.shadow);
    case "box":
      return "box" in layer && boxInUse(layer.box);
    case "geometry":
      return layer.opacity !== 100;
    case "warp":
      return layer.type !== "frame" && warpInUse(layer.warp);
    case "filters":
      return filtersInUse(layer.filters);
    case "backdrop":
      return filtersInUse(layer.backdrop);
  }
};
