const wordsPerMinute = 200;
const halves = 2;

/**
 * Estimate the remaining reading time from the visible scalar, including a
 * partially visible word. Word ends are precomputed for the exact body in Rust.
 * @param words - Sorted, exclusive scalar word-end offsets.
 * @param anchor - First scalar on the visible top line.
 * @returns A deliberately rounded estimate with its fixed reading-speed assumption.
 */
export function readingTime(words: Uint32Array, anchor: number) {
  if (!words.length) return "Estimated time from here: No words to estimate";
  let low = 0;
  let high = words.length;
  while (low < high) {
    const middle = Math.floor((low + high) / halves);
    if ((words[middle] ?? 0) <= anchor) low = middle + 1;
    else high = middle;
  }
  const remaining = words.length - low;
  const minutes = remaining / wordsPerMinute;
  const duration =
    minutes > 0 && minutes < 1
      ? "under 1 min"
      : `${String(Math.ceil(minutes))} min`;
  return `Estimated time from here: ${duration} (${String(wordsPerMinute)} words/min)`;
}
