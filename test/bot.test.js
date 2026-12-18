import { test } from "node:test";
import assert from "node:assert/strict";
import { oauth1Header } from "../src/oauth1.js";
import { weightedLength, jstParts, hmacSign, hmacVerify, similarity, looksRisky } from "../src/util.js";
import { parseRss } from "../src/news.js";
import { runScheduled, approveDraft, generate } from "../src/bot.js";
import * as db from "../src/db.js";
import worker from "../src/index.js";
import { memoryD1 } from "./d1-shim.js";

// ---- テスト用の偽物 ----
function makeEnv(extra = {}) {
  return {
    DB: memoryD1(),
    DRY_RUN: "true",
    OPENAI_API_KEY: "test",
    RESEND_API_KEY: "test",
    APPROVER_EMAIL: "me@example.com",
    APPROVAL_SECRET: "secret",
    PUBLIC_URL: "https://bot.example.workers.dev",
    ...extra,
  };
}
const LIVE = { DRY_RUN: "false", X_API_KEY: "a", X_API_SECRET: "b", X_ACCESS_TOKEN: "c", X_ACCESS_SECRET: "d" };

const RSS = `<?xml version="1.0"?><rss><channel>
<item><title>人気YouTuberの熱愛報道、所属事務所が「事実無根」と否定 - スポーツ報知</title>
<link>https://news.google.com/a1</link><pubDate>${new Date("2026-12-13T00:00:00Z").toUTCString()}</pubDate>
<source url="https://hochi.news">スポーツ報知</source></item>
<item><title>俳優Aさん &amp; 暴露系の投稿、事務所が法的措置へ - 日刊スポーツ</title>
<link>https://news.google.com/a2</link><pubDate>${new Date("2026-12-12T20:00:00Z").toUTCString()}</pubDate>
<source url="https://nikkansports.com">日刊スポーツ</source></item>
</channel></rss>`;

const GENERAL_TEXTS = [
  "切り抜き動画を見たら、まず元動画を確認。\n前後の文脈で意味が逆になることがあります。",
  "スクリーンショットは数分で作れます。\n本物か確かめるには、元の投稿が今も残っているか見るのが近道です。",
  "古い写真が新しい出来事として出回ることがあります。\n画像検索で最初に出た時期を確かめましょう。",
  "「関係者によると」だけの情報は、誰が言ったのか確かめようがありません。\n続報を待つのも選択肢です。",
];

function fakeFetch({ reviewSafe = true, generalText, calls = [], xDelay = 0, xResponse } = {}) {
  let g = 0;
  return async (url, init = {}) => {
    url = String(url);
    calls.push({ url, init });
    if (url.startsWith("https://news.google.com/")) return new Response(RSS);
    if (url === "https://api.openai.com/v1/chat/completions") {
      const body = JSON.parse(init.body);
      const name = body.response_format.json_schema.name;
      let content;
      if (name === "verify_drafts")
        content = { drafts: [{ text: "人気YouTuberの熱愛の噂について、所属事務所が公式に「事実無根」と否定したと報じられています。拡散前に公式発表の確認を。", news_index: 0, why: "公式否定" }] };
      else if (name === "general_post") content = { text: generalText ?? GENERAL_TEXTS[g++ % GENERAL_TEXTS.length] };
      else content = { safe: reviewSafe, reason: reviewSafe ? "一般論" : "特定の騒動に触れている" };
      return new Response(JSON.stringify({ choices: [{ message: { content: JSON.stringify(content) } }] }));
    }
    if (url === "https://api.resend.com/emails") return new Response("{}");
    if (url === "https://api.x.com/2/tweets") {
      if (xDelay) await new Promise((r) => setTimeout(r, xDelay));
      if (xResponse) return xResponse();
      return new Response(JSON.stringify({ data: { id: String(calls.length) } }), { status: 201 });
    }
    throw new Error("想定外の通信: " + url);
  };
}
const xCalls = (calls) => calls.filter((c) => c.url === "https://api.x.com/2/tweets");

