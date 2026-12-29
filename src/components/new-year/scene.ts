export type Phase = "cruise" | "final" | "year";

/** What the numerals show right now. Each group is laid out as one block. */
export type Scene = { phase: Phase; groups: string[] };

export type Slot = { x: number; y: number; height: number; glyph: number; tone: number };
export type GroupBox = { x: number; y: number; height: number };

const ADVANCE = 0.72;
const GROUP_GAP = 0.34;
const LABEL_SPACE = 0.13;

/**
 * Places every digit in world units: y runs -1..1 bottom to top and x runs
 * -aspect..aspect. The GPU numerals, DOM labels and fallback all share this.
 */
export function layoutScene({ phase, groups }: Scene, aspect: number): { slots: Slot[]; boxes: GroupBox[] } {
  const wide = aspect >= 0.95;
  const rows =
    phase === "year" && !wide
      ? [["20"], ["27"]]
      : phase !== "cruise" || wide
        ? [groups]
      : groups.length === 4
        ? [groups.slice(0, 2), groups.slice(2)]
        : groups.map((group) => [group]);
  const rowWidth = (row: string[]) => row.join("").length * ADVANCE + (row.length - 1) * GROUP_GAP;
  const widest = Math.max(...rows.map(rowWidth));
  const fit = (1.82 * aspect) / widest;
  const tallest = phase === "cruise" ? 1.12 / rows.length - (rows.length > 1 ? LABEL_SPACE : 0) : phase === "final" ? 1.2 : 0.95 / rows.length ** 0.7;
  const height = Math.min(fit, tallest);
  const pitch = phase === "year" ? height * 1.1 : height + LABEL_SPACE + 0.04;

  const slots: Slot[] = [];
  const boxes: GroupBox[] = [];
  rows.forEach((row, rowIndex) => {
    const y = ((rows.length - 1) / 2 - rowIndex) * pitch + 0.02;
    let x = (-rowWidth(row) * height) / 2;
    for (const group of row) {
      const width = group.length * ADVANCE * height;
      const groupTone = phase === "final" ? Number(group) : 4 - groups.length + boxes.length;
      boxes.push({ x: x + width / 2, y, height });
      for (const digit of group) {
        const tone = phase === "year" ? slots.length : groupTone;
        slots.push({ x: x + (ADVANCE * height) / 2, y, height, glyph: Number(digit), tone });
        x += ADVANCE * height;
      }
      x += GROUP_GAP * height;
    }
  });

  return { slots, boxes };
}
