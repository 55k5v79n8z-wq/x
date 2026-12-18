import { oauth1Header } from "./oauth1.js";

const TWEETS_URL = "https://api.x.com/2/tweets";

// X に投稿する。DRY_RUN のときは送らずに、送ったことにして返す。
export async function postToX(env, text, { fetchImpl = fetch } = {}) {
  if (env.DRY_RUN !== "false") {
    return { id: `dry-run-${Date.now()}`, dryRun: true };
  }
  for (const k of ["X_API_KEY", "X_API_SECRET", "X_ACCESS_TOKEN", "X_ACCESS_SECRET"]) {
    if (!env[k]) throw postError(`${k} が設定されていません`, true);
  }
  const auth = await oauth1Header({
    method: "POST",
    url: TWEETS_URL,
    consumerKey: env.X_API_KEY,
    consumerSecret: env.X_API_SECRET,
    token: env.X_ACCESS_TOKEN,
    tokenSecret: env.X_ACCESS_SECRET,
  });
  // 送ったあとに通信が切れた場合などは、投稿されたかどうか分からない（definitive = false）
  let res;
  try {
    res = await fetchImpl(TWEETS_URL, {
      method: "POST",
      headers: { Authorization: auth, "Content-Type": "application/json" },
      body: JSON.stringify({ text }),
    });
  } catch (e) {
    throw postError(`X への通信が途中で失敗しました: ${e.message}`, false);
  }
  const body = await res.text().catch(() => "");
  // 4xx は X が投稿を断ったので、投稿されていないと分かる。5xx は分からない
  if (!res.ok) throw postError(`X API ${res.status}: ${body.slice(0, 500)}`, res.status >= 400 && res.status < 500 && res.status !== 408);
  let id;
  try {
    id = JSON.parse(body).data?.id;
  } catch {
    id = undefined;
  }
  return { id: id ?? "unknown", dryRun: false };
}

function postError(message, definitive) {
  const e = new Error(message);
  e.definitive = definitive;
  return e;
}
