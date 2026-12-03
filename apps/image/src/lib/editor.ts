// IMAGE のエディター本体。ページの要素に操作を結び付け、ドキュメントの状態・履歴・描画を管理する。
import * as motion from "#ui/motion.ts";
import * as camera2d from "./camera";
import * as color from "./color";
import * as draft from "./draft";
import * as exporter from "./exporter";
import * as filters from "./filters";
import * as fontpicker from "./fontpicker";
import * as fonts from "./fonts";
import * as fontsize from "./fontsize";
import * as groups from "./groups";
import * as importer from "./importer";
import * as layout from "./layout";
import * as model from "./model";
import * as outline from "./outline";
import * as project from "./project";
import * as render from "./render";
import * as richedit from "./richedit";
import * as upscale from "./upscale";
import * as snap from "./snap";
import * as text from "./text";
import * as warp from "./warp";

const HISTORY_LIMIT = 100;
/** スナップが効く距離（画面上の px） */
const SNAP_DISTANCE = 8;
const MIN_SCALE = 0.02;
const MAX_SCALE = 16;
/** ＋・－ のボタン 1 回で変える倍率 */
const ZOOM_BUTTON = 1.1;
/** 2 回のタップをダブルタップとみなす間隔（ms） */
const DOUBLE_TAP = 350;
/** 編集欄から離れても書式を変える範囲を見せるハイライトの名前 */
const HIGHLIGHT = "tb-text-selection";
/** キャンバスの下に置く拡大・縮小のボタンの分の余白（px） */
const ZOOM_BAR_SPACE = 52;

type Handle = "nw" | "n" | "ne" | "e" | "se" | "s" | "sw" | "w";

type Drag =
  | {
      kind: "move";
      id: string;
      startX: number;
      startY: number;
      origin: model.Layer;
      /** 動かす前のレイヤーすべて（取り消すときに戻す。フレームは中身も一緒に動く） */
      before: model.Layer[];
      moved: boolean;
    }
  | {
      kind: "resize";
      id: string;
      handle: Handle;
      startX: number;
      startY: number;
      origin: model.Layer;
      before: model.Layer[];
    }
  | {
      kind: "warp";
      id: string;
      corner: model.Corner;
      before: model.Layer[];
    }
  | {
      kind: "crop-move" | "crop-resize";
      handle: Handle | null;
      startX: number;
      startY: number;
      origin: snap.Box;
    }
  | {
      kind: "pan";
      startX: number;
      startY: number;
      viewX: number;
      viewY: number;
      moved: boolean;
      /** スペース+ドラッグ・中ボタンのドラッグ（レイヤーの上からでも視点を動かす） */
      hand: boolean;
    }
  | {
      kind: "pinch";
      distance: number;
      midX: number;
      midY: number;
      scale: number;
      viewX: number;
      viewY: number;
    };

const $ = <T extends Element>(root: ParentNode, selector: string) =>
  root.querySelector<T>(selector)!;

/** −/+ のボタンなら、その向き */
const stepDirection = (target: EventTarget | null) => {
  const button =
    target instanceof Element
      ? target.closest<HTMLElement>("[data-char-step]")
      : null;
  if (!button) return null;
  return button.dataset["charStep"] === "-1" ? -1 : 1;
};

/** 入力欄（スライダーや選択肢も含む）にフォーカスがあるときは、矢印キーや Delete をそちらに任せる */
const isEditable = (target: EventTarget | null) =>
  target instanceof HTMLElement &&
  (target.isContentEditable ||
    target instanceof HTMLTextAreaElement ||
    target instanceof HTMLSelectElement ||
    target instanceof HTMLInputElement);

/** 大きすぎる画像はキャンバスの上限まで縮めてから使う */
const loadImage = async (file: Blob) => {
  const original = await createImageBitmap(file);
  const size = model.fitSize(original.width, original.height);
  if (!size.scaled) return { blob: file, image: original, scaled: false };
  const canvas = document.createElement("canvas");
  canvas.width = size.width;
  canvas.height = size.height;
  const context = canvas.getContext("2d")!;
  context.imageSmoothingQuality = "high";
  context.drawImage(original, 0, 0, size.width, size.height);
  original.close();
  const type = file.type === "image/jpeg" ? "image/jpeg" : "image/png";
  const blob = await new Promise<Blob>((resolve, reject) =>
    canvas.toBlob(
      (result) => (result ? resolve(result) : reject(new Error("resize"))),
      type,
      0.92,
    ),
  );
  return { blob, image: await createImageBitmap(blob), scaled: true };
};

const handlesFor = (layer: model.Layer): Handle[] =>
  layer.type === "text"
    ? ["nw", "ne", "se", "sw"]
    : ["nw", "n", "ne", "e", "se", "s", "sw", "w"];

const handlePoint = (box: snap.Box, handle: Handle) => ({
  x: handle.includes("w")
    ? box.x
    : handle.includes("e")
      ? box.x + box.width
      : box.x + box.width / 2,
  y: handle.includes("n")
    ? box.y
    : handle.includes("s")
      ? box.y + box.height
      : box.y + box.height / 2,
});

const cursors: Record<Handle, string> = {
  nw: "nwse-resize",
  se: "nwse-resize",
  ne: "nesw-resize",
  sw: "nesw-resize",
  n: "ns-resize",
  s: "ns-resize",
  e: "ew-resize",
  w: "ew-resize",
};

const typeIcons: Record<model.LayerType, string> = {
  image:
    '<svg viewBox="0 0 24 24"><rect x="3" y="5" width="18" height="14" rx="2"/><circle cx="9" cy="10" r="1.6"/><path d="m4 18 5-5 3 3 3-3 5 5"/></svg>',
  text: '<svg viewBox="0 0 24 24"><path d="M5 6V4h14v2M12 4v16M9 20h6"/></svg>',
  rect: '<svg viewBox="0 0 24 24"><rect x="4" y="6" width="16" height="12" rx="1.5"/></svg>',
  ellipse: '<svg viewBox="0 0 24 24"><circle cx="12" cy="12" r="8"/></svg>',
  path: '<svg viewBox="0 0 24 24"><path d="M12 3 5 14l7 7 7-7z"/><circle cx="12" cy="13" r="1.6"/></svg>',
  frame:
    '<svg viewBox="0 0 24 24"><rect x="3" y="4" width="18" height="16" rx="2.5"/><rect x="6.5" y="8" width="4.5" height="8" rx="1"/><rect x="13" y="8" width="4.5" height="8" rx="1"/></svg>',
};

const eyeIcon = (visible: boolean) =>
  visible
    ? '<svg viewBox="0 0 24 24"><path d="M2 12s3.6-7 10-7 10 7 10 7-3.6 7-10 7S2 12 2 12z"/><circle cx="12" cy="12" r="3"/></svg>'
    : '<svg viewBox="0 0 24 24"><path d="M3 3l18 18M10.6 5.1A10 10 0 0 1 12 5c6.4 0 10 7 10 7a17 17 0 0 1-3.1 3.9M6.6 6.6A17 17 0 0 0 2 12s3.6 7 10 7a9.6 9.6 0 0 0 4.4-1"/></svg>';

/** "filters.blur" や "box.padding.top" のような、入れ子の値の指定をたどる（最後の 1 つの手前まで） */
const propPath = (layer: model.Layer, path: string) => {
  const keys = path.split(".");
  const key = keys.pop()!;
  let target: unknown = layer;
  for (const part of keys)
    target =
      typeof target === "object" && target !== null
        ? (target as Record<string, unknown>)[part]
        : undefined;
  return typeof target === "object" && target !== null
    ? { target: target as Record<string, unknown>, key }
    : null;
};

const readProp = (layer: model.Layer, path: string): unknown => {
  const found = propPath(layer, path);
  return found ? found.target[found.key] : undefined;
};

/** 文字が無いときは、編集欄に入力の案内（プレースホルダー）を出す */
const markEmpty = (editor: HTMLElement, layer: model.TextLayer) => {
  editor.toggleAttribute(
    "data-empty",
    layer.runs.every((run) => !run.text),
  );
};

const highlights = () =>
  "highlights" in CSS && typeof Highlight === "function"
    ? CSS.highlights
    : null;

/** 切り抜く枠の最小の大きさ（ドキュメントの px） */
const MIN_CROP = 8;

/** 比率を保ったまま、ドキュメントに収まる一番大きな枠（中央） */
const fitCrop = (doc: model.Doc, ratio: number): snap.Box => {
  const width = Math.min(doc.width, doc.height * ratio);
  const height = width / ratio;
  return {
    x: (doc.width - width) / 2,
    y: (doc.height - height) / 2,
    width,
    height,
  };
};

/** ハンドルで枠の大きさを変える。ドキュメントの外には出さず、比率があれば保つ */
const resizeCrop = (
  doc: model.Doc,
  origin: snap.Box,
  handle: Handle,
  dx: number,
  dy: number,
  ratio: number | null,
): snap.Box => {
  // ドキュメントが最小の大きさより小さいときは、ドキュメントの大きさまで
  const minWidth = Math.min(MIN_CROP, doc.width);
  const minHeight = Math.min(MIN_CROP, doc.height);
  let left = origin.x;
  let top = origin.y;
  let right = origin.x + origin.width;
  let bottom = origin.y + origin.height;
  if (handle.includes("w")) left = model.clamp(left + dx, 0, right - minWidth);
  if (handle.includes("e"))
    right = model.clamp(right + dx, left + minWidth, doc.width);
  if (handle.includes("n")) top = model.clamp(top + dy, 0, bottom - minHeight);
  if (handle.includes("s"))
    bottom = model.clamp(bottom + dy, top + minHeight, doc.height);
  if (ratio) {
    // 小さい方に合わせて縮めるので、ドキュメントからはみ出さない
    let width = right - left;
    let height = bottom - top;
    if (width / height > ratio) width = height * ratio;
    else height = width / ratio;
    if (handle.includes("w")) left = right - width;
    else right = left + width;
    if (handle.includes("n")) top = bottom - height;
    else bottom = top + height;
  }
  return { x: left, y: top, width: right - left, height: bottom - top };
};

/** 画像レイヤーのうち、枠（とぼかしで広がる分）にかかる範囲。レイヤーの左上からの px */
const imageClip = (layer: model.ImageLayer, box: snap.Box): snap.Box => {
  const margin = 1 + filters.blurPadding(layer.filters.blur);
  const left = Math.max(0, Math.floor(box.x - layer.x - margin));
  const top = Math.max(0, Math.floor(box.y - layer.y - margin));
  const right = Math.min(
    layer.width,
    Math.ceil(box.x + box.width - layer.x + margin),
  );
  const bottom = Math.min(
    layer.height,
    Math.ceil(box.y + box.height - layer.y + margin),
  );
  return { x: left, y: top, width: right - left, height: bottom - top };
};

/** canvas に描ける大きさか（iOS Safari の上限に合わせる） */
const withinCanvasLimit = (width: number, height: number) =>
  width <= model.MAX_SIDE &&
  height <= model.MAX_SIDE &&
  width * height <= model.MAX_AREA;

/** レイヤーを scale 倍にする（切り抜いたあと、決まった大きさに合わせるとき） */
const scaleLayer = (layer: model.Layer, scale: number) => {
  const round = (value: number) => Math.round(value * scale * 10) / 10;
  if (layer.type === "text") {
    const outlineValid =
      layer.outline !== null && layer.outline.key === text.outlineKey(layer);
    layer.runs = text.scaleRuns(layer.runs, scale);
    layer.outline =
      outlineValid && layer.outline
        ? {
            key: text.outlineKey(layer),
            ...text.scaleOutline(layer.outline, scale),
          }
        : null;
  }
  if ("strokeWidth" in layer) layer.strokeWidth = round(layer.strokeWidth);
  if (layer.type === "rect") layer.radius = round(layer.radius);
  if (model.hasBox(layer)) {
    const { box } = layer;
    for (const side of ["top", "right", "bottom", "left"] as const)
      box.padding[side] = round(box.padding[side]);
    box.borderWidth = round(box.borderWidth);
    box.radius = round(box.radius);
  }
  if (layer.type === "frame") layer.layout.gap = round(layer.layout.gap);
  layer.filters.blur = round(layer.filters.blur);
  layer.backdrop.blur = round(layer.backdrop.blur);
  layer.x = Math.round(layer.x * scale);
  layer.y = Math.round(layer.y * scale);
  if (layer.type === "text") {
    const size = render.textSize(layer);
    layer.width = size.width;
    layer.height = size.height;
  } else {
    layer.width = Math.max(1, Math.round(layer.width * scale));
    layer.height = Math.max(1, Math.round(layer.height * scale));
  }
};

const MEGABYTE = 1_000_000;

/** ファイルサイズを「0.98 MB」「320 KB」のように書く */
const formatBytes = (bytes: number) =>
  bytes >= MEGABYTE / 10
    ? `${(bytes / MEGABYTE).toFixed(2)} MB`
    : `${Math.max(1, Math.round(bytes / 1000))} KB`;

const writeProp = (layer: model.Layer, path: string, value: unknown) => {
  const found = propPath(layer, path);
  if (found && found.key in found.target) found.target[found.key] = value;
};

const textChanged = (layer: model.Layer) => {
  if (layer.type !== "text") return;
  render.fitText(layer);
  // 新しく使う文字のフォントを読み込む（読み込めたら fonts.subscribe で測り直して描き直す）
  render.loadFonts(layer).catch(() => undefined);
};

const effectsOf = (layer: model.TextLayer) => ({
  strokeColor: layer.strokeColor,
  strokeWidth: layer.strokeWidth,
  shadow: layer.shadow,
});

const clearHighlight = () => highlights()?.delete(HIGHLIGHT);

/** 保存の前に、テキストの文字の形（パス）を作っておく。作れなかったテキストの数を返す */
const buildOutlines = async (target: model.Doc) => {
  let failed = 0;
  for (const layer of target.layers) {
    if (layer.type !== "text") continue;
    // 標準のフォントはどの端末でも使えるので、パスは要らない
    if (
      layer.runs.every((run) => run.style.font.source === "builtin") ||
      !text.plainText(layer.runs).trim()
    ) {
      layer.outline = null;
      continue;
    }
    if (layer.outline?.key === text.outlineKey(layer)) continue;
    await render.loadFonts(layer).catch(() => undefined);
    const built = await outline.build(layer).catch(() => null);
    layer.outline = built;
    if (!built) failed++;
  }
  return failed;
};

