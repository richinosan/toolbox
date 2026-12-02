// 色の 16 進数コード（#RRGGBB）の読み取り。

/**
 * 入力された文字を #rrggbb にそろえる。読めなければ null。
 * 「#」は無くてもよく、3 桁（#f80 → #ff8800）も受け付ける。前後の空白と大文字・小文字は気にしない
 */
export const parseHex = (input: string) => {
  const match = /^#?([0-9a-f]{3}|[0-9a-f]{6})$/i.exec(input.trim());
  if (!match) return null;
  const digits = match[1]!.toLowerCase();
  return `#${digits.length === 3 ? digits.replace(/./g, "$&$&") : digits}`;
};
