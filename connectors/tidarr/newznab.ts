// Reading Tidarr's search answer (its Newznab indexer, the only search Tidarr has) and picking the album a
// release group means. Pure functions; index.ts makes the calls.

export type Quality = "high" | "lossless" | "hiRes";
/** Worst first. Tidarr's "low" (96 kbps) is never offered. */
export const QUALITIES: Quality[] = ["high", "lossless", "hiRes"];

export type TidalAlbum = {
  sourceId: string;
  title: string;
  artist: string;
  year: number | null;
  trackCount: number;
  /** Best last. */
  qualities: Quality[];
  explicit: boolean;
};

/** Tidarr's Newznab quality names → ours. */
const FROM_NEWZNAB: Record<string, Quality> = { hires_lossless: "hiRes", lossless: "lossless", high: "high" };

const ENTITIES: Record<string, string> = { amp: "&", lt: "<", gt: ">", quot: '"', apos: "'" };
const unxml = (s: string) =>
  s.replace(/&(?:#x([0-9a-f]+)|#(\d+)|(amp|lt|gt|quot|apos));/gi, (all, hex?: string, dec?: string, name?: string) => {
    if (name) return ENTITIES[name] ?? all;
    const cp = hex ? Number.parseInt(hex, 16) : Number(dec);
    return cp <= 0x10ffff ? String.fromCodePoint(cp) : all;
  });

/** Letters and digits of any script, accents and case folded; a name made only of symbols ("!!!") is kept. */
export const norm = (s: string) => {
  const folded = s.normalize("NFKD").replace(/\p{M}/gu, "").toLowerCase();
  return folded.replace(/[^\p{L}\p{N}]+/gu, "") || folded.trim();
};

/** Tidarr's Newznab RSS → one entry per Tidal album, qualities merged, best last. */
export function parseNewznab(body: string): TidalAlbum[] {
  const byId = new Map<string, TidalAlbum>();
  for (const [, raw = ""] of body.matchAll(/<item>([\s\S]*?)<\/item>/g)) {
    const guid = /<guid[^>]*>\s*(\d+)-([a-z_]+)\s*<\/guid>/.exec(raw);
    const quality = guid?.[2] ? FROM_NEWZNAB[guid[2]] : undefined;
    if (!guid?.[1] || !quality) continue;
    const attr = (name: string) => {
      const m = new RegExp(`<newznab:attr name="${name}" value="([^"]*)"`).exec(raw);
      return m?.[1] === undefined ? null : unxml(m[1]);
    };
    const title = /<title>([\s\S]*?)<\/title>/.exec(raw)?.[1] ?? "";
    const known = byId.get(guid[1]);
    if (known) {
      if (!known.qualities.includes(quality)) known.qualities.push(quality);
      continue;
    }
    const year = Number(attr("year"));
    byId.set(guid[1], {
      sourceId: guid[1],
      title: attr("album") ?? "",
      artist: attr("artist") ?? "",
      year: Number.isInteger(year) && year > 0 ? year : null,
      trackCount: Number(attr("tracks")) || 0,
      qualities: [quality],
      explicit: unxml(title).includes("[EXPLICIT]"),
    });
  }
  const list = [...byId.values()];
  for (const o of list) o.qualities.sort((a, b) => QUALITIES.indexOf(a) - QUALITIES.indexOf(b));
  return list;
}

/**
 * The album a release group means: same artist and same title (both required), the same year breaking ties, the
 * first in Tidal's order otherwise. Never a different title or artist: an unrelated album is worse than none.
 */
export function recommend(
  want: { artist: string; title: string; year: number | null },
  albums: TidalAlbum[],
): TidalAlbum | null {
  const title = norm(want.title);
  const artist = norm(want.artist);
  let best: TidalAlbum | null = null;
  let top = 0;
  for (const o of albums) {
    if (!title || norm(o.title) !== title || !artist || norm(o.artist) !== artist) continue;
    const score = 1 + (want.year && o.year === want.year ? 1 : 0);
    if (score > top) [best, top] = [o, score];
  }
  return best;
}

/** The wanted quality, or the best below it when Tidal has nothing that good, else the worst there is. */
export function qualityFor(album: TidalAlbum, want: Quality): Quality {
  const fits = album.qualities.filter((q) => QUALITIES.indexOf(q) <= QUALITIES.indexOf(want));
  return fits.at(-1) ?? album.qualities[0] ?? want;
}