export const mount = (root: HTMLElement) => {
  const controller = new AbortController();
  const { signal } = controller;
  // ClientRouter で他のページへ移るときに、document や window に付けたリスナーを外す
  document.addEventListener("astro:before-swap", () => controller.abort(), {
    once: true,
  });

  const stage = $<HTMLElement>(root, "#stage");
  const view = $<HTMLCanvasElement>(root, "#view");
  const viewContext = view.getContext("2d")!;
  const empty = $<HTMLElement>(root, "#empty");
  const toast = $<HTMLElement>(root, "#toast");
  const zoomLabel = $<HTMLElement>(root, "#zoom-label");
  const layerList = $<HTMLUListElement>(root, "#layer-list");
  const layerEmpty = $<HTMLElement>(root, "#layer-empty");
  const layerActions = $<HTMLElement>(root, "#layer-actions");
  const props = $<HTMLFormElement>(root, "#props");
  const propsTitle = $<HTMLElement>(root, "#props-title");
  const docForm = $<HTMLFormElement>(root, "#doc-props");
  const openInput = $<HTMLInputElement>(root, "#open-input");
  const imageInput = $<HTMLInputElement>(root, "#image-input");
  const newDialog = $<HTMLDialogElement>(root, "#new-dialog");
  const newForm = $<HTMLFormElement>(root, "#new-form");
  const exportDialog = $<HTMLDialogElement>(root, "#export-dialog");
  const exportForm = $<HTMLFormElement>(root, "#export-form");
  const snapButton = $<HTMLButtonElement>(root, '[data-action="snap"]');
  const undoButton = $<HTMLButtonElement>(root, '[data-action="undo"]');
  const redoButton = $<HTMLButtonElement>(root, '[data-action="redo"]');
  const rich = $<HTMLElement>(root, "#rich");
  const stageText = $<HTMLElement>(root, "#stage-text");
  const textBar = $<HTMLElement>(root, "#text-bar");
  const fontName = $<HTMLElement>(root, "#font-name");
  const fontMissing = $<HTMLElement>(root, "#font-missing");
  const charScope = $<HTMLElement>(root, "#char-scope");
  const fontDialog = $<HTMLDialogElement>(root, "#font-dialog");
  const cropForm = $<HTMLFormElement>(root, "#crop-props");
  const cropBar = $<HTMLElement>(root, "#crop-bar");
  const cropButton = $<HTMLButtonElement>(root, '[data-action="crop"]');
  const picker = fontpicker.create(fontDialog, signal);

  // ---- 状態 ----
  let doc: model.Doc | null = null;
  const assets: model.Assets = new Map();
  const cache = new render.LayerCache();
  let selectedId: string | null = null;
  let fileHandle: project.FileHandle | null = null;
  let history: string[] = [];
  let historyIndex = -1;
  let savedIndex = -1;
  let snapEnabled = true;
  let guides: snap.Guides = { xs: [], ys: [] };
  const camera = { scale: 1, x: 0, y: 0, fit: true };
  let drag: Drag | null = null;
  /** スペースキーを押している間は、ドラッグで視点を動かす */
  let spaceDown = false;
  /** マウスがキャンバスの上にあるか（スペースキーをキャンバスの操作として受け取るかを決める） */
  let stageHover = false;
  const pointers = new Map<number, { x: number; y: number }>();
  /** キャンバス上で編集中のテキストレイヤー */
  let editingId: string | null = null;
  /** 書式を適用する文字の範囲（編集欄から離れてボタンなどを押しても覚えておく）。null は全体 */
  let charRange: { start: number; end: number } | null = null;
  let lastTap: { id: string; time: number } | null = null;
  /** トリミング中の枠（ドキュメントの座標）。トリミングしていないときは null */
  let crop: snap.Box | null = null;
  /** 4 隅をドラッグして変形しているレイヤー（選択が変わったら終わる） */
  let warpingId: string | null = null;

  const selected = () =>
    doc?.layers.find((layer) => layer.id === selectedId) ?? null;
  /** 選択中のレイヤーの 4 隅をドラッグして変形しているところか（ほかの操作で選択が変わったら終わる） */
  const isWarping = () =>
    warpingId !== null &&
    warpingId === selectedId &&
    selected()?.type !== "frame";
  const isDirty = () => doc !== null && historyIndex !== savedIndex;

  // ---- 通知 ----
  let toastTimer: ReturnType<typeof setTimeout> | undefined;
  const notify = (
    message: string,
    error = false,
    duration = error ? 4000 : 2000,
  ) => {
    toast.textContent = message;
    toast.classList.toggle("toast--error", error);
    toast.classList.add("toast--visible");
    motion.play(toast, "in");
    clearTimeout(toastTimer);
    toastTimer = setTimeout(
      () => toast.classList.remove("toast--visible"),
      duration,
    );
  };

  // ---- 一時保存（誤って再読み込みしても消えないように、IndexedDB に残す） ----
  let draftTimer: ReturnType<typeof setTimeout> | undefined;
  const saveDraft = () => {
    clearTimeout(draftTimer);
    if (!doc) return;
    const used = new Set(
      doc.layers.flatMap((layer) =>
        layer.type === "image" ? [layer.asset] : [],
      ),
    );
    void draft.save(project.toJson(doc), isDirty(), fileHandle, assets, used);
  };
  const scheduleDraft = () => {
    clearTimeout(draftTimer);
    draftTimer = setTimeout(saveDraft, 300);
  };

  // ---- 履歴 ----
  /** フレームのレイアウトを計算し直す（中身の位置と、中身に合わせるフレームの大きさ） */
  const relayout = () => {
    if (doc) layout.apply(doc);
  };

  const snapshot = () => {
    relayout();
    return JSON.stringify(doc);
  };

  const updateHistoryButtons = () => {
    undoButton.disabled = historyIndex <= 0;
    redoButton.disabled = historyIndex >= history.length - 1;
  };

  /** 操作の区切りで状態を履歴に積む（直前と同じなら何もしない） */
  const commit = () => {
    if (!doc) return;
    const state = snapshot();
    if (history[historyIndex] === state) return;
    history = history.slice(0, historyIndex + 1);
    history.push(state);
    if (history.length > HISTORY_LIMIT) {
      history.shift();
      savedIndex--;
    }
    historyIndex = history.length - 1;
    updateHistoryButtons();
    renderLayerList();
    scheduleDraft();
  };

  const restore = (index: number) => {
    const state = history[index];
    if (state === undefined) return;
    closeStageText();
    charRange = null;
    crop = null;
    historyIndex = index;
    doc = JSON.parse(state) as model.Doc;
    if (!selected()) selectedId = null;
    cache.prune(doc);
    updateHistoryButtons();
    refreshAll();
    scheduleDraft();
  };

  const undo = () => {
    // 入力中の文字を履歴に積んでから戻す
    finishEditing();
    if (historyIndex > 0) restore(historyIndex - 1);
  };
  const redo = () => {
    finishEditing();
    if (historyIndex < history.length - 1) restore(historyIndex + 1);
  };

  // ---- 表示位置（カメラ） ----
  const stageSize = () => ({
    width: stage.clientWidth,
    height: stage.clientHeight,
  });

  const fitCamera = () => {
    if (!doc) return;
    const { width, height } = stageSize();
    const margin = width < 480 ? 12 : 32;
    // 下の端は拡大・縮小のボタンと重ならないよう空けておく
    const bottom = ZOOM_BAR_SPACE;
    const scale = Math.max(
      MIN_SCALE,
      Math.min(
        (width - margin * 2) / doc.width,
        (height - margin - bottom) / doc.height,
        4,
      ),
    );
    camera.scale = scale;
    camera.x = (width - doc.width * scale) / 2;
    camera.y = margin + (height - margin - bottom - doc.height * scale) / 2;
    camera.fit = true;
  };

  const zoomAt = (scale: number, cx: number, cy: number) => {
    const next = model.clamp(scale, MIN_SCALE, MAX_SCALE);
    camera.x = cx - ((cx - camera.x) * next) / camera.scale;
    camera.y = cy - ((cy - camera.y) * next) / camera.scale;
    camera.scale = next;
    camera.fit = false;
    requestDraw();
  };

  const zoomBy = (factor: number) => {
    const { width, height } = stageSize();
    zoomAt(camera.scale * factor, width / 2, height / 2);
  };

  const toDoc = (clientX: number, clientY: number) => {
    const rect = stage.getBoundingClientRect();
    return {
      x: (clientX - rect.left - camera.x) / camera.scale,
      y: (clientY - rect.top - camera.y) / camera.scale,
    };
  };

  const toScreen = (x: number, y: number) => ({
    x: camera.x + x * camera.scale,
    y: camera.y + y * camera.scale,
  });

  // ---- 描画 ----
  let checker: CanvasPattern | null = null;
  const checkerPattern = () => {
    if (checker) return checker;
    const tile = document.createElement("canvas");
    tile.width = tile.height = 16;
    const context = tile.getContext("2d")!;
    context.fillStyle = "#ffffff";
    context.fillRect(0, 0, 16, 16);
    context.fillStyle = "#d9dde2";
    context.fillRect(0, 0, 8, 8);
    context.fillRect(8, 8, 8, 8);
    checker = viewContext.createPattern(tile, "repeat");
    return checker;
  };

  let frame = 0;
  const requestDraw = () => {
    relayout();
    if (frame) return;
    frame = requestAnimationFrame(() => {
      frame = 0;
      draw();
    });
  };

  const draw = () => {
    const { width, height } = stageSize();
    const ratio = window.devicePixelRatio || 1;
    const pixelWidth = Math.max(1, Math.round(width * ratio));
    const pixelHeight = Math.max(1, Math.round(height * ratio));
    if (view.width !== pixelWidth || view.height !== pixelHeight) {
      view.width = pixelWidth;
      view.height = pixelHeight;
    }
    const context = viewContext;
    context.setTransform(ratio, 0, 0, ratio, 0, 0);
    context.clearRect(0, 0, width, height);
    zoomLabel.textContent = `${Math.round(camera.scale * 100)}%`;
    if (!doc) return;

    const w = doc.width * camera.scale;
    const h = doc.height * camera.scale;
    context.save();
    context.shadowColor = "rgb(0 0 0 / 0.18)";
    context.shadowBlur = 12;
    context.shadowOffsetY = 2;
    context.fillStyle = doc.background ?? checkerPattern() ?? "#ffffff";
    context.fillRect(camera.x, camera.y, w, h);
    context.restore();

    context.save();
    context.beginPath();
    context.rect(camera.x, camera.y, w, h);
    context.clip();
    context.translate(camera.x, camera.y);
    context.scale(camera.scale, camera.scale);
    context.imageSmoothingQuality = "high";
    render.drawLayers(context, doc, assets, cache, editingId);
    context.restore();
    positionStageText();

    // スナップのガイド
    context.save();
    context.strokeStyle = "#ff2d95";
    context.lineWidth = 1;
    for (const x of guides.xs) {
      const sx = Math.round(toScreen(x, 0).x) + 0.5;
      context.beginPath();
      context.moveTo(sx, camera.y - 8);
      context.lineTo(sx, camera.y + h + 8);
      context.stroke();
    }
    for (const y of guides.ys) {
      const sy = Math.round(toScreen(0, y).y) + 0.5;
      context.beginPath();
      context.moveTo(camera.x - 8, sy);
      context.lineTo(camera.x + w + 8, sy);
      context.stroke();
    }
    context.restore();

    if (crop) {
      drawCrop(context, crop);
      return;
    }

    // 選択枠とハンドル
    const layer = selected();
    if (layer) {
      const topLeft = toScreen(layer.x, layer.y);
      const box = {
        x: topLeft.x,
        y: topLeft.y,
        width: layer.width * camera.scale,
        height: layer.height * camera.scale,
      };
      context.save();
      context.strokeStyle = "#1a73e8";
      context.lineWidth = 1.5;
      context.setLineDash(layer.visible ? [] : [4, 4]);
      if (model.hasWarp(layer) || isWarping()) {
        // 変形した形の輪郭
        context.beginPath();
        for (const point of warp.outline(layer)) {
          const p = toScreen(point.x, point.y);
          context.lineTo(p.x, p.y);
        }
        context.closePath();
        context.stroke();
      }
      if (isWarping()) {
        // 遠近の枠（4 隅のハンドルを結ぶ線）
        const quad = warpHandles(layer);
        context.setLineDash([5, 4]);
        context.beginPath();
        for (const p of quad) context.lineTo(p.x, p.y);
        context.closePath();
        context.stroke();
        context.setLineDash([]);
        for (const p of quad) {
          context.beginPath();
          context.rect(p.x - 6, p.y - 6, 12, 12);
          context.fillStyle = "#1a73e8";
          context.fill();
          context.strokeStyle = "#ffffff";
          context.stroke();
        }
        context.restore();
        return;
      }
      // 変形しているときは、元の枠を薄く出す（ハンドルで大きさを変えるのは元の枠）
      if (model.hasWarp(layer)) context.globalAlpha = 0.45;
      context.strokeRect(box.x, box.y, box.width, box.height);
      context.setLineDash([]);
      for (const handle of handlesFor(layer)) {
        const p = handlePoint(box, handle);
        context.beginPath();
        context.arc(p.x, p.y, 5.5, 0, Math.PI * 2);
        context.fillStyle = "#ffffff";
        context.fill();
        context.stroke();
      }
      context.restore();
    }
  };

  /** 切り抜く枠の外を暗くし、枠・三分割の線・ハンドルを描く */
  const drawCrop = (context: CanvasRenderingContext2D, box: snap.Box) => {
    if (!doc) return;
    const outer = toScreen(0, 0);
    const inner = cropScreenBox(box);
    context.save();
    context.beginPath();
    context.rect(
      outer.x,
      outer.y,
      doc.width * camera.scale,
      doc.height * camera.scale,
    );
    context.rect(inner.x, inner.y, inner.width, inner.height);
    context.fillStyle = "rgb(0 0 0 / 0.55)";
    context.fill("evenodd");
    context.strokeStyle = "rgb(255 255 255 / 0.45)";
    context.lineWidth = 1;
    context.beginPath();
    for (const t of [1 / 3, 2 / 3]) {
      context.moveTo(inner.x + inner.width * t, inner.y);
      context.lineTo(inner.x + inner.width * t, inner.y + inner.height);
      context.moveTo(inner.x, inner.y + inner.height * t);
      context.lineTo(inner.x + inner.width, inner.y + inner.height * t);
    }
    context.stroke();
    context.strokeStyle = "#ffffff";
    context.lineWidth = 1.5;
    context.strokeRect(inner.x, inner.y, inner.width, inner.height);
    context.strokeStyle = "#1a73e8";
    for (const handle of cropHandles()) {
      const p = handlePoint(inner, handle);
      context.beginPath();
      context.arc(p.x, p.y, 6, 0, Math.PI * 2);
      context.fillStyle = "#ffffff";
      context.fill();
      context.stroke();
    }
    context.restore();
  };

  // ---- 当たり判定 ----
  const hitLayer = (x: number, y: number) => {
    if (!doc) return null;
    const tolerance = 4 / camera.scale;
    const shown = model.effective(doc.layers);
    for (let i = doc.layers.length - 1; i >= 0; i--) {
      const layer = doc.layers[i]!;
      if (!shown.get(layer.id)!.visible) continue;
      if (model.hasWarp(layer)) {
        if (warp.hits(layer, x, y)) return layer;
        continue;
      }
      if (
        x >= layer.x - tolerance &&
        x <= layer.x + layer.width + tolerance &&
        y >= layer.y - tolerance &&
        y <= layer.y + layer.height + tolerance
      )
        return layer;
    }
    return null;
  };

  /** 変形の 4 隅のハンドルの位置（画面の px） */
  const warpHandles = (layer: model.Layer) =>
    warp.corners(layer).map((p) => toScreen(layer.x + p.x, layer.y + p.y));

  const hitWarpCorner = (
    clientX: number,
    clientY: number,
    touch: boolean,
  ): model.Corner | null => {
    const layer = selected();
    if (!layer || !isWarping()) return null;
    const rect = stage.getBoundingClientRect();
    const px = clientX - rect.left;
    const py = clientY - rect.top;
    const radius = touch ? 22 : 11;
    let best: { corner: model.Corner; distance: number } | null = null;
    warpHandles(layer).forEach((p, i) => {
      const distance = Math.hypot(p.x - px, p.y - py);
      if (distance <= radius && (!best || distance < best.distance))
        best = { corner: i as model.Corner, distance };
    });
    return (best as { corner: model.Corner } | null)?.corner ?? null;
  };

  const hitHandle = (clientX: number, clientY: number, touch: boolean) => {
    const layer = selected();
    if ((!layer && !crop) || (isWarping() && !crop)) return null;
    const rect = stage.getBoundingClientRect();
    const px = clientX - rect.left;
    const py = clientY - rect.top;
    let box: snap.Box;
    let handles: Handle[];
    if (crop) {
      box = cropScreenBox(crop);
      handles = cropHandles();
    } else {
      const topLeft = toScreen(layer!.x, layer!.y);
      box = {
        x: topLeft.x,
        y: topLeft.y,
        width: layer!.width * camera.scale,
        height: layer!.height * camera.scale,
      };
      handles = handlesFor(layer!);
    }
    const radius = touch ? 20 : 10;
    let best: { handle: Handle; distance: number } | null = null;
    for (const handle of handles) {
      const p = handlePoint(box, handle);
      const distance = Math.hypot(p.x - px, p.y - py);
      if (distance <= radius && (!best || distance < best.distance))
        best = { handle, distance };
    }
    return best?.handle ?? null;
  };

  /** 動かしているレイヤー（と中身）以外の、見えているレイヤーの端と中心 */
  const snapTargets = (except: model.Layer) => {
    if (!doc) return { xs: [], ys: [] };
    const moving = new Set(model.subtree(doc.layers, except));
    const shown = model.effective(doc.layers);
    return snap.targets(
      doc,
      doc.layers.filter(
        (layer) => shown.get(layer.id)!.visible && !moving.has(layer),
      ),
    );
  };

  /** レイアウトで並ぶ中身をドラッグしたら、指の位置に合わせて並び順を変える */
  const reorderInFrame = (
    layer: model.Layer,
    point: { x: number; y: number },
  ) => {
    if (!doc) return;
    const parent = model.parentOf(doc.layers, layer);
    if (!parent) return;
    const siblings = model
      .childrenOf(doc.layers, parent.id)
      .filter((l) => l.visible);
    const from = siblings.indexOf(layer);
    const to = layout.dropIndex(doc.layers, parent, layer, point);
    if (from < 0 || to === from) return;
    const target = siblings.filter((l) => l !== layer)[to];
    moveSubtree(layer, target ?? null, target ? "before" : "end", parent.id);
    renderLayerList();
  };

  // ---- ドラッグ操作 ----
  const applyMove = (
    current: Extract<Drag, { kind: "move" }>,
    point: { x: number; y: number },
    event: PointerEvent,
  ) => {
    const layer = selected();
    if (!layer || !doc) return;
    // フレームのレイアウトで並ぶ中身は、位置ではなく並び順を変える
    if (model.isLaidOut(doc.layers, layer)) {
      guides = { xs: [], ys: [] };
      reorderInFrame(layer, point);
      return;
    }
    let dx = point.x - current.startX;
    let dy = point.y - current.startY;
    // Shift を押しながらだと、縦か横の一方向だけに動かす
    if (event.shiftKey) {
      if (Math.abs(dx) > Math.abs(dy)) dy = 0;
      else dx = 0;
    }
    let x = current.origin.x + dx;
    let y = current.origin.y + dy;
    guides = { xs: [], ys: [] };
    if (snapEnabled && !event.altKey) {
      const result = snap.snapMove(
        { x, y, width: layer.width, height: layer.height },
        snapTargets(layer),
        SNAP_DISTANCE / camera.scale,
      );
      if (!event.shiftKey || dy === 0) x = result.x;
      if (!event.shiftKey || dx === 0) y = result.y;
      guides = result.guides;
    }
    shiftSubtree(layer, Math.round(x) - layer.x, Math.round(y) - layer.y);
  };

  const applyResize = (
    current: Extract<Drag, { kind: "resize" }>,
    point: { x: number; y: number },
    event: PointerEvent,
  ) => {
    const layer = selected();
    if (!layer || !doc) return;
    const origin = current.origin;
    const { handle } = current;
    const dx = point.x - current.startX;
    const dy = point.y - current.startY;
    let left = origin.x;
    let top = origin.y;
    let right = origin.x + origin.width;
    let bottom = origin.y + origin.height;
    if (handle.includes("w")) left += dx;
    if (handle.includes("e")) right += dx;
    if (handle.includes("n")) top += dy;
    if (handle.includes("s")) bottom += dy;

    guides = { xs: [], ys: [] };
    if (snapEnabled && !event.altKey) {
      const targets = snapTargets(layer);
      const threshold = SNAP_DISTANCE / camera.scale;
      const edge = (value: number, lines: number[], axis: "xs" | "ys") => {
        const line = snap.snapEdge(value, lines, threshold);
        if (line === null) return value;
        guides[axis].push(line);
        return line;
      };
      if (handle.includes("w")) left = edge(left, targets.xs, "xs");
      if (handle.includes("e")) right = edge(right, targets.xs, "xs");
      if (handle.includes("n")) top = edge(top, targets.ys, "ys");
      if (handle.includes("s")) bottom = edge(bottom, targets.ys, "ys");
    }

    // 反対側の辺を越えないようにする
    if (handle.includes("w")) left = Math.min(left, right - 1);
    if (handle.includes("e")) right = Math.max(right, left + 1);
    if (handle.includes("n")) top = Math.min(top, bottom - 1);
    if (handle.includes("s")) bottom = Math.max(bottom, top + 1);

    const corner = handle.length === 2;
    // 画像とパスは角のハンドルで縦横比を保つ（Shift で切り替え）。テキストは常に、図形は Shift で保つ
    const keepRatio =
      corner &&
      (layer.type === "text" ||
        (layer.type === "image" || layer.type === "path"
          ? !event.shiftKey
          : event.shiftKey));
    if (keepRatio) {
      const scale = Math.max(
        (right - left) / origin.width,
        (bottom - top) / origin.height,
      );
      const width = Math.max(1, origin.width * scale);
      const height = Math.max(1, origin.height * scale);
      if (handle.includes("w")) left = right - width;
      else right = left + width;
      if (handle.includes("n")) top = bottom - height;
      else bottom = top + height;
      // 縦横比を合わせると、合わせ直した側のガイドはずれるので消す
      guides = { xs: [], ys: [] };
    }

    if (layer.type === "text" && origin.type === "text") {
      const scale = (right - left) / origin.width;
      layer.runs = text.scaleRuns(origin.runs, scale);
      layer.strokeWidth = Math.round(origin.strokeWidth * scale * 10) / 10;
      // フォントが無くパスで表示しているときは、パスも一緒に拡大・縮小する
      layer.outline =
        origin.outline && text.usesOutline(origin)
          ? {
              key: text.outlineKey(layer),
              ...text.scaleOutline(origin.outline, scale),
            }
          : null;
      const size = render.textSize(layer);
      layer.width = size.width;
      layer.height = size.height;
      layer.x = Math.round(
        handle.includes("w") ? origin.x + origin.width - size.width : origin.x,
      );
      layer.y = Math.round(
        handle.includes("n")
          ? origin.y + origin.height - size.height
          : origin.y,
      );
      return;
    }
    // 中身に合わせるフレームも、ハンドルで大きさを変えたら固定の大きさにする（Figma と同じ）
    if (layer.type === "frame") layer.layout.hug = false;
    // 大きさを変えても、自由に置いた中身はそのまま（レイアウトで並ぶ中身は並べ直す）
    layer.x = Math.round(left);
    layer.y = Math.round(top);
    layer.width = Math.max(1, Math.round(right - left));
    layer.height = Math.max(1, Math.round(bottom - top));
  };

  /** ドラッグを取り消して、動かす前の状態に戻す（2 本目の指が触れたとき） */
  const cancelLayerDrag = () => {
    if (
      !doc ||
      !drag ||
      (drag.kind !== "move" && drag.kind !== "resize" && drag.kind !== "warp")
    )
      return;
    doc.layers = drag.before;
    guides = { xs: [], ys: [] };
  };

  // 画面の大きさが変わったら（スマホのキーボードやアドレスバーの出し入れなど）全体が収まるよう合わせ直す。
  // 指で操作している間は、つかんだものと指がずれて勝手に拡大・縮小されたように見えるので、離すまで待つ
  let refitPending = false;
  const refit = () => {
    if (!camera.fit) return;
    if (pointers.size > 0) {
      refitPending = true;
      return;
    }
    fitCamera();
  };
  const refitAfterRelease = () => {
    if (pointers.size > 0 || !refitPending) return;
    refitPending = false;
    if (!camera.fit) return;
    fitCamera();
    requestDraw();
  };

  const startPinch = () => {
    const [a, b] = [...pointers.values()];
    if (!a || !b) return;
    const rect = stage.getBoundingClientRect();
    const fingers = camera2d.pinch(a, b);
    drag = {
      kind: "pinch",
      distance: fingers.distance,
      midX: fingers.x - rect.left,
      midY: fingers.y - rect.top,
      scale: camera.scale,
      viewX: camera.x,
      viewY: camera.y,
    };
  };

  /** 指が離れたことを受け取れなかったときに、その指の操作を終わらせる */
  const dropPointer = (id: number) => {
    pointers.delete(id);
    refitAfterRelease();
    if (!drag || pointers.size > 0) return;
    const finished = drag;
    drag = null;
    guides = { xs: [], ys: [] };
    // 動かしたところまでは確定する
    if (
      finished.kind === "move" ||
      finished.kind === "resize" ||
      finished.kind === "warp"
    ) {
      commit();
      syncPanel();
    }
    requestDraw();
  };

  stage.addEventListener("pointerdown", (event) => {
    if (!doc) return;
    // キャンバス上の編集欄の中では、文字の選択をブラウザに任せる
    if (event.target instanceof Node && stageText.contains(event.target))
      return;
    // キャンバスの上のボタン（拡大・縮小、トリミング）は、ポインターを奪わずにクリックさせる
    if (event.target instanceof Element && event.target.closest("button"))
      return;
    // 中ボタンのドラッグと、スペースキーを押しながらのドラッグは、視点を動かす
    const middle = event.pointerType === "mouse" && event.button === 1;
    if (event.button !== 0 && event.pointerType === "mouse" && !middle) return;
    finishEditing();
    // 離したことを受け取れなかった指が残っていると、1 本指のドラッグが 2 本指のピンチ（拡大・縮小）と
    // 見なされてしまう。もう押さえていない指（ポインターを捕まえていないもの）は消しておく
    for (const id of pointers.keys())
      if (!stage.hasPointerCapture(id)) dropPointer(id);
    stage.setPointerCapture(event.pointerId);
    pointers.set(event.pointerId, { x: event.clientX, y: event.clientY });
    if (pointers.size === 2) {
      cancelLayerDrag();
      startPinch();
      requestDraw();
      return;
    }
    if (pointers.size > 2) return;
    if (middle || spaceDown) {
      drag = {
        kind: "pan",
        startX: event.clientX,
        startY: event.clientY,
        viewX: camera.x,
        viewY: camera.y,
        moved: true,
        hand: true,
      };
      stage.style.cursor = "grabbing";
      return;
    }

    const point = toDoc(event.clientX, event.clientY);
    const handle = hitHandle(
      event.clientX,
      event.clientY,
      event.pointerType !== "mouse",
    );
    if (crop) {
      const inside =
        point.x >= crop.x &&
        point.x <= crop.x + crop.width &&
        point.y >= crop.y &&
        point.y <= crop.y + crop.height;
      if (handle || inside) {
        drag = {
          kind: handle ? "crop-resize" : "crop-move",
          handle,
          startX: point.x,
          startY: point.y,
          origin: { ...crop },
        };
        return;
      }
    }
    const current = selected();
    const corner = hitWarpCorner(
      event.clientX,
      event.clientY,
      event.pointerType !== "mouse",
    );
    if (corner !== null && current) {
      drag = {
        kind: "warp",
        id: current.id,
        corner,
        before: structuredClone(doc.layers),
      };
      return;
    }
    if (handle && current) {
      drag = {
        kind: "resize",
        id: current.id,
        handle,
        startX: point.x,
        startY: point.y,
        origin: structuredClone(current),
        before: structuredClone(doc.layers),
      };
      return;
    }
    const hit = crop ? null : hitLayer(point.x, point.y);
    if (hit) {
      if (hit.id !== selectedId) select(hit.id);
      drag = {
        kind: "move",
        id: hit.id,
        startX: point.x,
        startY: point.y,
        origin: structuredClone(hit),
        before: structuredClone(doc.layers),
        moved: false,
      };
      return;
    }
    drag = {
      kind: "pan",
      startX: event.clientX,
      startY: event.clientY,
      viewX: camera.x,
      viewY: camera.y,
      moved: false,
      hand: false,
    };
  });
  // 中ボタンを押したときにブラウザが始める自動スクロールを止める
  stage.addEventListener("mousedown", (event) => {
    if (event.button === 1 && doc) event.preventDefault();
  });
  stage.addEventListener("pointerenter", () => (stageHover = true));
  stage.addEventListener("pointerleave", () => (stageHover = false));

  stage.addEventListener("pointermove", (event) => {
    if (pointers.has(event.pointerId))
      pointers.set(event.pointerId, { x: event.clientX, y: event.clientY });
    if (!drag) {
      // ハンドルの上ではカーソルを変える
      if (event.pointerType === "mouse" && doc) {
        if (spaceDown) {
          stage.style.cursor = "grab";
          return;
        }
        if (hitWarpCorner(event.clientX, event.clientY, false) !== null) {
          stage.style.cursor = "crosshair";
          return;
        }
        const handle = hitHandle(event.clientX, event.clientY, false);
        const point = toDoc(event.clientX, event.clientY);
        const inCrop =
          crop !== null &&
          point.x >= crop.x &&
          point.x <= crop.x + crop.width &&
          point.y >= crop.y &&
          point.y <= crop.y + crop.height;
        stage.style.cursor = handle
          ? cursors[handle]
          : inCrop || (!crop && hitLayer(point.x, point.y))
            ? "move"
            : "default";
      }
      return;
    }
    if (drag.kind === "pinch") {
      const [a, b] = [...pointers.values()];
      if (!a || !b) return;
      // 指の間隔で拡大・縮小し、2 本の指の中点の動きで視点を動かす（つまんだ場所が指に付いてくる）
      const rect = stage.getBoundingClientRect();
      const fingers = camera2d.pinch(a, b);
      const midX = fingers.x - rect.left;
      const midY = fingers.y - rect.top;
      const scale = model.clamp(
        (drag.scale * fingers.distance) / drag.distance,
        MIN_SCALE,
        MAX_SCALE,
      );
      camera.x = midX - ((drag.midX - drag.viewX) * scale) / drag.scale;
      camera.y = midY - ((drag.midY - drag.viewY) * scale) / drag.scale;
      camera.scale = scale;
      camera.fit = false;
      requestDraw();
      return;
    }
    if (drag.kind === "pan") {
      const dx = event.clientX - drag.startX;
      const dy = event.clientY - drag.startY;
      if (!drag.moved && Math.hypot(dx, dy) < 4) return;
      drag.moved = true;
      camera.x = drag.viewX + dx;
      camera.y = drag.viewY + dy;
      camera.fit = false;
      requestDraw();
      return;
    }
    const point = toDoc(event.clientX, event.clientY);
    if (drag.kind === "crop-move" || drag.kind === "crop-resize") {
      if (!doc || !crop) return;
      const dx = point.x - drag.startX;
      const dy = point.y - drag.startY;
      crop =
        drag.kind === "crop-move"
          ? {
              ...drag.origin,
              x: model.clamp(
                drag.origin.x + dx,
                0,
                doc.width - drag.origin.width,
              ),
              y: model.clamp(
                drag.origin.y + dy,
                0,
                doc.height - drag.origin.height,
              ),
            }
          : resizeCrop(
              doc,
              drag.origin,
              drag.handle!,
              dx,
              dy,
              cropPreset().ratio,
            );
      syncCropPanel();
      requestDraw();
      return;
    }
    if (drag.kind === "warp") {
      const layer = selected();
      if (!layer) return;
      layer.warp.corners[drag.corner] = warp.cornerOffset(layer, drag.corner, {
        x: point.x - layer.x,
        y: point.y - layer.y,
      });
      requestDraw();
      return;
    }
    if (drag.kind === "move") {
      const distance =
        Math.hypot(point.x - drag.startX, point.y - drag.startY) * camera.scale;
      if (!drag.moved && distance < 3) return;
      drag.moved = true;
      applyMove(drag, point, event);
    } else if (drag.kind === "resize") {
      applyResize(drag, point, event);
    }
    syncGeometry();
    requestDraw();
  });

  const endPointer = (event: PointerEvent) => {
    pointers.delete(event.pointerId);
    refitAfterRelease();
    if (!drag) return;
    if (drag.kind === "pinch") {
      // 指が 1 本残っても、離すまでは何もしない
      if (pointers.size === 0) drag = null;
      return;
    }
    if (drag.kind === "pan" && !drag.moved && !crop) select(null);
    if (drag.kind === "pan" && drag.hand)
      stage.style.cursor = spaceDown ? "grab" : "default";
    // タッチでは、同じテキストを 2 回続けてタップしたらその場で編集する
    if (drag.kind === "move" && !drag.moved && event.pointerType !== "mouse") {
      const now = performance.now();
      const layer = selected();
      if (
        layer?.type === "text" &&
        lastTap?.id === layer.id &&
        now - lastTap.time < DOUBLE_TAP
      ) {
        drag = null;
        lastTap = null;
        startEditing(layer);
        return;
      }
      lastTap = { id: drag.id, time: now };
    }
    const finished = drag;
    drag = null;
    guides = { xs: [], ys: [] };
    if (
      finished.kind === "move" ||
      finished.kind === "resize" ||
      finished.kind === "warp"
    ) {
      commit();
      syncPanel();
    }
    requestDraw();
  };
  stage.addEventListener("pointerup", endPointer);
  // pointerup も pointercancel も届かずにポインターを放したとき（ブラウザの操作に取られたときなど）
  stage.addEventListener("lostpointercapture", (event) => {
    if (pointers.has(event.pointerId)) dropPointer(event.pointerId);
  });
  stage.addEventListener("pointercancel", (event) => {
    if (
      drag &&
      (drag.kind === "move" || drag.kind === "resize" || drag.kind === "warp")
    )
      cancelLayerDrag();
    drag = null;
    endPointer(event);
  });

  stage.addEventListener("dblclick", (event) => {
    if (event.target instanceof Node && stageText.contains(event.target))
      return;
    const point = toDoc(event.clientX, event.clientY);
    const hit = hitLayer(point.x, point.y);
    if (hit?.type === "text") startEditing(hit);
  });

  stage.addEventListener(
    "wheel",
    (event) => {
      if (!doc) return;
      const rect = stage.getBoundingClientRect();
      const pixels = (delta: number) =>
        camera2d.wheelPixels(delta, event.deltaMode, rect.height);
      event.preventDefault();
      if (event.ctrlKey || event.metaKey) {
        // トラックパッドのピンチもここに来る。マウスの位置を中心に拡大・縮小する
        zoomAt(
          camera.scale * camera2d.wheelZoom(pixels(event.deltaY)),
          event.clientX - rect.left,
          event.clientY - rect.top,
        );
      } else {
        // ホイール（トラックパッドの 2 本指スクロール）は視点を動かす
        const move = camera2d.wheelPan(
          pixels(event.deltaX),
          pixels(event.deltaY),
          event.shiftKey,
        );
        camera.x -= move.x;
        camera.y -= move.y;
        camera.fit = false;
        requestDraw();
      }
    },
    { passive: false },
  );

  const resizeObserver = new ResizeObserver(() => {
    refit();
    requestDraw();
  });
  resizeObserver.observe(stage);
  signal.addEventListener("abort", () => resizeObserver.disconnect());

  // ---- 選択とパネル ----
  const select = (id: string | null) => {
    if (crop && id !== null) cancelCrop();
    if (editingId && editingId !== id) finishEditing();
    if (id !== selectedId) {
      charRange = null;
      warpingId = null;
    }
    selectedId = id;
    renderLayerList();
    syncPanel();
    requestDraw();
  };

  // ---- フレームの入れ子 ----
  /** レイヤーを中身ごと動かす */
  function shiftSubtree(layer: model.Layer, dx: number, dy: number) {
    if (!doc || (dx === 0 && dy === 0)) return;
    for (const l of model.subtree(doc.layers, layer)) {
      l.x += dx;
      l.y += dy;
    }
  }

  /**
   * レイヤーを中身ごと、target の下（before）か上（after）、または parent の中の一番上（end）に移す。
   * 移したレイヤーの親は parent にする
   */
  function moveSubtree(
    layer: model.Layer,
    target: model.Layer | null,
    where: "before" | "after" | "end",
    parent: string | null,
  ) {
    if (!doc) return;
    const index = doc.layers.indexOf(layer);
    const moving = doc.layers.splice(
      index,
      model.subtreeEnd(doc.layers, index) - index,
    );
    let at: number;
    if (where === "end") {
      const frameIndex = parent
        ? doc.layers.findIndex((l) => l.id === parent)
        : -1;
      at =
        frameIndex < 0
          ? doc.layers.length
          : model.subtreeEnd(doc.layers, frameIndex);
    } else {
      const targetIndex = doc.layers.indexOf(target!);
      at =
        where === "before"
          ? targetIndex
          : model.subtreeEnd(doc.layers, targetIndex);
    }
    moving[0]!.parent = parent;
    doc.layers.splice(at, 0, ...moving);
  }

  const thumbnail = (layer: model.Layer) => {
    const canvas = document.createElement("canvas");
    const size = 36;
    const ratio = window.devicePixelRatio || 1;
    canvas.width = canvas.height = size * ratio;
    canvas.className = "layer__thumb";
    canvas.setAttribute("aria-hidden", "true");
    const context = canvas.getContext("2d")!;
    const rendered = cache.get(layer, assets);
    const scale = Math.min(
      (size * ratio) / rendered.canvas.width,
      (size * ratio) / rendered.canvas.height,
    );
    const w = rendered.canvas.width * scale;
    const h = rendered.canvas.height * scale;
    context.imageSmoothingQuality = "high";
    context.drawImage(
      rendered.canvas,
      (size * ratio - w) / 2,
      (size * ratio - h) / 2,
      w,
      h,
    );
    return canvas;
  };

  function renderLayerList() {
    layerList.replaceChildren();
    const layers = doc?.layers ?? [];
    layerEmpty.hidden = layers.length > 0;
    layerActions.hidden = layers.length === 0;
    // 上にあるレイヤーほどリストの上に出す。フレームの中身は、フレームの下に字下げして出す
    const ordered: { layer: model.Layer; depth: number }[] = [];
    const walk = (parent: string | null, depth: number) => {
      for (const layer of layers.toReversed()) {
        if (layer.parent !== parent) continue;
        ordered.push({ layer, depth });
        if (layer.type === "frame") walk(layer.id, depth + 1);
      }
    };
    walk(null, 0);
    for (const { layer, depth } of ordered) {
      const item = document.createElement("li");
      item.className = "layer";
      item.dataset["id"] = layer.id;
      item.style.setProperty("--depth", String(depth));
      item.classList.toggle("layer--selected", layer.id === selectedId);
      item.classList.toggle("layer--hidden", !layer.visible);

      const eye = document.createElement("button");
      eye.type = "button";
      eye.className = "layer__eye";
      eye.dataset["layerAction"] = "toggle";
      eye.setAttribute("aria-pressed", String(layer.visible));
      eye.setAttribute("aria-label", `${layer.name} を表示`);
      eye.title = layer.visible ? "非表示にする" : "表示する";
      eye.innerHTML = eyeIcon(layer.visible);

      const pick = document.createElement("button");
      pick.type = "button";
      pick.className = "layer__pick";
      pick.dataset["layerAction"] = "select";
      pick.setAttribute("aria-current", String(layer.id === selectedId));
      const icon = document.createElement("span");
      icon.className = "layer__type";
      icon.innerHTML = typeIcons[layer.type];
      icon.setAttribute("aria-hidden", "true");
      const name = document.createElement("span");
      name.className = "layer__name";
      name.textContent = layer.name;
      pick.append(thumbnail(layer), name, icon);

      item.append(eye, pick);
      layerList.append(item);
    }
    const layer = selected();
    const siblings = layer
      ? layers.filter((l) => l.parent === layer.parent)
      : [];
    const index = layer ? siblings.indexOf(layer) : -1;
    for (const button of layerActions.querySelectorAll<HTMLButtonElement>(
      "[data-action]",
    )) {
      const action = button.dataset["action"];
      button.disabled =
        !layer ||
        (action === "layer-up" && index === siblings.length - 1) ||
        (action === "layer-down" && index === 0) ||
        (action === "layer-unwrap" && !layer.parent);
    }
    const unwrap = layerActions.querySelector<HTMLElement>(
      '[data-action="layer-unwrap"]',
    );
    if (unwrap) unwrap.hidden = !layer?.parent;
  }

  layerList.addEventListener("click", (event) => {
    const target =
      event.target instanceof Element
        ? event.target.closest<HTMLElement>("[data-layer-action]")
        : null;
    const id = target?.closest<HTMLElement>(".layer")?.dataset["id"];
    if (!target || !id || !doc) return;
    if (target.dataset["layerAction"] === "toggle") {
      const layer = doc.layers.find((l) => l.id === id);
      if (!layer) return;
      layer.visible = !layer.visible;
      commit();
      requestDraw();
      layerList
        .querySelector<HTMLElement>(
          `.layer[data-id="${CSS.escape(id)}"] .layer__eye`,
        )
        ?.focus();
      return;
    }
    select(id);
  });

  const propInputs = () =>
    props.querySelectorAll<HTMLInputElement>("[data-prop]");

  const strokeNoneInputs = () =>
    props.querySelectorAll<HTMLInputElement>("[data-stroke-none]");

  /** 縁取り・線を「なし」にする前の太さ（戻したときに使う） */
  const lastStrokeWidth = new Map<string, number>();

  const showOutput = (input: HTMLInputElement) => {
    const output = props.querySelector<HTMLOutputElement>(
      `output[for="${input.id}"]`,
    );
    if (output) output.value = `${input.value}${input.dataset["unit"] ?? ""}`;
  };

  /** 位置と大きさの欄だけ更新する（ドラッグ中） */
  function syncGeometry() {
    const layer = selected();
    if (!layer) return;
    for (const key of ["x", "y", "width", "height"] as const) {
      const input = props.querySelector<HTMLInputElement>(
        `[data-prop="${key}"]`,
      );
      if (input && document.activeElement !== input && key in layer)
        input.value = String(readProp(layer, key));
    }
    syncBoxPanel(layer);
    if (layer.type === "text") syncCharControls();
  }

  /** グループの開け閉めを決めたレイヤー */
  let groupsFor: string | null = null;

  /** 選択中のレイヤーの値をパネルに反映する */
  function syncPanel() {
    cropForm.hidden = crop === null;
    cropBar.hidden = crop === null;
    cropButton.setAttribute("aria-pressed", String(crop !== null));
    if (crop) {
      props.hidden = true;
      docForm.hidden = true;
      propsTitle.textContent = "トリミング";
      syncCropPanel();
      return;
    }
    const layer = selected();
    props.hidden = !layer;
    docForm.hidden = !doc || layer !== null;
    propsTitle.textContent = layer
      ? `${model.layerTypeLabels[layer.type]}の設定`
      : doc
        ? "キャンバスの設定"
        : "設定";
    if (doc && !layer) syncDocPanel();
    if (!layer) {
      groupsFor = null;
      return;
    }
    for (const section of props.querySelectorAll<HTMLElement>("[data-for]")) {
      section.hidden = !section.dataset["for"]!.split(" ").includes(layer.type);
    }
    // 別のレイヤーを選んだときに、使っているグループだけを開く（そのあとの開け閉めはそのまま保つ）
    if (layer.id !== groupsFor) {
      groupsFor = layer.id;
      for (const group of props.querySelectorAll<HTMLDetailsElement>(
        "details[data-group]",
      ))
        group.open = groups.inUse(
          group.dataset["group"] as groups.Group,
          layer,
        );
    }
    syncBoxPanel(layer);
    for (const input of propInputs()) {
      const value = readProp(layer, input.dataset["prop"]!);
      if (input.type === "checkbox") input.checked = value === true;
      else if (input.type === "radio") input.checked = input.value === value;
      else if (document.activeElement !== input || input.type === "range")
        input.value = String(value ?? "");
      if (input.type === "range") showOutput(input);
    }
    // テキストの枠の大きさは文字から決まる。フレームのレイアウトで並ぶ中身の位置は、レイアウトで決まる
    const laidOut = doc ? model.isLaidOut(doc.layers, layer) : false;
    for (const key of ["width", "height"]) {
      const input = props.querySelector<HTMLInputElement>(
        `[data-prop="${key}"]`,
      );
      if (input) input.disabled = layer.type === "text";
    }
    for (const key of ["x", "y"]) {
      const input = props.querySelector<HTMLInputElement>(
        `[data-prop="${key}"]`,
      );
      if (input) input.disabled = laidOut;
    }
    $<HTMLElement>(props, "#laid-out-note").hidden = !laidOut;
    if (layer.type === "text") {
      if (document.activeElement !== rich) renderPanelText(layer);
      syncCharControls();
      syncFontInfo(layer);
      showHighlight();
    }
    if (layer.type === "path")
      pathFill.value = layer.parts[0]?.color ?? "#ffffff";
    syncWarpPanel(layer);
    for (const input of strokeNoneInputs())
      input.checked = "strokeWidth" in layer && layer.strokeWidth === 0;
  }

  /** 空間変形の欄（曲げ方を選んでいないときは強さを隠す） */
  function syncWarpPanel(layer: model.Layer) {
    $<HTMLElement>(props, "#warp-bend").hidden = layer.warp.style === "none";
    $<HTMLElement>(props, '[data-action="warp-edit"]').setAttribute(
      "aria-pressed",
      String(isWarping()),
    );
    $<HTMLElement>(props, "#warp-edit-note").hidden = !isWarping();
  }

  /** 4 隅のドラッグでの変形を始める・終える */
  const toggleWarp = (on = !isWarping()) => {
    const layer = selected();
    warpingId = on && layer && layer.type !== "frame" ? layer.id : null;
    if (warpingId) finishEditing();
    if (layer) syncWarpPanel(layer);
    requestDraw();
  };

  const resetWarp = () => {
    const layer = selected();
    if (!layer) return;
    layer.warp = model.defaultWarp();
    commit();
    syncPanel();
    requestDraw();
  };

  /** 余白を上下左右そろえて変えるか（パネルだけの設定。保存はしない） */
  let padLinked = true;

  /** ボックスとレイアウトの欄（入力欄の値は syncPanel で入れる） */
  function syncBoxPanel(layer: model.Layer) {
    if (layer.type === "frame") {
      const mode = layer.layout.mode;
      for (const element of props.querySelectorAll<HTMLElement>(
        "[data-layout]",
      ))
        element.hidden = !element.dataset["layout"]!.split(" ").includes(mode);
      for (const input of props.querySelectorAll<HTMLInputElement>(
        "[data-align]",
      ))
        input.checked =
          input.value === `${layer.layout.alignX} ${layer.layout.alignY}`;
      // 並ぶ向きを、揃えのボタンの見た目に出す
      $<HTMLElement>(props, ".align-pad").dataset["mode"] = mode;
      $<HTMLElement>(props, "#stretch-label").textContent =
        mode === "grid"
          ? "セルいっぱいに広げる（stretch）"
          : mode === "row"
            ? "高さを揃える（stretch）"
            : "幅を揃える（stretch）";
    }
    if (model.hasBox(layer)) {
      const { top, right, bottom, left } = layer.box.padding;
      // 4 辺が違うレイヤーを選んだら、そろえるのをやめる
      if (!(top === right && right === bottom && bottom === left))
        padLinked = false;
      $<HTMLInputElement>(props, "[data-pad-link]").checked = padLinked;
      const inset = model.insets(layer);
      $<HTMLElement>(props, "#box-content").textContent =
        `${Math.max(0, Math.round(layer.width - inset.left - inset.right))} × ${Math.max(0, Math.round(layer.height - inset.top - inset.bottom))}`;
    }
    const code = layout.css(layer);
    $<HTMLElement>(props, "#css-preview").textContent =
      code || "/* 指定なし */";
  }

  const docInput = (name: string) =>
    docForm.querySelector<HTMLInputElement>(`[name="${name}"]`)!;

  function syncDocPanel() {
    if (!doc) return;
    docInput("name").value = doc.name;
    docInput("width").value = String(doc.width);
    docInput("height").value = String(doc.height);
    docInput("transparent").checked = doc.background === null;
    docInput("background").value = doc.background ?? "#ffffff";
    docInput("background").disabled = doc.background === null;
  }

  // ---- テキストの編集（パネルの編集欄と、キャンバス上の編集欄） ----
  const pathFill = $<HTMLInputElement>(props, '[data-path="fill"]');

  const textLayer = () => {
    const layer = selected();
    return layer?.type === "text" ? layer : null;
  };

  /** 書式を適用する範囲がある編集欄（キャンバス上で編集中ならそちら） */
  const activeEditor = () => (editingId ? stageText : rich);

  /**
   * パネルの編集欄は、ふつうの入力欄と同じ文字で見せる（フォント・大きさ・色・縁取りはキャンバスで見る）。
   * 色が混ざっているときだけ、文字の下にその色の線を引いて、どこが違う書式か分かるようにする
   */
  const renderPanelText = (layer: model.TextLayer) => {
    richedit.render(rich, layer.runs, {
      scale: 1,
      lineHeight: 160,
      plain: true,
    });
    const colors = new Set(layer.runs.map((run) => run.style.color));
    rich.classList.toggle("rich--mixed", colors.size > 1);
    markEmpty(rich, layer);
  };

  let stageTextScale = 0;
  const renderStageText = (layer: model.TextLayer) => {
    stageTextScale = camera.scale;
    richedit.render(stageText, layer.runs, {
      scale: camera.scale,
      lineHeight: layer.lineHeight,
      effects: effectsOf(layer),
    });
    stageText.style.textAlign = layer.align;
    markEmpty(stageText, layer);
  };

  /** 書式を変えたあと、両方の編集欄を作り直す（入力中の編集欄の選択範囲は保つ） */
  const renderEditors = (layer: model.TextLayer) => {
    for (const editor of editingId ? [rich, stageText] : [rich]) {
      const focused = document.activeElement === editor;
      const range = focused ? richedit.getSelection(editor) : null;
      if (editor === rich) renderPanelText(layer);
      else renderStageText(layer);
      if (range) richedit.setSelection(editor, range.start, range.end);
    }
    showHighlight();
  };

  /** キャンバス上の編集欄を、レイヤーの位置と揃えに合わせて置く */
  function positionStageText() {
    if (!editingId || !doc) return;
    const layer = doc.layers.find((l) => l.id === editingId);
    if (layer?.type !== "text") {
      closeStageText();
      return;
    }
    if (stageTextScale !== camera.scale) renderEditors(layer);
    const anchor =
      layer.align === "left" ? 0 : layer.align === "center" ? 0.5 : 1;
    // ボックスの余白と枠線の内側に置く
    const inset = model.insets(layer);
    const p = toScreen(layer.x + inset.left, layer.y + inset.top);
    const inner = layer.width - inset.left - inset.right;
    const x = p.x + (inner * camera.scale - stageText.offsetWidth) * anchor;
    stageText.style.translate = `${Math.round(x)}px ${Math.round(p.y)}px`;
  }

  /** 編集欄から離れている間も、書式を変える範囲に色を付けておく */
  function showHighlight() {
    const registry = highlights();
    if (!registry) return;
    const editor = activeEditor();
    if (
      !charRange ||
      charRange.start >= charRange.end ||
      document.activeElement === editor
    ) {
      registry.delete(HIGHLIGHT);
      return;
    }
    registry.set(
      HIGHLIGHT,
      new Highlight(richedit.rangeOf(editor, charRange.start, charRange.end)),
    );
  }

  /** 書式の欄（フォント・大きさ・色・太字）に、選んでいる文字の書式を出す */
  function syncCharControls() {
    const layer = textLayer();
    if (!layer) return;
    const start = charRange?.start ?? 0;
    const end = charRange?.end ?? 0;
    const styles = text.stylesIn(layer.runs, start, end);
    const style = styles[0]!;
    const sizeInput = $<HTMLInputElement>(props, '[data-char="size"]');
    if (document.activeElement !== sizeInput)
      sizeInput.value = String(style.size);
    syncSizeSlider(style.size);
    $<HTMLInputElement>(props, '[data-char="color"]').value = style.color;
    $<HTMLInputElement>(props, '[data-char="bold"]').checked = styles.every(
      (s) => s.bold,
    );
    const mixed = styles.some((s) => !fonts.sameFont(s.font, style.font));
    fontName.textContent = `${style.font.family}${mixed ? " ほか" : ""}`;
    fontName.style.fontFamily = fonts.cssFamily(style.font);
    // 書式をどこに適用するか（全体か、選んだ文字だけか）
    const count =
      end > start
        ? Array.from(text.plainText(layer.runs).slice(start, end)).length
        : 0;
    charScope.textContent =
      count > 0 ? `選んだ ${count} 文字に適用` : "全体に適用";
    charScope.classList.toggle("scope--partial", count > 0);
  }

  /** スライダーを大きさに合わせる。目盛りの丸めで、動かしている最中のつまみが跳ねないようにする */
  function syncSizeSlider(size: number) {
    const slider = $<HTMLInputElement>(props, '[data-char="size-slider"]');
    if (fontsize.fromSlider(Number(slider.value)) !== size)
      slider.value = String(fontsize.toSlider(size));
  }

  /** この端末で使えないフォントがあれば知らせる */
  function syncFontInfo(layer: model.TextLayer) {
    const missing = [
      ...new Set(
        layer.runs
          .filter((run) => fonts.status(run.style.font) === "missing")
          .map((run) => run.style.font.family),
      ),
    ];
    fontMissing.hidden = missing.length === 0;
    if (missing.length === 0) return;
    const names = missing.map((name) => `「${name}」`).join("");
    fontMissing.textContent = text.usesOutline(layer)
      ? `${names}はこの端末で使えないため、保存されたパス（文字の形）で表示しています。文字を編集すると代わりのフォントで表示されるので、先にフォントを選び直すか、「ファイル」からフォントを読み込んでください。`
      : `${names}はこの端末で使えないため、代わりのフォントで表示しています。フォントを選び直すか、「ファイル」からフォントを読み込んでください。`;
  }

  /** 選んでいる文字（無ければテキスト全体）に書式を適用する */
  const applyChar = (patch: Partial<model.CharStyle>) => {
    const layer = textLayer();
    if (!layer) return;
    const editor = activeEditor();
    const range =
      (document.activeElement === editor
        ? richedit.getSelection(editor)
        : null) ?? charRange;
    layer.runs = text.applyStyle(
      layer.runs,
      range?.start ?? 0,
      range?.end ?? 0,
      patch,
    );
    textChanged(layer);
    renderEditors(layer);
    syncGeometry();
    syncFontInfo(layer);
    requestDraw();
  };

  let commitTimer: ReturnType<typeof setTimeout> | undefined;
  /** 文字の入力は、少し間が空いたところで履歴に積む */
  const scheduleCommit = () => {
    clearTimeout(commitTimer);
    commitTimer = setTimeout(commit, 600);
  };

  const onTextInput = (editor: HTMLElement, event: Event) => {
    const layer = textLayer();
    if (!layer) return;
    // 書式の無い文字（全部消してから入力した文字など）は、直前にカーソルがあった位置の書式にする
    const fallback = text.styleAt(
      layer.runs,
      Math.max(0, (charRange?.start ?? 1) - 1),
    );
    layer.runs = richedit.read(editor, fallback);
    markEmpty(editor, layer);
    // 変換中（IME）は DOM を作り直さない
    if (!(event as InputEvent).isComposing && !richedit.isClean(editor)) {
      const range = richedit.getSelection(editor);
      if (editor === rich) renderPanelText(layer);
      else renderStageText(layer);
      if (range) richedit.setSelection(editor, range.start, range.end);
    }
    textChanged(layer);
    if (editor === stageText) renderPanelText(layer);
    syncGeometry();
    requestDraw();
    scheduleCommit();
  };

  for (const editor of [rich, stageText]) {
    editor.addEventListener("input", (event) => onTextInput(editor, event));
    editor.addEventListener("compositionend", (event) =>
      onTextInput(editor, event),
    );
    editor.addEventListener("focusout", () => {
      clearTimeout(commitTimer);
      commit();
    });
    // 貼り付けは書式なしの文字だけにする
    editor.addEventListener("paste", (event) => {
      event.preventDefault();
      const value = event.clipboardData?.getData("text/plain") ?? "";
      document.execCommand("insertText", false, value.replace(/\r\n?/g, "\n"));
    });
    editor.addEventListener("drop", (event) => event.preventDefault());
    editor.addEventListener("keydown", (event) => {
      const mod = event.ctrlKey || event.metaKey;
      const key = event.key.toLowerCase();
      // ブラウザの太字・斜体・下線（<b> などを入れる）の代わりに、書式の太字を切り替える
      if (mod && (key === "b" || key === "i" || key === "u")) {
        event.preventDefault();
        if (key === "b") {
          const layer = textLayer();
          const range = richedit.getSelection(editor);
          if (!layer) return;
          const styles = text.stylesIn(
            layer.runs,
            range?.start ?? 0,
            range?.end ?? 0,
          );
          applyChar({ bold: !styles.every((s) => s.bold) });
          commit();
          syncCharControls();
        }
        return;
      }
      if (key === "escape" && editor === stageText) {
        event.preventDefault();
        finishEditing();
        stage.focus({ preventScroll: true });
      }
    });
  }

  document.addEventListener(
    "selectionchange",
    () => {
      const editor = activeEditor();
      if (document.activeElement !== editor) return;
      const range = richedit.getSelection(editor);
      if (!range) return;
      charRange = range;
      syncCharControls();
    },
    { signal },
  );

  // 書式の欄やフォントのダイアログに移ったときは、選んでいた文字の範囲を保つ。それ以外に移ったら忘れる
  document.addEventListener(
    "focusin",
    (event) => {
      const target = event.target;
      if (!(target instanceof Element)) return;
      const editor = activeEditor();
      if (target === editor) {
        clearHighlight();
        return;
      }
      if (
        target.closest(
          "[data-char], [data-char-step], #font-button, #font-dialog",
        ) ||
        // 文字の色の 16 進数コードの欄も、選んだ文字の範囲を保つ
        target.closest(".color")?.querySelector("[data-char]")
      ) {
        showHighlight();
        return;
      }
      if (editingId) finishEditing();
      if (target !== rich) {
        charRange = null;
        clearHighlight();
        syncCharControls();
      }
    },
    { signal },
  );

  /** キャンバス上の編集欄を閉じる（履歴には積まない） */
  function closeStageText() {
    if (!editingId) return;
    editingId = null;
    stageText.hidden = true;
    textBar.hidden = true;
    stageText.replaceChildren();
    clearHighlight();
    requestDraw();
  }

  /** キャンバス上の編集を終える */
  function finishEditing() {
    if (!editingId) return;
    clearTimeout(commitTimer);
    closeStageText();
    charRange = null;
    commit();
    syncPanel();
  }

  /** テキストをキャンバス上で、その場で編集する */
  function startEditing(layer: model.TextLayer) {
    if (editingId === layer.id) return;
    finishEditing();
    if (selectedId !== layer.id) select(layer.id);
    editingId = layer.id;
    stageText.hidden = false;
    textBar.hidden = false;
    renderStageText(layer);
    positionStageText();
    stageText.focus({ preventScroll: true });
    // 文字をすべて選んでおき、そのまま入力すると置き換わるようにする
    richedit.setSelection(stageText, 0, richedit.length(stageText));
    requestDraw();
  }

  const pickFont = async () => {
    const layer = textLayer();
    if (!layer) return;
    const range = charRange;
    const current = text.stylesIn(
      layer.runs,
      range?.start ?? 0,
      range?.end ?? 0,
    )[0]!;
    const font = await picker.open(current.font);
    if (!font || textLayer() !== layer) return;
    charRange = range;
    applyChar({ font });
    commit();
    syncCharControls();
  };

  // フォントを読み込めたら（または読み込めなかったら）、テキストを測り直して描き直す
  let fontTimer: ReturnType<typeof setTimeout> | undefined;
  const unsubscribeFonts = fonts.subscribe(() => {
    if (!doc) return;
    let moved = false;
    for (const layer of doc.layers)
      if (layer.type === "text" && render.fitText(layer)) moved = true;
    if (moved) syncGeometry();
    const layer = textLayer();
    if (layer) {
      syncFontInfo(layer);
      syncCharControls();
    }
    requestDraw();
    // レイヤーの一覧のサムネイルは、まとめて描き直す
    clearTimeout(fontTimer);
    fontTimer = setTimeout(renderLayerList, 150);
  });
  signal.addEventListener("abort", () => {
    unsubscribeFonts();
    clearTimeout(fontTimer);
    clearTimeout(commitTimer);
  });

  /** テキストを、文字の形のパスのレイヤーにする */
  const convertToPath = async () => {
    const layer = textLayer();
    if (!layer || !doc) return;
    finishEditing();
    notify("パスに変換しています…");
    let shape = text.usesOutline(layer) ? layer.outline : null;
    if (!shape) {
      await render.loadFonts(layer).catch(() => undefined);
      render.fitText(layer);
      shape = await outline.build(layer).catch(() => null);
    }
    const index = doc?.layers.indexOf(layer) ?? -1;
    if (!doc || index < 0) return;
    if (!shape || shape.parts.length === 0) {
      notify(
        shape
          ? "文字が無いので、パスに変換できませんでした。"
          : "フォントのデータを読めない文字があるため、パスに変換できませんでした。",
        true,
      );
      return;
    }
    // ボックス（余白・背景・枠線）は無くなるので、文字の位置に合わせる。
    // ただし空間変形はテキストの枠の大きさを基準にしているので、変形しているときは枠をそのまま残し、文字をずらす
    const inset = model.insets(layer);
    const keepBox = model.hasWarp(layer);
    const width = keepBox ? layer.width : shape.width;
    const height = keepBox ? layer.height : shape.height;
    const parts = keepBox
      ? shape.parts.map((part) => ({
          ...part,
          d: text.translatePath(part.d, inset.left, inset.top),
        }))
      : shape.parts;
    const path: model.PathLayer = {
      id: layer.id,
      parent: layer.parent,
      name: layer.name,
      visible: layer.visible,
      opacity: layer.opacity,
      x: keepBox ? layer.x : layer.x + inset.left,
      y: keepBox ? layer.y : layer.y + inset.top,
      width,
      height,
      filters: layer.filters,
      backdrop: layer.backdrop,
      warp: layer.warp,
      type: "path",
      baseWidth: width,
      baseHeight: height,
      parts,
      size: text.maxSize(layer.runs),
      strokeColor: layer.strokeColor,
      strokeWidth: layer.strokeWidth,
      shadow: layer.shadow,
    };
    doc.layers[index] = path;
    commit();
    syncPanel();
    requestDraw();
    notify("パスに変換しました。");
  };

  props.addEventListener("input", (event) => {
    const input = event.target;
    if (!(
      input instanceof HTMLInputElement ||
      input instanceof HTMLTextAreaElement ||
      input instanceof HTMLSelectElement
    ))
      return;
    const layer = selected();
    if (!layer) return;
    // 文字ごとの書式
    const char = input.dataset["char"];
    if (char && input instanceof HTMLInputElement) {
      if (char === "size") {
        const size = Number(input.value);
        if (
          input.value === "" ||
          !input.checkValidity() ||
          !Number.isFinite(size)
        )
          return;
        applyChar({ size });
        syncSizeSlider(size);
      } else if (char === "size-slider") {
        const size = fontsize.fromSlider(Number(input.value));
        $<HTMLInputElement>(props, '[data-char="size"]').value = String(size);
        applyChar({ size });
      } else if (char === "color") applyChar({ color: input.value });
      else if (char === "bold") applyChar({ bold: input.checked });
      return;
    }
    // フレームの揃え（横・縦をまとめて 1 つのボタンで選ぶ）
    if (input.dataset["align"] !== undefined && layer.type === "frame") {
      const [x, y] = input.value.split(" ") as [
        model.AlignValue,
        model.AlignValue,
      ];
      layer.layout.alignX = x;
      layer.layout.alignY = y;
      syncBoxPanel(layer);
      requestDraw();
      return;
    }
    if (
      input instanceof HTMLInputElement &&
      input.dataset["padLink"] !== undefined
    ) {
      padLinked = input.checked;
      if (padLinked && model.hasBox(layer)) {
        const value = layer.box.padding.top;
        layer.box.padding = {
          top: value,
          right: value,
          bottom: value,
          left: value,
        };
        if (layer.type === "text") textChanged(layer);
        syncPanel();
        requestDraw();
      }
      return;
    }
    // パスの塗りは、すべての文字の色をまとめて変える
    if (input === pathFill && layer.type === "path") {
      layer.parts = layer.parts.map((part) => ({
        ...part,
        color: input.value,
      }));
      requestDraw();
      return;
    }
    // 縁取り・線の「なし」
    if (
      input instanceof HTMLInputElement &&
      input.dataset["strokeNone"] !== undefined
    ) {
      if (!("strokeWidth" in layer)) return;
      if (input.checked) {
        if (layer.strokeWidth > 0)
          lastStrokeWidth.set(layer.id, layer.strokeWidth);
        layer.strokeWidth = 0;
      } else {
        layer.strokeWidth =
          lastStrokeWidth.get(layer.id) ?? Number(input.dataset["default"]);
      }
      if (layer.type === "text") {
        textChanged(layer);
        renderEditors(layer);
        syncGeometry();
      }
      requestDraw();
      return;
    }
    const path = input.dataset["prop"];
    if (!path) return;
    let value: unknown;
    if (input instanceof HTMLInputElement && input.type === "checkbox")
      value = input.checked;
    else if (
      input instanceof HTMLInputElement &&
      (input.type === "number" || input.type === "range")
    ) {
      if (input.value === "" || !input.checkValidity()) return;
      value = Number(input.value);
      if (!Number.isFinite(value)) return;
      if (input.type === "range") showOutput(input);
    } else value = input.value;
    if (path === "name" && typeof value === "string") {
      value = value.slice(0, 200);
    }
    writeProp(layer, path, value);
    if (path === "width" || path === "height") {
      writeProp(layer, path, Math.max(1, Math.round(value as number)));
      // 大きさを数字で決めたら、中身に合わせるのをやめる
      if (layer.type === "frame") layer.layout.hug = false;
    }
    // 余白を上下左右そろえるときは、1 つ変えたら 4 辺とも同じにする
    if (input.dataset["pad"] && padLinked && model.hasBox(layer)) {
      const pad = value as number;
      layer.box.padding = { top: pad, right: pad, bottom: pad, left: pad };
      for (const other of props.querySelectorAll<HTMLInputElement>(
        "[data-pad]",
      ))
        if (other !== input) other.value = String(pad);
    }
    // 色を選んだら、背景・枠線も付ける（色だけ選んで何も変わらない、とならないように）
    if (model.hasBox(layer) && path === "box.fill") {
      layer.box.fillEnabled = true;
      syncPanel();
    }
    if (
      model.hasBox(layer) &&
      path === "box.borderColor" &&
      layer.box.borderWidth === 0
    ) {
      layer.box.borderWidth = 2;
      syncPanel();
    }
    if (path === "warp.style") {
      // 曲げ方を選んだら、強さが 0 のままで何も変わらない、とならないようにする
      if (layer.warp.style !== "none" && layer.warp.bend === 0)
        layer.warp.bend = 50;
      syncPanel();
    }
    if (path.startsWith("box.") || path.startsWith("layout.")) {
      syncBoxPanel(layer);
      if (path === "layout.mode" || path === "box.fillEnabled") syncPanel();
    }
    if (layer.type === "text") {
      textChanged(layer);
      renderEditors(layer);
      syncGeometry();
    }
    if (path === "name") {
      const name = layerList.querySelector(
        `.layer[data-id="${CSS.escape(layer.id)}"] .layer__name`,
      );
      if (name) name.textContent = layer.name;
    }
    requestDraw();
  });

  // 値を決めたところ（スライダーを離した、欄から出た）で履歴に積む
  props.addEventListener("change", () => {
    commit();
    syncPanel();
  });

  // 文字の大きさの −/+。長押しで続けて変わり、離したところで履歴に積む
  const sizeInput = () => $<HTMLInputElement>(props, '[data-char="size"]');
  const stepSize = (direction: 1 | -1) => {
    const value = sizeInput().value;
    const current = Number(value);
    if (value === "" || !Number.isFinite(current)) return;
    const size = fontsize.step(current, direction);
    sizeInput().value = String(size);
    applyChar({ size });
    syncSizeSlider(size);
  };
  let repeatTimer: ReturnType<typeof setTimeout> | undefined;
  const stopRepeat = () => {
    if (repeatTimer === undefined) return;
    clearTimeout(repeatTimer);
    repeatTimer = undefined;
    commit();
    syncPanel();
  };
  props.addEventListener("pointerdown", (event) => {
    const direction = stepDirection(event.target);
    if (direction === null || event.button !== 0) return;
    // 編集欄の文字の選択を保つため、ボタンにフォーカスを移さない
    event.preventDefault();
    stepSize(direction);
    const repeat = (delay: number) => {
      repeatTimer = setTimeout(() => {
        stepSize(direction);
        repeat(70);
      }, delay);
    };
    repeat(400);
  });
  for (const type of ["pointerup", "pointercancel"] as const)
    document.addEventListener(type, stopRepeat, { signal });
  props.addEventListener("click", (event) => {
    // キーボード（Enter・Space）で押したとき。ポインターは pointerdown で済んでいる
    const direction = stepDirection(event.target);
    if (direction === null || event.detail !== 0) return;
    stepSize(direction);
    commit();
    syncPanel();
  });
  props.addEventListener("contextmenu", (event) => {
    // スマホで長押ししたときにメニューを出さない
    if (stepDirection(event.target) !== null) event.preventDefault();
  });

  // 大きさの欄：Shift+↑↓ で 10 ずつ。フォーカスしたら全体を選んで、そのまま打ち直せるようにする
  props.addEventListener("keydown", (event) => {
    const input = event.target;
    if (
      !(input instanceof HTMLInputElement) ||
      input.dataset["char"] !== "size" ||
      !event.shiftKey ||
      (event.key !== "ArrowUp" && event.key !== "ArrowDown")
    )
      return;
    event.preventDefault();
    const current = Number(input.value);
    if (!Number.isFinite(current)) return;
    input.value = String(
      fontsize.clamp(current + (event.key === "ArrowUp" ? 10 : -10)),
    );
    input.dispatchEvent(new Event("input", { bubbles: true }));
    input.dispatchEvent(new Event("change", { bubbles: true }));
  });
  props.addEventListener("focusin", (event) => {
    const input = event.target;
    if (input instanceof HTMLInputElement && input.dataset["char"] === "size")
      requestAnimationFrame(() => input.select());
  });

  props.addEventListener("click", (event) => {
    const target =
      event.target instanceof Element
        ? event.target.closest<HTMLElement>(
            "[data-action='reset-filters'], [data-action='reset-backdrop']",
          )
        : null;
    const layer = selected();
    if (!target || !layer) return;
    if (target.dataset["action"] === "reset-backdrop")
      layer.backdrop = { ...model.defaultFilters };
    else layer.filters = { ...model.defaultFilters };
    commit();
    syncPanel();
    requestDraw();
  });

  docForm.addEventListener("submit", (event) => event.preventDefault());
  docForm.addEventListener("input", (event) => {
    const input = event.target;
    if (!(input instanceof HTMLInputElement) || !doc) return;
    if (input.name === "name") doc.name = input.value.slice(0, 200);
    if (input.name === "transparent") {
      doc.background = input.checked ? null : docInput("background").value;
      docInput("background").disabled = input.checked;
    }
    if (input.name === "background" && !docInput("transparent").checked)
      doc.background = input.value;
    requestDraw();
  });
  docForm.addEventListener("change", (event) => {
    const input = event.target;
    if (!(input instanceof HTMLInputElement) || !doc) return;
    if (input.name === "width" || input.name === "height") {
      const width = Number(docInput("width").value);
      const height = Number(docInput("height").value);
      if (
        Number.isFinite(width) &&
        Number.isFinite(height) &&
        width >= 1 &&
        height >= 1
      ) {
        const size = model.fitSize(Math.round(width), Math.round(height));
        doc.width = size.width;
        doc.height = size.height;
        if (size.scaled)
          notify("大きすぎるので、扱える大きさまで縮めました。", true);
        setStageRatio();
        fitCamera();
      }
      syncDocPanel();
    }
    commit();
    requestDraw();
  });

  // ---- ドキュメントの作成・読み込み ----
  /** 狭い画面では、キャンバスの高さをドキュメントの縦横比に合わせる（CSS で使う） */
  const setStageRatio = () => {
    if (doc)
      stage.style.setProperty("--doc-hw", String(doc.height / doc.width));
  };

  // ---- トリミング ----
  const cropPreset = () => {
    const id = new FormData(cropForm).get("crop-preset");
    return (
      model.cropPresets.find((preset) => preset.id === id) ??
      model.cropPresets[0]!
    );
  };

  /** 切り抜く枠を画面の座標にする */
  function cropScreenBox(box: snap.Box): snap.Box {
    const topLeft = toScreen(box.x, box.y);
    return {
      x: topLeft.x,
      y: topLeft.y,
      width: box.width * camera.scale,
      height: box.height * camera.scale,
    };
  }

  /** 比率が決まっているときは、角のハンドルだけにする */
  function cropHandles(): Handle[] {
    return cropPreset().ratio
      ? ["nw", "ne", "se", "sw"]
      : ["nw", "n", "ne", "e", "se", "s", "sw", "w"];
  }

  /** 切り抜いたあとの大きさ（px）。決まった大きさに合わせるときはその大きさ */
  const cropResult = () => {
    if (!crop) return null;
    const preset = cropPreset();
    const fit = preset.size && cropFitInput().checked ? preset.size : null;
    return {
      width: Math.max(1, Math.round(crop.width)),
      height: Math.max(1, Math.round(crop.height)),
      fit,
    };
  };

  const cropFitInput = () =>
    cropForm.querySelector<HTMLInputElement>('[name="crop-fit"]')!;

  function syncCropPanel() {
    const result = cropResult();
    if (!result) return;
    const preset = cropPreset();
    const fitLabel = cropForm.querySelector<HTMLElement>("#crop-fit")!;
    fitLabel.hidden = !preset.size;
    if (preset.size)
      cropForm.querySelector<HTMLElement>("#crop-fit-label")!.textContent =
        `切り抜いたあと ${preset.size[0]} × ${preset.size[1]} px に拡大・縮小する`;
    cropForm.querySelector<HTMLElement>("#crop-size")!.textContent = result.fit
      ? `${result.width} × ${result.height} px を切り抜いて、${result.fit[0]} × ${result.fit[1]} px にします`
      : `${result.width} × ${result.height} px を切り抜きます`;
  }

  const startCrop = () => {
    if (!doc) return;
    if (crop) {
      cancelCrop();
      return;
    }
    warpingId = null;
    finishEditing();
    selectedId = null;
    renderLayerList();
    const preset = cropPreset();
    crop = preset.ratio
      ? fitCrop(doc, preset.ratio)
      : { x: 0, y: 0, width: doc.width, height: doc.height };
    syncPanel();
    requestDraw();
  };

  function cancelCrop() {
    if (!crop) return;
    crop = null;
    drag = null;
    syncPanel();
    requestDraw();
  }

  /** 画像の clip の範囲だけを、元の解像度で新しい画像にする */
  const clipAsset = async (layer: model.ImageLayer, clip: snap.Box) => {
    const asset = assets.get(layer.asset);
    if (!asset) return null;
    const sx = asset.image.width / layer.width;
    const sy = asset.image.height / layer.height;
    const canvas = document.createElement("canvas");
    canvas.width = Math.max(1, Math.round(clip.width * sx));
    canvas.height = Math.max(1, Math.round(clip.height * sy));
    canvas
      .getContext("2d")!
      .drawImage(
        asset.image,
        clip.x * sx,
        clip.y * sy,
        clip.width * sx,
        clip.height * sy,
        0,
        0,
        canvas.width,
        canvas.height,
      );
    // 編集中のデータなので、劣化しない PNG にする
    const blob = await exporter.toBlob(canvas, "image/png");
    return addAsset(blob, await createImageBitmap(blob));
  };

  /**
   * 決まった大きさに合わせて切り抜く。拡大するとレイヤーの枠の外の部分も大きくなるので、
   * 画像は枠にかかる範囲だけを残す。それでも canvas の上限を超えるときは null
   */
  const cropToFit = async (
    target: model.Doc,
    box: snap.Box,
    fit: readonly [number, number],
  ) => {
    // 丸める前の枠で拡大・縮小する。丸めると比率がずれて、端が欠けたり枠の外が見えたりする
    const scale = fit[0] / box.width;
    const clips = new Map<string, snap.Box>();
    for (const layer of target.layers)
      // 変形した画像は、元の枠で切ると形が変わるので切らない
      if (layer.type === "image" && !model.hasWarp(layer))
        clips.set(layer.id, imageClip(layer, box));
    const visible = (size: snap.Box) => size.width > 0 && size.height > 0;
    // 描くときの canvas は、ぼかしや縁取りの分だけ外に広がる。それも一緒に拡大される
    const fits = target.layers.every((layer) => {
      const size = clips.get(layer.id) ?? layer;
      const pad = render.layerPadding(layer) * 2;
      return (
        !visible(size) ||
        withinCanvasLimit(
          (size.width + pad) * scale + 2,
          (size.height + pad) * scale + 2,
        )
      );
    });
    if (!fits) return null;
    const replaced = new Map<string, string>();
    for (const layer of target.layers) {
      const clip = clips.get(layer.id);
      if (
        layer.type !== "image" ||
        !clip ||
        !visible(clip) ||
        (clip.width === layer.width && clip.height === layer.height)
      )
        continue;
      const asset = await clipAsset(layer, clip);
      if (asset) replaced.set(layer.id, asset);
    }
    return () => {
      // 枠にかからない画像レイヤーは消す
      target.layers = target.layers.filter((layer) => {
        const clip = clips.get(layer.id);
        return !clip || visible(clip);
      });
      for (const layer of target.layers) {
        const clip = clips.get(layer.id);
        const asset = replaced.get(layer.id);
        if (layer.type === "image" && clip && asset) {
          layer.asset = asset;
          layer.x += clip.x;
          layer.y += clip.y;
          layer.width = clip.width;
          layer.height = clip.height;
        }
        layer.x -= box.x;
        layer.y -= box.y;
        scaleLayer(layer, scale);
      }
      target.width = fit[0];
      target.height = fit[1];
    };
  };

  let applyingCrop = false;

  const applyCrop = async () => {
    const result = cropResult();
    if (!doc || !crop || !result || applyingCrop) return;
    const target = doc;
    const box = crop;
    let apply: (() => void) | null = null;
    if (result.fit) {
      const before = JSON.stringify(target);
      const request = JSON.stringify(result);
      applyingCrop = true;
      try {
        apply = await cropToFit(target, box, result.fit);
      } catch {
        apply = null;
      } finally {
        applyingCrop = false;
      }
      // 画像を作っているあいだに編集したり、枠や比率・拡大の設定を変えたり、トリミングをやめたりしたときは何もしない
      if (
        doc !== target ||
        crop !== box ||
        JSON.stringify(cropResult()) !== request ||
        JSON.stringify(target) !== before
      )
        return;
    }
    crop = null;
    drag = null;
    if (apply) apply();
    else {
      const x = Math.round(box.x);
      const y = Math.round(box.y);
      for (const layer of target.layers) {
        layer.x -= x;
        layer.y -= y;
      }
      target.width = Math.min(result.width, target.width - x);
      target.height = Math.min(result.height, target.height - y);
    }
    // 消した画像レイヤーの描画結果を捨てる
    cache.prune(target);
    commit();
    setStageRatio();
    fitCamera();
    refreshAll();
    notify(
      result.fit && !apply
        ? `${result.fit[0]} × ${result.fit[1]} px に拡大できなかったため、${target.width} × ${target.height} px のまま切り抜きました。`
        : `${target.width} × ${target.height} px に切り抜きました。`,
    );
  };

  cropForm.addEventListener("submit", (event) => event.preventDefault());
  cropForm.addEventListener("change", (event) => {
    if (!doc || !crop) return;
    const target = event.target;
    if (target instanceof HTMLInputElement && target.name === "crop-preset") {
      const preset = cropPreset();
      if (preset.ratio) crop = fitCrop(doc, preset.ratio);
    }
    syncCropPanel();
    requestDraw();
  });

  const refreshAll = () => {
    empty.hidden = doc !== null;
    stage.classList.toggle("stage--ready", doc !== null);
    setStageRatio();
    root.dataset["state"] = doc ? "ready" : "empty";
    renderLayerList();
    syncPanel();
    requestDraw();
  };

  const confirmDiscard = () =>
    !isDirty() ||
    confirm("保存していない変更があります。破棄してよろしいですか？");

  const startDoc = (next: model.Doc, handle: project.FileHandle | null) => {
    closeStageText();
    charRange = null;
    crop = null;
    doc = next;
    fileHandle = handle;
    selectedId = null;
    cache.clear();
    history = [snapshot()];
    historyIndex = 0;
    savedIndex = 0;
    updateHistoryButtons();
    fitCamera();
    refreshAll();
    scheduleDraft();
    // テキストのフォントを読み込んでから描き直す
    for (const layer of next.layers)
      if (layer.type === "text") textChanged(layer);
  };

  const addAsset = (blob: Blob, image: ImageBitmap) => {
    const id = model.newId();
    assets.set(id, { blob, image });
    return id;
  };

  const addLayer = (layer: model.Layer) => {
    if (!doc) return;
    // 選択中のレイヤーのすぐ上に置く。フレームを選んでいたら、フレームの中の一番上に入れる
    const current = selected();
    if (current?.type === "frame") {
      layer.parent = current.id;
      doc.layers.splice(
        model.subtreeEnd(doc.layers, doc.layers.indexOf(current)),
        0,
        layer,
      );
    } else {
      layer.parent = current?.parent ?? null;
      const index = current
        ? model.subtreeEnd(doc.layers, doc.layers.indexOf(current))
        : doc.layers.length;
      doc.layers.splice(index, 0, layer);
    }
    selectedId = layer.id;
    commit();
    syncPanel();
    requestDraw();
  };

  const openImage = async (file: Blob, name: string, asNewDoc: boolean) => {
    try {
      const loaded = await loadImage(file);
      const asset = addAsset(loaded.blob, loaded.image);
      if (asNewDoc || !doc) {
        const next: model.Doc = {
          name,
          width: loaded.image.width,
          height: loaded.image.height,
          background: null,
          layers: [],
        };
        startDoc(next, null);
        addLayer({
          ...model.createImage(
            next,
            asset,
            loaded.image.width,
            loaded.image.height,
            name,
          ),
          x: 0,
          y: 0,
        });
        // 開いた画像を履歴の始まりにする（元に戻すで画像が消えないように）
        history = [snapshot()];
        historyIndex = 0;
        savedIndex = 0;
        updateHistoryButtons();
      } else {
        addLayer(
          model.createImage(
            doc,
            asset,
            loaded.image.width,
            loaded.image.height,
            name,
          ),
        );
      }
      if (loaded.scaled)
        notify("大きい画像なので、扱える大きさまで縮めました。");
    } catch {
      notify("この画像は読み込めませんでした。", true);
    }
  };

  /** PSD・AI などのデザインファイルを開く。新しい作品にするときは、レイヤーを分けたまま読み込む */
  const openDesign = async (
    file: Blob,
    kind: importer.Kind,
    name: string,
    asNewDoc: boolean,
  ) => {
    notify("読み込んでいます…");
    try {
      const imported = await importer.read(file, kind);
      const current = doc;
      const toAsset = async (canvas: HTMLCanvasElement) => {
        // 編集中のデータなので、劣化しない PNG にする
        const blob = await exporter.toBlob(canvas, "image/png");
        return addAsset(blob, await createImageBitmap(blob));
      };
      if (asNewDoc || !doc) {
        const next: model.Doc = {
          name,
          width: imported.width,
          height: imported.height,
          background: null,
          layers: [],
        };
        for (const layer of imported.layers)
          next.layers.push({
            ...model.createImage(
              next,
              await toAsset(layer.canvas),
              layer.canvas.width,
              layer.canvas.height,
              layer.name || name,
            ),
            x: layer.x,
            y: layer.y,
            // キャンバスからはみ出すレイヤーも、元の大きさのまま置く
            width: layer.canvas.width,
            height: layer.canvas.height,
            visible: layer.visible,
            opacity: layer.opacity,
          });
        startDoc(next, null);
      } else {
        const canvas = importer.flatten(imported);
        addLayer(
          model.createImage(
            doc,
            await toAsset(canvas),
            canvas.width,
            canvas.height,
            name,
          ),
        );
      }
      notify(
        [
          `「${name}」を${asNewDoc || !current ? "開きました" : "追加しました"}。`,
          ...imported.notes,
        ].join(""),
        false,
        imported.notes.length > 0 ? 6000 : undefined,
      );
    } catch (error) {
      notify(
        error instanceof importer.ImportError
          ? error.message
          : "このファイルは読み込めませんでした。",
        true,
      );
    }
  };

  /** 画像かデザインファイルなら開いて true を返す */
  const openImageFile = async (file: Blob, name: string, asNewDoc: boolean) => {
    let kind: importer.Kind | null;
    try {
      kind = await importer.detect(file, file instanceof File ? file.name : "");
    } catch (error) {
      notify(
        error instanceof importer.ImportError
          ? error.message
          : "このファイルは読み込めませんでした。",
        true,
      );
      return true;
    }
    if (kind) await openDesign(file, kind, name, asNewDoc);
    else if (project.isImageFile(file)) await openImage(file, name, asNewDoc);
    else return false;
    return true;
  };

  const openProject = async (file: File, handle: project.FileHandle | null) => {
    try {
      const loaded = await project.deserialize(file);
      for (const [id, asset] of loaded.assets) assets.set(id, asset);
      startDoc(loaded.doc, handle);
      savedIndex = historyIndex;
      scheduleDraft();
      notify(`「${loaded.doc.name}」を開きました。`);
    } catch (error) {
      notify(
        error instanceof project.ProjectError
          ? error.message
          : "ファイルを開けませんでした。",
        true,
      );
    }
  };

  const openFile = async (file: File, handle: project.FileHandle | null) => {
    if (project.isProjectFile(file)) await openProject(file, handle);
    else if (!(await openImageFile(file, project.baseName(file.name), true)))
      notify(
        "画像・PSD・AI か、IMAGE の作品ファイル（.tbimg）を選んでください。",
        true,
      );
  };

  const open = async () => {
    if (!confirmDiscard()) return;
    const picked = await project.pickFile(openInput);
    if (picked) await openFile(picked.file, picked.handle);
  };

  const pickImage = () =>
    new Promise<File | null>((resolve) => {
      imageInput.value = "";
      imageInput.addEventListener(
        "change",
        () => resolve(imageInput.files?.[0] ?? null),
        { once: true, signal },
      );
      imageInput.click();
    });

  const addImage = async () => {
    const file = await pickImage();
    if (file && !(await openImageFile(file, project.baseName(file.name), !doc)))
      notify("画像・PSD・AI のファイルを選んでください。", true);
  };

  const addText = () => {
    if (!doc) return;
    // 前に選んでいたテキストの書式を引き継ぐ
    const previous = textLayer();
    const style = previous
      ? { ...previous.runs[0]!.style, size: text.maxSize(previous.runs) }
      : undefined;
    const layer = model.createText(doc, style);
    render.fitText(layer);
    layer.x = Math.round((doc.width - layer.width) / 2);
    layer.y = Math.round((doc.height - layer.height) / 2);
    addLayer(layer);
    textChanged(layer);
    startEditing(layer);
  };

  // ---- 保存と書き出し ----
  let saving = false;
  const save = async (saveAs = false) => {
    if (!doc || saving) return;
    saving = true;
    try {
      // 入力中の文字も履歴に積んでから保存する
      clearTimeout(commitTimer);
      commit();
      const index = historyIndex;
      const failed = await buildOutlines(doc);
      const blob = await project.serialize(doc, assets);
      const result = await project.save(
        blob,
        doc.name,
        saveAs ? null : fileHandle,
      );
      if (result === undefined) return;
      fileHandle = result;
      savedIndex = index;
      scheduleDraft();
      notify(
        `${
          result
            ? `${result.name} に保存しました。`
            : "作品ファイルをダウンロードしました。"
        }${
          failed > 0
            ? "フォントのデータを読めないテキストがあったため、そのテキストの文字の形（パス）は保存していません。"
            : ""
        }`,
        failed > 0,
      );
    } catch {
      notify("保存できませんでした。", true);
    } finally {
      saving = false;
    }
  };

  const exportQuality = () =>
    Number(
      exportForm.querySelector<HTMLInputElement>('[name="quality"]')!.value,
    ) / 100;
  const exportFormat = () =>
    (new FormData(exportForm).get("format") as exporter.Format | null) ?? "png";
  const exportInput = (name: string) =>
    exportForm.querySelector<HTMLInputElement>(`[name="${name}"]`)!;
  /** サイズを指定して圧縮するときの上限。画質を指定するときや PNG・PSD では null */
  const exportLimit = (): exporter.Limit | null => {
    const format = exportFormat();
    if (format !== "jpeg" && format !== "webp") return null;
    if (new FormData(exportForm).get("mode") !== "size") return null;
    const megabytes = Number(exportInput("limit").value);
    if (!Number.isFinite(megabytes) || megabytes <= 0) return null;
    return {
      bytes: Math.floor(megabytes * MEGABYTE),
      shrink: exportInput("shrink").checked,
    };
  };

  /** 拡大保存の倍率と拡大方法。倍率が読めないときは null */
  const exportScaling = (): exporter.Scaling | null => {
    const factor = Number(exportInput("scale").value);
    if (!upscale.isFactor(factor)) return null;
    const method = new FormData(exportForm).get("method");
    return { factor, method: upscale.isMethod(method) ? method : "nearest" };
  };

  /** 拡大後の大きさを表示する。倍率が数として読めないときだけ、ボタンを押せなくする */
  const syncExportScale = () => {
    const scaling = exportScaling();
    const size = doc && scaling ? exporter.scaledSize(doc, scaling) : null;
    const enlarged = !!scaling && scaling.factor !== 1;
    exportForm.querySelector<HTMLElement>("#export-method")!.hidden = !enlarged;
    for (const chip of exportForm.querySelectorAll<HTMLElement>("[data-scale]"))
      chip.setAttribute(
        "aria-pressed",
        String(Number(chip.dataset["scale"]) === scaling?.factor),
      );
    const label = exportForm.querySelector<HTMLElement>("#export-size")!;
    if (doc)
      label.textContent =
        size && enlarged
          ? `${doc.width} × ${doc.height} px → ${size.width} × ${size.height} px`
          : `${doc.width} × ${doc.height} px`;
    exportForm.querySelector<HTMLOutputElement>("#export-result-size")!.value =
      size ? `${size.width} × ${size.height} px` : "—";
    const error = exportForm.querySelector<HTMLElement>("#export-scale-error")!;
    const ok = !!scaling;
    error.hidden = ok;
    if (!ok) error.textContent = "倍率は 0 より大きい数で指定してください。";
    exportInput("scale").setAttribute("aria-invalid", String(!ok));
    for (const button of exportForm.querySelectorAll<HTMLButtonElement>(
      'button[value="save"], button[value="copy"]',
    ))
      button.disabled = !ok;
  };

  const syncExportForm = () => {
    syncExportScale();
    const format = exportFormat();
    const lossy = format === "jpeg" || format === "webp";
    const bySize = new FormData(exportForm).get("mode") === "size";
    exportForm.querySelector<HTMLElement>("#export-mode")!.hidden = !lossy;
    exportForm.querySelector<HTMLElement>("#export-quality")!.hidden =
      !lossy || bySize;
    exportForm.querySelector<HTMLElement>("#export-limit")!.hidden =
      !lossy || !bySize;
    for (const chip of exportForm.querySelectorAll<HTMLElement>("[data-limit]"))
      chip.setAttribute(
        "aria-pressed",
        String(
          Number(chip.dataset["limit"]) === Number(exportInput("limit").value),
        ),
      );
    const note = exportForm.querySelector<HTMLElement>("#export-note")!;
    note.textContent =
      lossy && bySize
        ? `上限に収まる、一番きれいな画質を探して書き出します（1 MB = 1,000,000 バイト）。${format === "jpeg" ? "透明な部分は白で塗りつぶします。" : ""}`
        : format === "psd"
          ? "レイヤーを保ったまま書き出します。テキストと図形は、フィルターを適用した画像のレイヤーになります。"
          : format === "jpeg"
            ? "透明な部分は白で塗りつぶします。"
            : format === "png"
              ? "透明な部分は透明のまま書き出します。"
              : "透明な部分は透明のまま書き出します。対応していないブラウザでは PNG になります。";
    const output = exportForm.querySelector<HTMLOutputElement>(
      'output[for="export-quality-input"]',
    );
    if (output) output.value = `${Math.round(exportQuality() * 100)}`;
  };

  exportForm.addEventListener("input", syncExportForm);
  exportForm.addEventListener("click", (event) => {
    const chip =
      event.target instanceof Element
        ? event.target.closest<HTMLElement>("[data-limit]")
        : null;
    if (chip) {
      exportInput("limit").value = chip.dataset["limit"]!;
      syncExportForm();
      return;
    }
    const factor =
      event.target instanceof Element
        ? event.target.closest<HTMLElement>("[data-scale]")
        : null;
    if (!factor) return;
    exportInput("scale").value = factor.dataset["scale"]!;
    syncExportForm();
  });
  exportForm.addEventListener("submit", async (event) => {
    event.preventDefault();
    if (!doc) return;
    const submitter = (event as SubmitEvent).submitter;
    const button = submitter instanceof HTMLButtonElement ? submitter : null;
    if (button?.value === "cancel") {
      exportDialog.close();
      return;
    }
    const scaling = exportScaling();
    if (!scaling) return;
    if (button) button.disabled = true;
    try {
      if (button?.value === "copy") {
        await exporter.copyImage(doc, assets, cache, scaling);
        notify("画像をクリップボードにコピーしました。");
      } else {
        const limit = exportLimit();
        const note = exportForm.querySelector<HTMLElement>("#export-note")!;
        if (limit) note.textContent = "圧縮しています…";
        else if (scaling.factor !== 1) note.textContent = "拡大しています…";
        // 表示を書き換えてから、時間のかかる拡大を始める
        await new Promise((resolve) => requestAnimationFrame(resolve));
        const result = await exporter.exportFile(
          doc,
          assets,
          cache,
          exportFormat(),
          exportQuality(),
          limit,
          scaling,
        );
        const packed = result.compressed;
        if (result.actual !== result.requested)
          notify(
            "このブラウザは WebP に対応していないため、PNG で書き出しました。",
          );
        else if (packed) {
          const detail = `${formatBytes(result.size)}（画質 ${Math.round(packed.quality * 100)}%${
            packed.shrunk ? `、${packed.width} × ${packed.height} に縮小` : ""
          }）`;
          notify(
            packed.fitted
              ? `${detail}で書き出しました。`
              : `上限に収まりませんでした。一番小さくした ${detail}で書き出しました。`,
            !packed.fitted,
          );
        } else if (scaling.factor !== 1)
          notify(
            `${result.width} × ${result.height} px、${formatBytes(result.size)}で書き出しました。`,
          );
        else notify(`${formatBytes(result.size)}で書き出しました。`);
      }
      exportDialog.close();
    } catch {
      notify(
        button?.value === "copy"
          ? "クリップボードにコピーできませんでした。"
          : scaling.factor !== 1
            ? "書き出せませんでした。拡大後の画像が大きすぎて、このブラウザでは作れない可能性があります。"
            : "書き出せませんでした。",
        true,
      );
    } finally {
      syncExportForm();
    }
  });

  const showExport = () => {
    if (!doc) return;
    syncExportForm();
    exportDialog.showModal();
  };

  // ---- 新規作成 ----
  const syncNewForm = () => {
    const data = new FormData(newForm);
    const preset = String(data.get("preset") ?? "");
    const custom = newForm.querySelector<HTMLElement>("#new-custom")!;
    custom.hidden = preset !== "custom";
  };
  newForm.addEventListener("input", syncNewForm);
  newForm.addEventListener("submit", (event) => {
    event.preventDefault();
    const submitter = (event as SubmitEvent).submitter;
    if (
      submitter instanceof HTMLButtonElement &&
      submitter.value === "cancel"
    ) {
      newDialog.close();
      return;
    }
    const data = new FormData(newForm);
    const preset = String(data.get("preset") ?? "1920x1080");
    const [w, h] =
      preset === "custom"
        ? [Number(data.get("width")), Number(data.get("height"))]
        : preset.split("x").map(Number);
    if (
      !w ||
      !h ||
      !Number.isFinite(w) ||
      !Number.isFinite(h) ||
      w < 1 ||
      h < 1
    )
      return;
    const size = model.fitSize(Math.round(w), Math.round(h));
    const background = String(data.get("background") ?? "white");
    newDialog.close();
    startDoc(
      {
        name: "無題",
        width: size.width,
        height: size.height,
        background:
          background === "transparent"
            ? null
            : background === "black"
              ? "#000000"
              : "#ffffff",
        layers: [],
      },
      null,
    );
    if (size.scaled)
      notify("大きすぎるので、扱える大きさまで縮めました。", true);
  });

  const showNew = () => {
    if (!confirmDiscard()) return;
    syncNewForm();
    newDialog.showModal();
  };

  // ---- レイヤーの並べ替え・複製・削除 ----
  /** 同じフレームの中（またはフレームの外どうし）で、1 つ上・下に動かす（中身ごと） */
  const moveLayer = (direction: 1 | -1) => {
    const layer = selected();
    if (!doc || !layer) return;
    const siblings = doc.layers.filter((l) => l.parent === layer.parent);
    const target = siblings[siblings.indexOf(layer) + direction];
    if (!target) return;
    moveSubtree(
      layer,
      target,
      direction === 1 ? "after" : "before",
      layer.parent,
    );
    commit();
    requestDraw();
  };

  const duplicate = () => {
    const layer = selected();
    if (!doc || !layer) return;
    const copies = model.duplicateSubtree(model.subtree(doc.layers, layer));
    const index = model.subtreeEnd(doc.layers, doc.layers.indexOf(layer));
    doc.layers.splice(index, 0, ...copies);
    selectedId = copies[0]!.id;
    commit();
    syncPanel();
    requestDraw();
  };

  /** 選んでいるレイヤーをフレームで囲む（中身に合わせる横並びのフレーム。余白で背景が付く） */
  const wrapInFrame = () => {
    const layer = selected();
    if (!doc || !layer) return;
    const wrapper = model.createFrame(doc);
    const unit = wrapper.box.padding.top;
    wrapper.parent = layer.parent;
    wrapper.layout.hug = true;
    wrapper.x = layer.x - unit;
    wrapper.y = layer.y - unit;
    wrapper.width = layer.width + unit * 2;
    wrapper.height = layer.height + unit * 2;
    const index = doc.layers.indexOf(layer);
    doc.layers.splice(index, 0, wrapper);
    layer.parent = wrapper.id;
    selectedId = wrapper.id;
    commit();
    syncPanel();
    requestDraw();
    notify(
      "フレームで囲みました。余白・背景・並べ方は右の設定で変えられます。",
    );
  };

  /** フレームから出す（親のフレームのすぐ上に置く。位置はそのまま） */
  const unwrapFromFrame = () => {
    const layer = selected();
    if (!doc || !layer) return;
    const parent = model.parentOf(doc.layers, layer);
    if (!parent) return;
    moveSubtree(layer, parent, "after", parent.parent);
    commit();
    syncPanel();
    requestDraw();
  };

  const remove = () => {
    const layer = selected();
    if (!doc || !layer) return;
    const index = doc.layers.indexOf(layer);
    // フレームは中身ごと消す
    doc.layers.splice(index, model.subtreeEnd(doc.layers, index) - index);
    selectedId =
      layer.parent ??
      doc.layers[Math.min(index, doc.layers.length - 1)]?.id ??
      null;
    cache.prune(doc);
    commit();
    syncPanel();
    requestDraw();
  };

  /** 図形をキャンバスに合わせる。keepRatio が true なら縦横比を保ってキャンバスに収め、中央に置く */
  const fitToCanvas = (keepRatio: boolean) => {
    const layer = selected();
    if (!doc || !layer || layer.type === "image" || layer.type === "text")
      return;
    if (layer.type === "frame") layer.layout.hug = false;
    if (keepRatio) {
      const scale = Math.min(
        doc.width / layer.width,
        doc.height / layer.height,
      );
      layer.width = Math.max(1, Math.round(layer.width * scale));
      layer.height = Math.max(1, Math.round(layer.height * scale));
      layer.x = Math.round((doc.width - layer.width) / 2);
      layer.y = Math.round((doc.height - layer.height) / 2);
    } else {
      layer.x = 0;
      layer.y = 0;
      layer.width = doc.width;
      layer.height = doc.height;
    }
    commit();
    syncGeometry();
    requestDraw();
  };

  const nudge = (dx: number, dy: number) => {
    const layer = selected();
    if (!layer) return;
    shiftSubtree(layer, dx, dy);
    syncGeometry();
    requestDraw();
  };

  // ---- ボタン ----
  const actions: Record<string, () => void> = {
    new: showNew,
    open: () => void open(),
    save: () => void save(),
    export: showExport,
    "add-image": () => void addImage(),
    "add-text": addText,
    "add-rect": () => doc && addLayer(model.createShape(doc, "rect")),
    "add-ellipse": () => doc && addLayer(model.createShape(doc, "ellipse")),
    "add-frame": () => doc && addLayer(model.createFrame(doc)),
    undo,
    redo,
    snap: () => {
      snapEnabled = !snapEnabled;
      snapButton.setAttribute("aria-pressed", String(snapEnabled));
    },
    "zoom-in": () => zoomBy(ZOOM_BUTTON),
    "zoom-out": () => zoomBy(1 / ZOOM_BUTTON),
    "zoom-fit": () => {
      fitCamera();
      requestDraw();
    },
    "layer-up": () => moveLayer(1),
    "layer-down": () => moveLayer(-1),
    "layer-duplicate": duplicate,
    "layer-delete": remove,
    "layer-wrap": wrapInFrame,
    "layer-unwrap": unwrapFromFrame,
    "fit-fill": () => fitToCanvas(false),
    "fit-contain": () => fitToCanvas(true),
    "pick-font": () => void pickFont(),
    crop: startCrop,
    "crop-apply": () => void applyCrop(),
    "crop-cancel": cancelCrop,
    "text-done": finishEditing,
    "to-path": () => void convertToPath(),
    "warp-edit": () => toggleWarp(),
    "reset-warp": resetWarp,
  };

  root.addEventListener("click", (event) => {
    const target =
      event.target instanceof Element
        ? event.target.closest<HTMLButtonElement>("button[data-action]")
        : null;
    if (!target || target.disabled) return;
    actions[target.dataset["action"]!]?.();
  });

  // ---- 色の 16 進数コード ----
  // 色の欄の隣の入力欄。コードを打つと色の欄に入れ、色の欄で選んだのと同じ扱いにする
  const valueOf = Object.getOwnPropertyDescriptor(
    HTMLInputElement.prototype,
    "value",
  )!;
  const disabledOf = Object.getOwnPropertyDescriptor(
    HTMLInputElement.prototype,
    "disabled",
  )!;
  for (const hex of root.querySelectorAll<HTMLInputElement>("[data-hex]")) {
    const swatch = hex.previousElementSibling;
    if (!(swatch instanceof HTMLInputElement)) continue;
    const current = () => valueOf.get!.call(swatch) as string;
    /** 入力中に色を変えたか（離れるときに確定して、履歴に積む） */
    let applied = false;
    const show = () => {
      hex.value = current();
      hex.setAttribute("aria-invalid", "false");
    };
    // プログラムから色の欄に値を入れたとき・使えなくしたときも、コードの欄を合わせる
    Object.defineProperty(swatch, "value", {
      configurable: true,
      get: current,
      set: (value: string) => {
        valueOf.set!.call(swatch, value);
        if (document.activeElement !== hex) show();
      },
    });
    Object.defineProperty(swatch, "disabled", {
      configurable: true,
      get: () => disabledOf.get!.call(swatch) as boolean,
      set: (value: boolean) => {
        disabledOf.set!.call(swatch, value);
        hex.disabled = value;
      },
    });
    swatch.addEventListener("input", () => {
      if (document.activeElement !== hex) show();
    });
    hex.addEventListener("input", (event) => {
      // フォームには、色の欄からの入力として届ける
      event.stopPropagation();
      const value = color.parseHex(hex.value);
      hex.setAttribute("aria-invalid", String(value === null));
      if (value === null || value === current()) return;
      valueOf.set!.call(swatch, value);
      applied = true;
      swatch.dispatchEvent(new Event("input", { bubbles: true }));
    });
    hex.addEventListener("change", (event) => {
      event.stopPropagation();
      // 読めないコードのまま離れたら、いまの色（最後に読めたコードの色）の表示に戻す
      show();
      // 打っている途中で読めたコード（#1234 の途中の #123 など）で色が変わっていれば、その色で確定する
      if (!applied) return;
      applied = false;
      swatch.dispatchEvent(new Event("change", { bubbles: true }));
    });
    hex.addEventListener("keydown", (event) => {
      if (event.key === "Enter") {
        event.preventDefault();
        hex.blur();
      }
    });
    hex.addEventListener("focus", () => hex.select());
    show();
  }

  // ---- キーボード ----
  const releaseSpace = () => {
    if (!spaceDown) return;
    spaceDown = false;
    if (!drag) stage.style.cursor = "default";
  };
  document.addEventListener(
    "keydown",
    (event) => {
      if (newDialog.open || exportDialog.open || fontDialog.open) return;
      const mod = event.ctrlKey || event.metaKey;
      const key = event.key.toLowerCase();
      // スペースキーを押している間は、ドラッグで視点を動かす。
      // 文字の入力中と、キャンバスの外のボタンなどを操作しているときは、ふつうのスペースとして扱う
      if (
        event.code === "Space" &&
        doc &&
        !mod &&
        !isEditable(event.target) &&
        (spaceDown || stageHover || event.target === stage)
      ) {
        event.preventDefault();
        if (!spaceDown) {
          spaceDown = true;
          if (!drag) stage.style.cursor = "grab";
        }
        return;
      }
      if (mod && key === "s") {
        event.preventDefault();
        void save(event.shiftKey);
        return;
      }
      if (mod && key === "o") {
        event.preventDefault();
        void open();
        return;
      }
      if (mod && key === "e" && doc) {
        event.preventDefault();
        showExport();
        return;
      }
      // トリミング中は Enter で切り抜き、Esc でやめる（比率の選択肢にフォーカスがあっても効かせる）
      if (
        crop &&
        !mod &&
        (key === "enter" || key === "escape") &&
        !(
          event.target instanceof HTMLInputElement &&
          !["radio", "checkbox"].includes(event.target.type)
        )
      ) {
        event.preventDefault();
        if (key === "enter") void applyCrop();
        else cancelCrop();
        return;
      }
      // 4 隅を動かしているときは、Enter・Esc で終わる
      if (
        isWarping() &&
        !mod &&
        (key === "enter" || key === "escape") &&
        !(
          event.target instanceof HTMLInputElement &&
          event.target.type !== "radio"
        )
      ) {
        event.preventDefault();
        toggleWarp(false);
        return;
      }
      if (isEditable(event.target)) return;
      // トリミング中は、ほかのキーでレイヤーを動かしたり消したりしない
      if (crop && !mod) return;
      if (mod && key === "z") {
        event.preventDefault();
        if (event.shiftKey) redo();
        else undo();
        return;
      }
      if (mod && key === "y") {
        event.preventDefault();
        redo();
        return;
      }
      if (mod && key === "d" && selected()) {
        event.preventDefault();
        duplicate();
        return;
      }
      const current = selected();
      if (!current) return;
      if (key === "enter" && current.type === "text") {
        event.preventDefault();
        startEditing(current);
        return;
      }
      if (key === "delete" || key === "backspace") {
        event.preventDefault();
        remove();
      } else if (key === "escape") {
        select(null);
      } else if (key.startsWith("arrow")) {
        event.preventDefault();
        const step = event.shiftKey ? 10 : 1;
        nudge(
          key === "arrowleft" ? -step : key === "arrowright" ? step : 0,
          key === "arrowup" ? -step : key === "arrowdown" ? step : 0,
        );
      }
    },
    { signal },
  );
  // 矢印キーでの移動は、キーを離したところで履歴に積む
  document.addEventListener(
    "keyup",
    (event) => {
      if (event.key.startsWith("Arrow") && !isEditable(event.target)) commit();
      if (event.code === "Space" && spaceDown) {
        // フォーカスのあるボタンが、スペースを離したときに押されないようにする
        event.preventDefault();
        releaseSpace();
      }
    },
    { signal },
  );
  // 別のウィンドウに切り替えたときは、キーを離したことが届かない
  window.addEventListener("blur", () => releaseSpace(), { signal });

  // ---- ドロップと貼り付け ----
  stage.addEventListener("dragover", (event) => {
    if (event.dataTransfer?.types.includes("Files")) {
      event.preventDefault();
      stage.classList.add("stage--drop");
    }
  });
  stage.addEventListener("dragleave", () =>
    stage.classList.remove("stage--drop"),
  );
  stage.addEventListener("drop", (event) => {
    event.preventDefault();
    stage.classList.remove("stage--drop");
    const file = event.dataTransfer?.files[0];
    if (!file) return;
    if (project.isProjectFile(file)) {
      if (confirmDiscard()) void openProject(file, null);
    } else {
      void openImageFile(file, project.baseName(file.name), !doc);
    }
  });
  document.addEventListener(
    "paste",
    (event) => {
      if (isEditable(event.target)) return;
      const file = [...(event.clipboardData?.files ?? [])].find(
        (f) =>
          project.isImageFile(f) ||
          importer.extensions.some((extension) =>
            f.name.toLowerCase().endsWith(extension),
          ),
      );
      if (!file) return;
      event.preventDefault();
      void openImageFile(file, "貼り付けた画像", !doc);
    },
    { signal },
  );

  // ページを離れる直前に、入力途中の文字も含めて一時保存する
  window.addEventListener(
    "pagehide",
    () => {
      if (!doc) return;
      clearTimeout(commitTimer);
      commit();
      saveDraft();
    },
    { signal },
  );

  /** 再読み込みの前に編集していた作品を開き直す */
  const restoreDraft = async () => {
    const saved = await draft.load();
    // 読み込みを待つ間に、別の作品を開いていたら上書きしない
    if (!saved || doc || signal.aborted) return;
    try {
      const loaded = await project.fromJson(saved.doc, saved.assets);
      if (doc || signal.aborted) return;
      for (const [id, asset] of loaded.assets) assets.set(id, asset);
      startDoc(loaded.doc, saved.handle as project.FileHandle | null);
      // 作品ファイルに保存していなかった変更は、保存していないものとして扱う
      if (saved.dirty) savedIndex = -1;
      notify("再読み込みする前の編集内容を復元しました。");
    } catch {
      // 復元できなければ、空の状態から始める
    }
  };
  void restoreDraft();
  void draft.purge();

  // ---- 保存していない変更の確認 ----
  window.addEventListener(
    "beforeunload",
    (event) => {
      if (!isDirty()) return;
      event.preventDefault();
    },
    { signal },
  );
  // ClientRouter での遷移はページ全体の読み込みに切り替えて、上の確認を出す
  document.addEventListener(
    "astro:before-preparation",
    (event) => {
      if (isDirty()) event.preventDefault();
    },
    { signal },
  );

  window.addEventListener(
    "resize",
    () => {
      refit();
      requestDraw();
    },
    { signal },
  );

  refreshAll();
};
