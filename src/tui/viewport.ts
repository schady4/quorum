// Which slice of the message list is on screen, given a viewport height (in
// rows) and how far the reader has scrolled up from the bottom. Pure, so the
// scroll math is unit-tested without a terminal. Newest messages sit at the
// bottom; offset 0 pins the view there (auto-scroll).

export interface Window {
  /** First visible index (inclusive). */
  start: number;
  /** One past the last visible index. */
  end: number;
  /** Messages hidden above the viewport (scroll up to see them). */
  hiddenAbove: number;
  /** Messages hidden below the viewport (scroll down / newer). */
  hiddenBelow: number;
}

/** Keep a scroll offset within [0, total - rows]. */
export function clampOffset(total: number, rows: number, offset: number): number {
  const maxOffset = Math.max(0, total - Math.max(1, rows));
  return Math.min(Math.max(0, offset), maxOffset);
}

/** Rows a message takes once words wrap at `cols`. */
export function wrappedRows(text: string, cols: number): number {
  let rows = 0;
  for (const line of text.split("\n")) {
    let used = 0;
    rows++;
    for (const word of line.split(/(?<= )/)) {
      const w = word.trimEnd().length;
      if (used > 0 && used + w > cols) { rows++; used = 0; }
      if (w > cols) { rows += Math.ceil(w / cols) - 1; used = w % cols || cols; }
      else used += word.length;
    }
  }
  return rows;
}

/** The same, for messages of different heights (`heights[i]` rows each), such as a
 *  picture or a long message. Always shows at least one. */
export function windowForHeights(heights: number[], rows: number, offset: number): Window {
  const total = heights.length;
  let end = total - Math.min(Math.max(0, offset), Math.max(0, total - 1));
  let start = end;
  let used = 0;
  while (start > 0 && (start === end || used + heights[start - 1] <= rows)) used += heights[--start];
  if (start === 0) while (end < total && used + heights[end] <= rows) used += heights[end++];
  return { start, end, hiddenAbove: start, hiddenBelow: total - end };
}

/** The visible window for `total` messages in `rows` lines at scroll `offset`. */
export function windowFor(total: number, rows: number, offset: number): Window {
  const r = Math.max(1, rows);
  const off = clampOffset(total, r, offset);
  const end = Math.max(0, total - off);
  const start = Math.max(0, end - r);
  return { start, end, hiddenAbove: start, hiddenBelow: total - end };
}