// 日本時間を UTC の Date にする
const jst = (s) => new Date(new Date(s + "Z").getTime() - 9 * 3600e3);

async function allDrafts(env) {
  return db.listDrafts(env, 500);
}

// ---- 部品 ----
test("OAuth 1.0a の署名が X 公式ドキュメントの例と一致する", async () => {
  const h = await oauth1Header({
    method: "POST",
    url: "https://api.twitter.com/1.1/statuses/update.json?include_entities=true",
    consumerKey: "xvz1evFS4wEEPTGEFPHBog",
    consumerSecret: "kAcSOqF21Fu85e7zjz7ZN2U4ZRhfV3WpwPAoE3Z7kBw",
    token: "370773112-GmHxMAgYyLbNEtIKZeRNFsMKPR9EyMZeS9weJAEb",
    tokenSecret: "LswwdoUaIvS8ltyTt5jkRh4J50vUPVVHtR2YPi5kE",
    extraParams: { status: "Hello Ladies + Gentlemen, a signed OAuth request!" },
    nonce: "kYjzVBB8Y0ZFabxSWbWovY3uYSQ2pTgmZeNu2VS4cg",
    timestamp: 1318622958,
  });
  assert.match(h, /oauth_signature="hCtSmYh%2BiHYCEqBWrE7C7hYmtUk%3D"/);
});

test("X の文字数を日本語2・英数字1で数える", () => {
  assert.equal(weightedLength("abc"), 3);
  assert.equal(weightedLength("あいう"), 6);
  assert.equal(weightedLength("見て https://example.com/very/long/path"), 2 * 2 + 1 + 23);
  assert.equal(weightedLength("あ".repeat(140)), 280);
});

test("日本時間の計算", () => {
  const p = jstParts(new Date("2026-12-13T21:30:00Z"));
  assert.equal(p.day, "2026-12-14");
  assert.equal(p.minutes, 6 * 60 + 30);
});

test("承認リンクの署名は改ざんを見抜く", async () => {
  const s = await hmacSign("k", "draft:abc");
  assert.equal(await hmacVerify("k", "draft:abc", s), true);
  assert.equal(await hmacVerify("k", "draft:abd", s), false);
  assert.equal(await hmacVerify("other", "draft:abc", s), false);
});

test("Google News の RSS から見出しと媒体名を取り出す", () => {
  const items = parseRss(RSS);
  assert.equal(items.length, 2);
  assert.equal(items[0].title, "人気YouTuberの熱愛報道、所属事務所が「事実無根」と否定");
  assert.equal(items[0].source, "スポーツ報知");
  assert.equal(items[1].title, "俳優Aさん & 暴露系の投稿、事務所が法的措置へ");
});

test("似た文面を見分ける", () => {
  assert.ok(similarity(GENERAL_TEXTS[0], GENERAL_TEXTS[0].replace("まず", "最初に")) >= 0.5);
  assert.ok(similarity(GENERAL_TEXTS[0], GENERAL_TEXTS[1]) < 0.5);
});

test("人名や事件らしき表現は機械的に止める（「みなさん」は止めない）", () => {
  assert.ok(looksRisky("田中さんの件について"));
  assert.ok(looksRisky("事務所は否定しています"));
  assert.ok(looksRisky("詳しくは @someone へ"));
  assert.ok(looksRisky("不倫の噂が"));
  assert.ok(!looksRisky("みなさん、切り抜き動画を見たら元動画を確認しましょう。"));
  for (const t of GENERAL_TEXTS) assert.ok(!looksRisky(t), t);
});

