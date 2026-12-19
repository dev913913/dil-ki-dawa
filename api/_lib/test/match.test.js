import test from "node:test";
import assert from "node:assert/strict";
import { titleMatches, pickBest, decodeEntities } from "../api/_lib/match.js";
import handler from "../api/video.js";

test("rejects a different song by the same singer (the real mismatch seen on launch day)", () => {
  assert.equal(titleMatches("Bullan Da Chann", "Chan Vekhya - Harnoor (Lyrics)"), false);
});

test("accepts the right song, with extra words and different spellings", () => {
  assert.ok(titleMatches("Chan Vekhya", "Chan Vekhya - Harnoor (Lyrics)"));
  assert.ok(titleMatches("Bullan Da Chann", "Bullan Da Chan | Official Video"));
  assert.ok(titleMatches("Kesariya", "Kesariya (Full Video) - Brahmastra | Arijit Singh"));
  assert.ok(titleMatches("Ik Vaari Aa", "Ik Vari Aa - Raabta (Full Audio)"));
  assert.ok(titleMatches("Tum Hi Ho", "TUM HI HO Full Song | Aashiqui 2"));
  assert.ok(titleMatches("Lag Ja Gale", "Lag Jaa Gale - Lata Mangeshkar"));
});

test("short single-word names need the whole name, not a loose partial match", () => {
  assert.equal(titleMatches("Tum Hi Ho", "Tumse Hi Tumse Full Song"), false);
  assert.equal(titleMatches("Kesariya", "Some Other Song"), false);
});

test("longer names may miss one word, shorter ones may not", () => {
  assert.ok(titleMatches("Kal Ho Naa Ho Remix", "Kal Ho Naa Ho - Shah Rukh Khan"));
  assert.equal(titleMatches("Chan Kitthan", "Chan Vekhya"), false);
});

test("handles empty and odd input without throwing", () => {
  assert.equal(titleMatches("", "anything"), false);
  assert.equal(titleMatches("Kesariya", ""), false);
  assert.equal(titleMatches(undefined, null), false);
  assert.equal(pickBest([], "x"), null);
  assert.equal(pickBest(undefined, "x"), null);
  assert.equal(decodeEntities("A &amp; B &#39;c&#39;"), "A & B 'c'");
});

test("pickBest takes the first matching candidate, or the first one when no name is given", () => {
  const c = [{ id: "aaaaaaaaaaa", title: "Other" }, { id: "bbbbbbbbbbb", title: "Kesariya - Brahmastra" }];
  assert.equal(pickBest(c, "Kesariya").id, "bbbbbbbbbbb");
  assert.equal(pickBest(c, "").id, "aaaaaaaaaaa");
  assert.equal(pickBest(c, "Nothing Matches Here"), null);
});

// ── the /api/video route, with YouTube faked ──
function fakeRes() {
  const r = { headers: {}, code: 200, body: null };
  r.setHeader = (k, v) => { r.headers[k] = v; };
  r.status = (c) => { r.code = c; return r; };
  r.json = (b) => { r.body = b; return r; };
  return r;
}
const ID_A = "AAAAAAAAAAA";
const ID_B = "BBBBBBBBBBB";
function stubYouTube(titles) {
  globalThis.fetch = async (url) => {
    const u = String(url);
    if (u.includes("/results")) {
      return { ok: true, text: async () => `"videoId":"${ID_A}" "videoId":"${ID_B}"` };
    }
    if (u.includes("/oembed")) {
      const id = decodeURIComponent(u).match(/v=([A-Za-z0-9_-]{11})/)[1];
      return { ok: true, json: async () => ({ title: titles[id] }) };
    }
    throw new Error("unexpected fetch " + u);
  };
}
let ip = 0;
const call = async (query) => {
  const res = fakeRes();
  await handler({ method: "GET", headers: { "x-real-ip": `9.9.9.${++ip}` }, query }, res);
  return res;
};

test("/api/video returns the video whose title matches, and shows its title", async () => {
  delete process.env.YOUTUBE_API_KEY;
  stubYouTube({ [ID_A]: "Chan Vekhya - Harnoor (Lyrics)", [ID_B]: "Bullan Da Chan - Harnoor" });
  const res = await call({ q: "Bullan Da Chann Harnoor", t: "Bullan Da Chann" });
  assert.equal(res.body.videoId, ID_B);
  assert.equal(res.body.title, "Bullan Da Chan - Harnoor");
  assert.match(res.headers["Cache-Control"], /s-maxage=86400/);
});

test("/api/video returns no video (not a wrong one) when nothing matches", async () => {
  delete process.env.YOUTUBE_API_KEY;
  stubYouTube({ [ID_A]: "Chan Vekhya - Harnoor (Lyrics)", [ID_B]: "Something Else" });
  const res = await call({ q: "Bullan Da Chann Harnoor", t: "Bullan Da Chann" });
  assert.equal(res.body.videoId, null);
  assert.match(res.headers["Cache-Control"], /s-maxage=60$/);
});

test("/api/video without a song name keeps the old behaviour and rejects empty search", async () => {
  delete process.env.YOUTUBE_API_KEY;
  stubYouTube({ [ID_A]: "Anything", [ID_B]: "Else" });
  assert.equal((await call({ q: "hello" })).body.videoId, ID_A);
  assert.equal((await call({})).code, 400);
});

// ── extra checks: singer, covers and karaoke ──
test("prefers the right singer, and ranks covers and remixes lower", () => {
  const c = [
    { id: "ccccccccccc", title: "Kesariya (Cover) - Brahmastra", channel: "Some Singer" },
    { id: "ddddddddddd", title: "Kesariya (Full Video) - Brahmastra", channel: "Sony Music India" },
    { id: "eeeeeeeeeee", title: "Kesariya - Arijit Singh", channel: "Fan Channel" },
  ];
  assert.equal(pickBest(c, { song: "Kesariya", singer: "Arijit Singh", film: "Brahmastra" }).id, "eeeeeeeeeee");
  assert.equal(pickBest(c.slice(0, 2), { song: "Kesariya", singer: "", film: "Brahmastra" }).id, "ddddddddddd");
});

test("never picks karaoke or ringtone videos, even if the name matches", () => {
  const c = [{ id: "fffffffffff", title: "Kesariya Karaoke With Lyrics" }, { id: "ggggggggggg", title: "Kesariya Ringtone" }];
  assert.equal(pickBest(c, "Kesariya"), null);
});

test("/api/video passes singer and film along without breaking the song-name check", async () => {
  delete process.env.YOUTUBE_API_KEY;
  stubYouTube({ [ID_A]: "Kesariya (Cover)", [ID_B]: "Kesariya - Brahmastra | Arijit Singh" });
  const res = await call({ q: "Kesariya Arijit Singh", t: "Kesariya", s: "Arijit Singh", f: "Brahmastra" });
  assert.equal(res.body.videoId, ID_B);
});
