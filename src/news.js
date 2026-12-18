import { NEWS_QUERIES, NEWS_MAX_AGE_HOURS } from "./config.js";

function decodeEntities(s) {
  return s
    .replace(/<!\[CDATA\[([\s\S]*?)\]\]>/g, "$1")
    .replace(/&lt;/g, "<")
    .replace(/&gt;/g, ">")
    .replace(/&quot;/g, '"')
    .replace(/&#39;/g, "'")
    .replace(/&#(\d+);/g, (_, n) => String.fromCodePoint(Number(n)))
    .replace(/&amp;/g, "&")
    .trim();
}

function tag(block, name) {
  const m = block.match(new RegExp(`<${name}[^>]*>([\\s\\S]*?)</${name}>`));
  return m ? decodeEntities(m[1]) : "";
}

// Google News の RSS を読む
export function parseRss(xml) {
  const items = [];
  for (const m of xml.matchAll(/<item>([\s\S]*?)<\/item>/g)) {
    const block = m[1];
    let title = tag(block, "title");
    const source = tag(block, "source");
    // Google News の見出しは「見出し - 媒体名」の形なので、媒体名を外す
    if (source && title.endsWith(` - ${source}`)) title = title.slice(0, -(source.length + 3));
    items.push({
      title,
      link: tag(block, "link"),
      source,
      pubDate: tag(block, "pubDate"),
    });
  }
  return items;
}

export async function fetchNews({ fetchImpl = fetch, now = new Date(), seen = new Set() } = {}) {
  const results = [];
  const titles = new Set();
  for (const q of NEWS_QUERIES) {
    const url = `https://news.google.com/rss/search?q=${encodeURIComponent(q + ` when:2d`)}&hl=ja&gl=JP&ceid=JP:ja`;
    try {
      const res = await fetchImpl(url, { headers: { "User-Agent": "Mozilla/5.0 (compatible; news-reader)" } });
      if (!res.ok) continue;
      for (const item of parseRss(await res.text())) {
        const t = item.pubDate ? new Date(item.pubDate) : null;
        if (t && now - t > NEWS_MAX_AGE_HOURS * 3600 * 1000) continue;
        if (!item.title || titles.has(item.title) || seen.has(item.title)) continue;
        titles.add(item.title);
        results.push(item);
      }
    } catch (e) {
      console.warn(`ニュース取得に失敗: ${q}: ${e.message}`);
    }
  }
  return results.slice(0, 30);
}