// ---- 下書き作り ----
test("朝の回：検証投稿は承認待ち＋メール、解説投稿は自動投稿待ちになる", async () => {
  const env = makeEnv();
  const calls = [];
  await runScheduled(env, { now: jst("2026-12-13T06:30:00"), fetchImpl: fakeFetch({ calls }) });
  const drafts = await allDrafts(env);
  const verify = drafts.filter((d) => d.kind === "verify");
  const general = drafts.filter((d) => d.kind === "general");
  assert.equal(verify.length, 1);
  assert.equal(verify[0].status, "pending");
  assert.match(verify[0].text, /（出典：スポーツ報知、12\/13付）$/);
  assert.equal(general.length, 2);
  assert.ok(general.every((d) => d.status === "queued"), JSON.stringify(general));
  const mail = calls.find((c) => c.url === "https://api.resend.com/emails");
  assert.ok(mail, "承認メールが送られる");
  assert.match(JSON.parse(mail.init.body).html, /\/d\/[A-Za-z0-9_-]+\?s=/);
  // 同じ回を15分後にもう一度動かしても、下書きを作り直さない
  await runScheduled(env, { now: jst("2026-12-13T06:45:00"), fetchImpl: fakeFetch() });
  assert.equal((await allDrafts(env)).length, 3);
});

test("解説投稿を作る AI には、検証投稿の本文を渡さない", async () => {
  const env = makeEnv();
  const calls = [];
  await generate(env, { general: 0, verify: 1 }, { now: jst("2026-12-13T06:30:00"), fetchImpl: fakeFetch() });
  await generate(env, { general: 1, verify: 0 }, { now: jst("2026-12-13T15:30:00"), fetchImpl: fakeFetch({ calls }) });
  const req = calls.find((c) => c.url.includes("openai") && c.init.body.includes("general_post"));
  assert.ok(!req.init.body.includes("事実無根"));
});

test("AI の審査で引っかかった解説投稿は承認待ちに回る", async () => {
  const env = makeEnv();
  const created = await generate(env, { general: 1, verify: 0 }, { now: jst("2026-12-13T06:30:00"), fetchImpl: fakeFetch({ reviewSafe: false }) });
  assert.equal(created[0].status, "pending");
  assert.match(created[0].note, /自動審査で保留/);
});

test("AI の審査が見逃しても、人名らしき表現があれば承認待ちに回る", async () => {
  const env = makeEnv();
  const created = await generate(env, { general: 1, verify: 0 }, {
    now: jst("2026-12-13T06:30:00"),
    fetchImpl: fakeFetch({ reviewSafe: true, generalText: "山田さんの件のように、切り抜きは文脈を変えます。" }),
  });
  assert.equal(created[0].status, "pending");
  assert.match(created[0].note, /人名/);
});

test("過去とほぼ同じ解説投稿は自動投稿しない", async () => {
  const env = makeEnv();
  const f = fakeFetch({ generalText: GENERAL_TEXTS[0] });
  const [a] = await generate(env, { general: 1, verify: 0 }, { now: jst("2026-12-13T06:30:00"), fetchImpl: f });
  const [b] = await generate(env, { general: 1, verify: 0 }, { now: jst("2026-12-13T15:30:00"), fetchImpl: f });
  assert.equal(a.status, "queued");
  assert.equal(b.status, "pending");
  assert.match(b.note, /似ている/);
});

// ---- 投稿 ----
test("投稿枠で1件ずつ投稿し、1日の上限を守る", async () => {
  const env = makeEnv(LIVE);
  const calls = [];
  const f = fakeFetch({ calls });
  await generate(env, { general: 4, verify: 0 }, { now: jst("2026-12-13T06:30:00"), fetchImpl: f });
  await runScheduled(env, { now: jst("2026-12-13T07:30:00"), fetchImpl: f });
  await runScheduled(env, { now: jst("2026-12-13T07:45:00"), fetchImpl: f });
  assert.equal(xCalls(calls).length, 1, "同じ枠では1件だけ");
  assert.match(xCalls(calls)[0].init.headers.Authorization, /^OAuth /);

  await env.DB.prepare("UPDATE days SET posted = 5 WHERE day = '2026-12-13'").run();
  await runScheduled(env, { now: jst("2026-12-13T12:15:00"), fetchImpl: f });
  assert.equal(xCalls(calls).length, 1, "上限なので投稿しない");
});

