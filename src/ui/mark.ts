// The Dias compass star at 11 pixels: four long points, four short diagonal
// ones. A terminal cell is twice as tall as it is wide, so two pixel rows share
// one line through the half blocks, which keeps the pixels square. Only the
// foreground is coloured: the star sits on whatever background the terminal has.
const PIXELS = [
  ".....#.....",
  ".....#.....",
  "..#.###.#..",
  "...#####...",
  "..#######..",
  "###########",
  "..#######..",
  "...#####...",
  "..#.###.#..",
  ".....#.....",
  ".....#.....",
] as const;

export const MARK_WIDTH = PIXELS[0].length;

/** The mark as terminal lines, unstyled, each `MARK_WIDTH` columns wide. */
export function markLines(): string[] {
  const lines: string[] = [];
  for (let row = 0; row < PIXELS.length; row += 2) {
    const top = PIXELS[row] ?? "";
    const bottom = PIXELS[row + 1] ?? "";
    let line = "";
    for (let col = 0; col < MARK_WIDTH; col += 1) {
      const up = top[col] === "#";
      const down = bottom[col] === "#";
      line += up && down ? "█" : up ? "▀" : down ? "▄" : " ";
    }
    lines.push(line);
  }
  return lines;
}
