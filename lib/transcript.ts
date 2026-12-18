// Speech recognition delivers a sentence as several final fragments. For the
// operator page they are joined into one line until a pause or the end of a
// sentence, so sentences are not split mid-phrase.

export interface Fragment {
  t: number;
  text: string;
}

/** A pause longer than this starts a new line. */
export const LINE_PAUSE_MS = 1_500;

const ENDS_SENTENCE = /[.!?…]["»“”')\]]*\s*$/;

/** Join consecutive fragments into lines: a new line after sentence-ending punctuation or a pause > pauseMs. */
export function mergeFragments(fragments: Fragment[], pauseMs = LINE_PAUSE_MS): Fragment[] {
  const lines: Fragment[] = [];
  let lastT = -Infinity;
  for (const f of fragments) {
    const text = f.text.trim();
    if (!text) continue;
    const prev = lines[lines.length - 1];
    if (prev && !ENDS_SENTENCE.test(prev.text) && f.t - lastT <= pauseMs) {
      prev.text = `${prev.text} ${text}`;
    } else {
      lines.push({ t: f.t, text });
    }
    lastT = f.t;
  }
  return lines;
}