test("夜中にまとめて投稿しない（予定から3時間以上過ぎた枠は飛ばす）", async () => {
  const env = makeEnv();
  const f = fakeFetch();
  await generate(env, { general: 1, verify: 0 }, { now: jst("2026-12-13T06:30:00"), fetchImpl: f });
  const log = await runScheduled(env, { now: jst("2026-12-13T16:00:00"), fetchImpl: f });
  assert.ok(!log.some((l) => l.startsWith("投稿")));
});

// ---- 承認 ----
test("承認：日中はすぐ投稿、文字数オーバーや二重承認は断る", async () => {
  const env = makeEnv();
  const f = fakeFetch();
  const [d] = await generate(env, { general: 0, verify: 1 }, { now: jst("2026-12-13T06:30:00"), fetchImpl: f });
  assert.match((await approveDraft(env, d.id, "あ".repeat(141), { now: jst("2026-12-13T10:00:00"), fetchImpl: f })).error, /文字数/);
  const r = await approveDraft(env, d.id, "修正した本文です。", { now: jst("2026-12-13T10:00:00"), fetchImpl: f });
  assert.ok(r.posted);
  const after = await db.getDraft(env, d.id);
  assert.equal(after.text, "修正した本文です。");
  assert.equal(after.status, "posted");
  assert.match((await approveDraft(env, d.id, "もう一度", { now: jst("2026-12-13T10:01:00"), fetchImpl: f })).error, /すでに/);
});

test("承認：同時に2回押しても、投稿は1回だけ", async () => {
  const env = makeEnv(LIVE);
  const calls = [];
  const f = fakeFetch({ calls, xDelay: 20 });
  const [d] = await generate(env, { general: 0, verify: 1 }, { now: jst("2026-12-13T06:30:00"), fetchImpl: f });
  const now = jst("2026-12-13T10:00:00");
  const [r1, r2] = await Promise.all([
    approveDraft(env, d.id, "版A", { now, fetchImpl: f }),
    approveDraft(env, d.id, "版B", { now, fetchImpl: f }),
  ]);
  assert.equal(xCalls(calls).length, 1);
  assert.equal([r1, r2].filter((r) => r.posted).length, 1);
  assert.equal([r1, r2].filter((r) => r.error).length, 1);
});

test("承認と投稿枠が同時に動いても、二重投稿しない", async () => {
  const env = makeEnv(LIVE);
  const calls = [];
  const f = fakeFetch({ calls, xDelay: 20 });
  const [d] = await generate(env, { general: 0, verify: 1 }, { now: jst("2026-12-13T06:30:00"), fetchImpl: f });
  await approveDraft(env, d.id, "深夜に承認", { now: jst("2026-12-13T23:50:00"), fetchImpl: f }); // 待ち行列に入る
  const now = jst("2026-12-14T07:30:00");
  await Promise.all([runScheduled(env, { now, fetchImpl: f }), runScheduled(env, { now, fetchImpl: f })]);
  assert.equal(xCalls(calls).length, 1);
  assert.equal((await db.getDraft(env, d.id)).status, "posted");
});

test("承認：深夜は次の投稿枠まで待つ", async () => {
  const env = makeEnv();
  const f = fakeFetch();
  const [d] = await generate(env, { general: 0, verify: 1 }, { now: jst("2026-12-13T06:30:00"), fetchImpl: f });
  const r = await approveDraft(env, d.id, d.text, { now: jst("2026-12-13T23:50:00"), fetchImpl: f });
  assert.ok(r.queued);
  await runScheduled(env, { now: jst("2026-12-14T07:30:00"), fetchImpl: f });
  assert.equal((await db.getDraft(env, d.id)).status, "posted");
});

test("期限切れの下書きは、定期処理の前でも承認できない", async () => {
  const env = makeEnv();
  const f = fakeFetch();
  const [d] = await generate(env, { general: 0, verify: 1 }, { now: jst("2026-12-13T06:30:00"), fetchImpl: f });
  const r = await approveDraft(env, d.id, d.text, { now: jst("2026-12-14T07:00:00"), fetchImpl: f });
  assert.match(r.error, /期限切れ/);
});

