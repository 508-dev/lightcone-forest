// Parse the HTML of news.ycombinator.com/front?day=… into story IDs and ranks.
//
// The page lists one story per `<tr class="athing" id="<id>">` row, with the
// rank in a `<span class="rank">N.</span>` inside the row. Ranks fall back to
// the row's position if the rank span is missing.

export interface FrontPageStory {
  id: string;
  rank: number;
}

// `athing` may be one of several classes, e.g. `class="athing submission"`.
const ATHING_RE = /<tr\b[^>]*\bclass=["']athing\b[^>]*\bid=["'](\d+)["']/g;
const RANK_RE = /<span\s+class=["']rank["'][^>]*>\s*(\d+)\s*\.?\s*<\/span>/;

export function parseFrontPage(html: string): FrontPageStory[] {
  // String.split with a capturing regex interleaves the captured ids:
  //   [before, id1, body1, id2, body2, …]
  const parts = html.split(ATHING_RE);
  const stories: FrontPageStory[] = [];
  for (let i = 1; i < parts.length; i += 2) {
    const id = parts[i]!;
    const body = parts[i + 1] ?? '';
    const rankMatch = RANK_RE.exec(body);
    const rank = rankMatch ? Number(rankMatch[1]) : NaN;
    stories.push({
      id,
      rank: Number.isFinite(rank) ? rank : stories.length + 1,
    });
  }
  return stories;
}
