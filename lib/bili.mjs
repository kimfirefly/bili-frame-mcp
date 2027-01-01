// lib/bili.mjs — Bilibili public web API (metadata + CC/AI subtitles + multi-part pages)

const UA = "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/120.0.0.0 Safari/537.36";

/** Extract a BV id (BV + 10 base58 chars) from a BV string or Bilibili URL. Returns null if absent. */
export function parseBvid(input) {
  const s = String(input || "").trim();
  const m = s.match(/BV[0-9A-Za-z]{10}/);
  return m ? m[0] : null;
}

/** Extract an av id as a digit string from "av170001", bare digits are NOT auto-treated as av. */
export function parseAid(input) {
  const s = String(input || "").trim();
  const bare = s.match(/^av(\d+)$/i);
  if (bare) return bare[1];
  const m = s.match(/(?:\/video\/|[?&/])av(\d+)(?:[/?&#]|$)/i);
  return m ? m[1] : null;
}

/** Parse ?p=N (N >= 1) from a URL or query string. Returns integer N or null. */
export function partFromUrl(url) {
  const m = String(url || "").match(/[?&]p=(\d+)(?:&|#|$)/i);
  if (!m) return null;
  const n = Number.parseInt(m[1], 10);
  return Number.isSafeInteger(n) && n >= 1 ? n : null;
}

function cookieHeader() {
  const c = String(process.env.BILI_COOKIE || process.env.BILIBILI_COOKIE || "").trim();
  return c ? { Cookie: c } : {};
}

async function biliApi(path, params = {}, referer) {
  const qs = new URLSearchParams(params).toString();
  const url = `https://api.bilibili.com${path}${qs ? "?" + qs : ""}`;
  const res = await fetch(url, {
    headers: {
      "User-Agent": UA,
      "Referer": referer || "https://www.bilibili.com/",
      "Accept": "application/json, text/plain, */*",
      ...cookieHeader(),
    },
    signal: AbortSignal.timeout(20000),
  });
  if (!res.ok) throw new Error(`Bilibili API HTTP ${res.status}`);
  const j = await res.json();
  if (j.code !== 0) throw new Error(`Bilibili API code=${j.code} ${j.message || ""}`);
  return j.data;
}

/** Video metadata: title, uploader, duration, description, pages, cover, view count. */
export async function fetchMeta(url) {
  const bvid = parseBvid(url);
  if (!bvid) throw new Error(`Cannot find a valid BV id in input: ${url}`);
  const referer = `https://www.bilibili.com/video/${bvid}`;
  const d = await biliApi("/x/web-interface/view", { bvid }, referer);
  const owner = d.owner || {};
  const pages = (d.pages || []).map(p => ({
    cid: p.cid,
    page: p.page,
    part: p.part,
    duration: p.duration,
  }));
  const part = partFromUrl(url) || 1;
  return {
    bvid: d.bvid,
    aid: d.aid,
    title: d.title,
    desc: d.desc || "",
    duration: d.duration || 0,
    uploader: owner.name || "",
    mid: owner.mid,
    cover: d.pic || "",
    view: d.stat ? d.stat.view : 0,
    pages,
    cid: pages.find(p => p.page === part)?.cid ?? pages[0]?.cid,
    page: part,
  };
}

/**
 * Fetch Bilibili CC / AI subtitles via /x/player/v2.
 * Returns [{ start, end, text }], or [] when none are available or the request fails.
 * Note: Bilibili may hide or withhold full subtitle lists from anonymous requests;
 * setting BILI_COOKIE to a logged-in session cookie can unlock subtitles visible to that account.
 */
export async function fetchSubtitles(bvid, cid) {
  if (!bvid || !cid) return [];
  try {
    const referer = `https://www.bilibili.com/video/${bvid}`;
    const d = await biliApi("/x/player/v2", { bvid, cid }, referer);
    const list = d?.subtitle?.subtitles || [];
    if (!list.length) return [];
    const rank = (s) => {
      const lan = String(s.lan || "").toLowerCase();
      const doc = String(s.lan_doc || "");
      if (lan.includes("zh") && doc.includes("简体")) return 0;
      if (lan.includes("zh") && doc.includes("繁")) return 1;
      if (lan.includes("ai")) return 2;
      if (lan.includes("zh")) return 3;
      return 9;
    };
    const pick = [...list].sort((a, b) => rank(a) - rank(b))[0];
    let subUrl = pick.subtitle_url || "";
    if (subUrl.startsWith("//")) subUrl = "https:" + subUrl;
    if (!subUrl) return [];

    const res = await fetch(subUrl, {
      headers: { "User-Agent": UA, "Referer": referer, ...cookieHeader() },
      signal: AbortSignal.timeout(20000),
    });
    if (!res.ok) return [];
    const j = await res.json();
    const body = j?.body || [];
    return body
      .map(x => ({
        start: Number(x.from) || 0,
        end: Number(x.to) || 0,
        text: String(x.content || "").trim(),
      }))
      .filter(x => x.text);
  } catch {
    return [];
  }
}

/** Format subtitles as timestamped plain text. */
export function subtitlesToText(subs, limit = 400) {
  if (!subs || !subs.length) return "";
  const lines = subs.slice(0, limit).map(s => {
    const mm = String(Math.floor(s.start / 60)).padStart(2, "0");
    const ss = String(Math.floor(s.start % 60)).padStart(2, "0");
    return `[${mm}:${ss}] ${s.text}`;
  });
  const more = subs.length > limit ? `\n... (${subs.length - limit} more lines omitted)` : "";
  return lines.join("\n") + more;
}

/** Canonical Bilibili watch page URL. */
export function pageUrl(bvid, page) {
  return page && page > 1
    ? `https://www.bilibili.com/video/${bvid}?p=${page}`
    : `https://www.bilibili.com/video/${bvid}`;
}