test("お試しモードで承認した下書きは、本番に切り替えても投稿されない", async () => {
  const testEnv = makeEnv();
  const calls = [];
  const f = fakeFetch({ calls });
  const [d] = await generate(testEnv, { general: 1, verify: 1 }, { now: jst("2026-12-13T06:30:00"), fetchImpl: f });
  await approveDraft(testEnv, d.id, d.text, { now: jst("2026-12-13T23:30:00"), fetchImpl: f });
  const liveEnv = { ...testEnv, ...LIVE }; // 同じデータベースのまま本番に切り替え
  await runScheduled(liveEnv, { now: jst("2026-12-14T12:15:00"), fetchImpl: f }); // 下書き作りの回にかからない投稿枠
  assert.equal(xCalls(calls).length, 0);
  assert.ok((await allDrafts(liveEnv)).every((x) => x.status === "expired"));
});

// ---- ページ ----
test("承認ページ：GET では承認されない、署名違い・操作の指定なし・別サイトからの送信は拒否", async () => {
  const env = makeEnv();
  // 今日の日付に左右されないよう、下書きを直接入れる
  await db.ensureSchema(env);
  const d = { id: "page1", kind: "verify", text: "検証投稿の下書き", status: "pending", mode: "test", createdAt: new Date().toISOString() };
  await db.insertDrafts(env, [d]);
  const sig = await hmacSign(env.APPROVAL_SECRET, `draft:${d.id}`);
  const url = `https://bot.example.workers.dev/d/${d.id}?s=${sig}`;
  const post = (fields, headers = {}) => {
    const form = new FormData();
    for (const [k, v] of Object.entries(fields)) form.set(k, v);
    return worker.fetch(new Request(url, { method: "POST", body: form, headers }), env);
  };

  assert.equal((await worker.fetch(new Request(`https://bot.example.workers.dev/d/${d.id}?s=wrong`), env)).status, 403);
  const page = await worker.fetch(new Request(url), env);
  assert.match(await page.text(), /承認して投稿/);
  assert.equal((await db.getDraft(env, d.id)).status, "pending", "開いただけでは承認されない");

  assert.match(await (await post({ text: "x" })).text(), /操作が指定されていません/);
  assert.equal((await post({ action: "approve", text: "x" }, { Origin: "https://evil.example" })).status, 403);
  assert.equal((await db.getDraft(env, d.id)).status, "pending");

  await post({ action: "reject" });
  assert.equal((await db.getDraft(env, d.id)).status, "rejected");
});

test("ページに埋め込む文字はエスケープされる", async () => {
  const env = makeEnv();
  await db.ensureSchema(env);
  await db.insertDrafts(env, [{ id: "x1", kind: "verify", text: "<script>alert(1)</script>", status: "pending", mode: "test", createdAt: new Date().toISOString() }]);
  const sig = await hmacSign(env.APPROVAL_SECRET, "draft:x1");
  const html = await (await worker.fetch(new Request(`https://b/d/x1?s=${sig}`), env)).text();
  assert.ok(!html.includes("<script>alert(1)"));
});

test("状況ページ：合言葉か7日以内の署名つきリンクでだけ開け、下書き作成は合言葉のときだけ", async () => {
  const env = makeEnv();
  const today = jstParts().day;
  const old = jstParts(new Date(Date.now() - 10 * 86400e3)).day;
  const link = async (day) => `https://b/status?d=${day}&s=${await hmacSign(env.APPROVAL_SECRET, `status:${day}`)}`;
  assert.equal((await worker.fetch(new Request("https://b/status"), env)).status, 403);
  assert.equal((await worker.fetch(new Request("https://b/status?key=wrong"), env)).status, 403);
  assert.equal((await worker.fetch(new Request(await link(old)), env)).status, 403);

  const viaLink = await worker.fetch(new Request(await link(today)), env);
  assert.equal(viaLink.status, 200);
  assert.ok(!(await viaLink.text()).includes("今すぐ下書きを作る"));
  const viaKey = await worker.fetch(new Request("https://b/status?key=secret"), env);
  assert.match(await viaKey.text(), /今すぐ下書きを作る/);
});

