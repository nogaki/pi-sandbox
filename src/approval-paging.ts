export interface ApprovalPage<T> {
  items: T[];
  page: number;
  pageCount: number;
}

const graphemes = new Intl.Segmenter("en", { granularity: "grapheme" });

/** Split text into pages of at most `pageSize` graphemes, in order. */
export function paginateText(text: string, pageSize: number): string[] {
  const size = Math.max(1, Math.floor(pageSize));
  const units = Array.from(graphemes.segment(text), ({ segment }) => segment);
  const pages: string[] = [];
  for (let index = 0; index < units.length; index += size) {
    pages.push(units.slice(index, index + size).join(""));
  }
  return pages;
}

/** Return one zero-based page, clamped to the available range, without mutating `items`. */
export function paginateApprovals<T>(
  items: readonly T[],
  page: number,
  pageSize: number,
): ApprovalPage<T> {
  const size = Math.max(1, Math.floor(pageSize));
  const pageCount = Math.max(1, Math.ceil(items.length / size));
  const requested = Number.isFinite(page) ? Math.trunc(page) : 0;
  const current = Math.min(Math.max(requested, 0), pageCount - 1);
  return {
    items: items.slice(current * size, (current + 1) * size),
    page: current,
    pageCount,
  };
}
