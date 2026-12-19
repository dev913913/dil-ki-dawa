import { guard } from "./_lib/guard.js";
import { decodeEntities, pickBest } from "./_lib/match.js";
import { LIMITS, clean } from "./_lib/song.js";

const VIDEO_ID = /^[A-Za-z0-9_-]{11}$/;
const BROWSER_HEADERS = {
  "User-Agent":
    "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/124.0 Safari/537.36",
  "Accept-Language": "en-US,en;q=0.9",
  // Skips YouTube's cookie-consent interstitial that breaks scraping from the EU.
  Cookie: "CONSENT=YES+1; SOCS=CAI",
};

// oEmbed answers 200 only for videos that exist AND allow embedding, and it tells us the title.
/** Returns { id, title, channel } if the video exists and allows embedding, else null. */
async function readOembed(videoId) {
  try {
    const url = `https://www.youtube.com/oembed?url=${encodeURIComponent(
      `https://www.youtube.com/watch?v=${videoId}`
    )}&format=json`;
    const res = await fetch(url, { headers: BROWSER_HEADERS, signal: AbortSignal.timeout(2500) });
    if (!res.ok) return null;
    const data = await res.json();
    return { id: videoId, title: clean(String(data?.title || ""), 200), channel: clean(String(data?.author_name || ""), 100) };
  } catch {
    return null;
  }
}

// Preferred: official API (set YOUTUBE_API_KEY). Reliable and respects "embeddable".
/** Official YouTube Data API search; returns candidates { id, title, channel }, throws on HTTP errors. */
async function searchWithApi(query) {
  const params = new URLSearchParams({
    part: "snippet",
    type: "video",
    videoEmbeddable: "true",
    videoSyndicated: "true",
    maxResults: "10",
    q: query,
  });
  const res = await fetch(`https://www.googleapis.com/youtube/v3/search?${params}`, {
    headers: { "x-goog-api-key": process.env.YOUTUBE_API_KEY },
    signal: AbortSignal.timeout(4000),
  });
  if (!res.ok) throw new Error(`youtube api HTTP ${res.status}`);
  const data = await res.json();
  return (data?.items || [])
    .map((i) => ({
      id: i?.id?.videoId,
      title: clean(decodeEntities(i?.snippet?.title), 200),
      channel: clean(decodeEntities(i?.snippet?.channelTitle), 100),
    }))
    .filter((c) => VIDEO_ID.test(c.id || ""));
}

// Fallback: read the public search page. Fragile by nature, so it is time-boxed.
/** Fallback: reads the public results page and returns embeddable candidates, best-ranked first. */
async function searchByScraping(query) {
  const res = await fetch(
    `https://www.youtube.com/results?search_query=${encodeURIComponent(query)}`,
    { headers: BROWSER_HEADERS, signal: AbortSignal.timeout(4000) }
  );
  if (!res.ok) throw new Error(`youtube search HTTP ${res.status}`);
  const html = await res.text();

  const ids = [];
  for (const m of html.matchAll(/"videoId":"([A-Za-z0-9_-]{11})"/g)) {
    if (!ids.includes(m[1])) ids.push(m[1]);
    if (ids.length >= 8) break;
  }

  // Check all candidates at once; keep the ones that work, in ranking order.
  const found = await Promise.all(ids.map((id) => readOembed(id)));
  return found.filter(Boolean);
}

/**
 * GET /api/video?q=...&t=SONG&s=SINGER&f=FILM   (t, s and f are optional)
 * Returns { videoId, title } (videoId is null when no video matches the song).
 * When `t` (the song name) is given, a video is only returned if its title really matches it,
 * so the player never shows a different song from the one on the page.
 */
export default async function handler(req, res) {
  if (!guard(req, res, { method: "GET", name: "video", limit: 60, windowMs: 60_000 })) return;

  const one = (v) => (Array.isArray(v) ? v[0] : v);
  const query = clean(one(req.query?.q), LIMITS.query);
  if (!query) {
    res.setHeader("Cache-Control", "no-store");
    return res.status(400).json({ error: "Missing search text.", code: "bad_input" });
  }
  const song = clean(one(req.query?.t), 120);
  const wanted = song
    ? { song, singer: clean(one(req.query?.s), 100), film: clean(one(req.query?.f), 100) }
    : null;

  let candidates = [];
  try {
    if (process.env.YOUTUBE_API_KEY) {
      try {
        candidates = await searchWithApi(query);
      } catch (err) {
        console.error(`video: ${err?.message || err}`);
      }
    }
    if (!candidates.length) candidates = await searchByScraping(query);
  } catch (err) {
    console.error(`video: ${err?.message || err}`);
  }

  const pick = pickBest(candidates, wanted);
  const videoId = pick ? pick.id : null;

  // Cache good answers at the CDN so repeat searches cost nothing.
  res.setHeader(
    "Cache-Control",
    videoId
      ? "public, s-maxage=86400, stale-while-revalidate=604800"
      : "public, s-maxage=60"
  );
  return res.status(200).json({ videoId, title: pick ? pick.title : "" });
}