test("今すぐ下書きを作る：合言葉が必要で、1日3回まで", async () => {
  const env = makeEnv();
  const run = (key) => {
    const form = new FormData();
    form.set("key", key);
    return worker.fetch(new Request("https://b/run", { method: "POST", body: form }), env);
  };
  assert.equal((await run("wrong")).status, 403);
  // 本物の通信をしないよう、上限まで使い切った状態から試す
  await db.ensureSchema(env);
  await env.DB.prepare("INSERT INTO days (day, manual_runs) VALUES (?, 3)").bind(jstParts().day).run();
  assert.equal((await run("secret")).status, 429);
});

// ---- 投稿の失敗 ----
async function approvedLiveDraft(f) {
  const env = makeEnv(LIVE);
  const [d] = await generate(env, { general: 0, verify: 1 }, { now: jst("2026-12-13T06:30:00"), fetchImpl: f });
  return { env, d };
}

test("X が投稿を断ったとき（4xx）は失敗にして、承認し直せる", async () => {
  const calls = [];
  const f = fakeFetch({ calls, xResponse: () => new Response('{"title":"Forbidden"}', { status: 403 }) });
  const { env, d } = await approvedLiveDraft(f);
  const r = await approveDraft(env, d.id, d.text, { now: jst("2026-12-13T10:00:00"), fetchImpl: f });
  assert.match(r.error, /403/);
  assert.equal((await db.getDraft(env, d.id)).status, "failed");
  assert.equal(await db.postedToday(env, "2026-12-13"), 0, "枠は戻る");
});

test("投稿されたか分からないとき（通信切れ・5xx）は「投稿処理中」のまま、承認し直せない", async () => {
  for (const xResponse of [() => { throw new TypeError("network lost"); }, () => new Response("oops", { status: 503 })]) {
    const calls = [];
    const f = fakeFetch({ calls, xResponse });
    const { env, d } = await approvedLiveDraft(f);
    const r = await approveDraft(env, d.id, d.text, { now: jst("2026-12-13T10:00:00"), fetchImpl: f });
    assert.match(r.error, /確認/);
    const after = await db.getDraft(env, d.id);
    assert.equal(after.status, "posting");
    assert.equal(await db.postedToday(env, "2026-12-13"), 1, "枠は使ったまま");
    const again = await approveDraft(env, d.id, d.text, { now: jst("2026-12-13T10:05:00"), fetchImpl: f });
    assert.ok(again.error);
    assert.equal(xCalls(calls).length, 1, "2回目は送らない");
    assert.ok(calls.some((c) => c.url.includes("resend") && JSON.parse(c.init.body).subject.includes("エラー")), "確認のメールが届く");
  }
});

test("X には出たのに記録に失敗したときも、失敗扱いにせず二重投稿しない", async () => {
  const calls = [];
  const f = fakeFetch({ calls });
  const { env, d } = await approvedLiveDraft(f);
  // 「投稿済み」に書き換える処理だけ失敗させる
  const realPrepare = env.DB.prepare;
  env.DB.prepare = (sql) => {
    const st = realPrepare(sql);
    if (sql.startsWith("UPDATE drafts SET status = ?") && sql.includes("tweet_id")) {
      return { bind: () => ({ run: async () => { throw new Error("D1 temporarily unavailable"); } }) };
    }
    return st;
  };
  const r = await approveDraft(env, d.id, d.text, { now: jst("2026-12-13T10:00:00"), fetchImpl: f });
  env.DB.prepare = realPrepare;
  assert.ok(r.posted);
  assert.equal((await db.getDraft(env, d.id)).status, "posting");
  assert.equal(await db.postedToday(env, "2026-12-13"), 1);
  await approveDraft(env, d.id, d.text, { now: jst("2026-12-13T10:05:00"), fetchImpl: f });
  assert.equal(xCalls(calls).length, 1);
});
