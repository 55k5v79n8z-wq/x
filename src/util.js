const JST_OFFSET_MS = 9 * 60 * 60 * 1000;

// 日本時間の日付（YYYY-MM-DD）と、0時からの分数
export function jstParts(date = new Date()) {
  const d = new Date(date.getTime() + JST_OFFSET_MS);
  const day = d.toISOString().slice(0, 10);
  const minutes = d.getUTCHours() * 60 + d.getUTCMinutes();
  return { day, minutes, hour: d.getUTCHours() };
}

export function hhmmToMinutes(hhmm) {
  const [h, m] = hhmm.split(":").map(Number);
  return h * 60 + m;
}

export function formatJst(iso) {
  const d = new Date(new Date(iso).getTime() + JST_OFFSET_MS);
  const p = (n) => String(n).padStart(2, "0");
  return `${d.getUTCMonth() + 1}/${d.getUTCDate()} ${p(d.getUTCHours())}:${p(d.getUTCMinutes())}`;
}

// X の文字数の数え方（日本語などは1文字2、上限280）。twitter-text の重み付けに合わせた簡易版。
const LIGHT_RANGES = [
  [0x0000, 0x10ff],
  [0x2000, 0x200d],
  [0x2010, 0x201f],
  [0x2032, 0x2037],
];
export function weightedLength(text) {
  let total = 0;
  const urlRe = /https?:\/\/\S+/g;
  const urls = text.match(urlRe) || [];
  const rest = text.replace(urlRe, "");
  total += urls.length * 23;
  for (const ch of rest.normalize("NFC")) {
    const cp = ch.codePointAt(0);
    total += LIGHT_RANGES.some(([a, b]) => cp >= a && cp <= b) ? 1 : 2;
  }
  return total;
}
export const X_MAX_WEIGHT = 280;

export function escapeHtml(s) {
  return String(s ?? "")
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;")
    .replace(/'/g, "&#39;");
}

function toBase64Url(buf) {
  let bin = "";
  for (const b of new Uint8Array(buf)) bin += String.fromCharCode(b);
  return btoa(bin).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
}

export async function hmacSign(secret, message) {
  if (!secret) throw new Error("APPROVAL_SECRET が設定されていません");
  const key = await crypto.subtle.importKey(
    "raw",
    new TextEncoder().encode(secret),
    { name: "HMAC", hash: "SHA-256" },
    false,
    ["sign"],
  );
  const sig = await crypto.subtle.sign("HMAC", key, new TextEncoder().encode(message));
  return toBase64Url(sig);
}

export async function hmacVerify(secret, message, sig) {
  if (!sig || !secret) return false;
  const expected = await hmacSign(secret, message);
  if (expected.length !== sig.length) return false;
  let diff = 0;
  for (let i = 0; i < expected.length; i++) diff |= expected.charCodeAt(i) ^ sig.charCodeAt(i);
  return diff === 0;
}

export function newId() {
  const b = new Uint8Array(9);
  crypto.getRandomValues(b);
  return toBase64Url(b);
}

export function normalizeForCompare(text) {
  return text.replace(/[\s、。，．,.!！?？「」『』（）()・\-—ー]/g, "");
}

// 2文字ずつの組み合わせで、文面の似ている度合い（0〜1）を測る
function bigrams(text) {
  const s = normalizeForCompare(text.replace(/（出典：[^）]*）/g, ""));
  const set = new Set();
  for (let i = 0; i < s.length - 1; i++) set.add(s.slice(i, i + 2));
  return set;
}
export function similarity(a, b) {
  const A = bigrams(a);
  const B = bigrams(b);
  if (!A.size || !B.size) return 0;
  let inter = 0;
  for (const x of A) if (B.has(x)) inter++;
  return inter / (A.size + B.size - inter);
}

// 自動投稿してよいかの機械的なチェック（AI の審査とは別に、必ず通す）
const RISKY_PATTERNS = [
  /[@＠]/,
  /[#＃]/,
  /https?:\/\//i,
  /[ぁ-んァ-ヶ一-龠A-Za-z0-9]{1,12}(さん|氏|容疑者|被告|選手|議員|社長)/,
  /(事務所|所属|運営)(は|が|から|によると)/,
  /(逮捕|不倫|熱愛|離婚|訴訟|告訴|書類送検)/,
];
export function looksRisky(text) {
  const t = text.replace(/(皆|みな|みん|お客)さん/g, "");
  return RISKY_PATTERNS.some((re) => re.test(t));
}
