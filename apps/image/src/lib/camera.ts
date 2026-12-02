// キャンバスの表示（拡大・縮小と視点移動）の計算。画面の要素には触らない。

/** ホイールの 1 回の入力で拡大・縮小に使う量の上限（px 相当） */
const ZOOM_STEP = 10;
/** 拡大・縮小の速さ（px あたり）。ZOOM_STEP と合わせて、1 回の入力で約 10% まで */
const ZOOM_SPEED = 0.01;
/** deltaMode が「行」のときの 1 行の高さ（px） */
const LINE = 16;

/** ホイールの量を px にそろえる（deltaMode: 0 = px、1 = 行、2 = ページ） */
export const wheelPixels = (delta: number, deltaMode: number, page: number) =>
  deltaMode === 1 ? delta * LINE : deltaMode === 2 ? delta * page : delta;

/**
 * Ctrl+ホイール（トラックパッドのピンチも同じ）で掛ける倍率。
 * マウスのホイールは 1 目盛りで 100px 前後と大きく、そのまま使うと 1 目盛りで何倍にも変わってしまう。
 * 1 回の入力で使う量を抑え、1 目盛りで約 10% ずつ変わるようにする（トラックパッドの細かい入力はそのまま使う）
 */
export const wheelZoom = (pixels: number) =>
  Math.exp(-Math.min(ZOOM_STEP, Math.max(-ZOOM_STEP, pixels)) * ZOOM_SPEED);

/**
 * ホイールで視点を動かす量。Shift を押しながらの縦のホイールは横に動かす
 * （ブラウザが横の量に直してくれる環境では、そのまま使う）
 */
export const wheelPan = (dx: number, dy: number, shift: boolean) =>
  shift && dx === 0 ? { x: dy, y: 0 } : { x: dx, y: dy };

/** 2 本指の位置から、指の間隔と中点を出す */
export const pinch = (
  a: { x: number; y: number },
  b: { x: number; y: number },
) => ({
  distance: Math.max(1, Math.hypot(a.x - b.x, a.y - b.y)),
  x: (a.x + b.x) / 2,
  y: (a.y + b.y) / 2,
});
