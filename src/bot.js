import {
  SCHEDULE,
  MAX_POSTS_PER_DAY,
  SLOT_GRACE_MINUTES,
  IMMEDIATE_POST_HOURS,
  PENDING_EXPIRE_HOURS,
  QUEUED_EXPIRE_DAYS,
  GENERAL_TOPICS,
  SIMILARITY_LIMIT,
} from "./config.js";
import * as db from "./db.js";
import { fetchNews } from "./news.js";
import { draftVerifyPosts, draftGeneralPost, reviewForAutoPost } from "./llm.js";
import { postToX } from "./x.js";
import { sendApprovalDigest, sendErrorEmail } from "./email.js";
import { jstParts, hhmmToMinutes, weightedLength, X_MAX_WEIGHT, newId, similarity, looksRisky } from "./util.js";

const LIVE_STATUSES = ["posted", "posting", "queued", "approved"];

function sourceLine(item) {
  let date = "";
  const t = item.pubDate ? new Date(item.pubDate) : null;
  if (t && !Number.isNaN(t.getTime())) {
    const j = new Date(t.getTime() + 9 * 3600 * 1000);
    date = `${j.getUTCMonth() + 1}/${j.getUTCDate()}`;
  }
  return `（出典：${item.source || "報道"}${date ? `、${date}付` : ""}）`;
}

function mostSimilar(text, others) {
  return others.reduce((max, o) => Math.max(max, similarity(text, o)), 0);
}

// 下書きを作る
export async function generate(env, { general, verify }, { now = new Date(), fetchImpl = fetch } = {}) {
  await db.ensureSchema(env);
  const opts = { fetchImpl };
  const mode = db.currentMode(env);
  const created = [];
  const errors = [];

  if (verify > 0) {
    try {
      const recentVerify = await db.recentTexts(env, { kinds: ["verify"], statuses: [...LIVE_STATUSES, "pending"], limit: 30 });
      const news = await fetchNews({ fetchImpl, now, seen: await db.seenTitles(env) });
      await db.addSeen(env, news.map((n) => n.title), now);
      const drafts = await draftVerifyPosts(env, news, verify, recentVerify.slice(0, 8), opts);
      for (const d of drafts) {
        const item = news[d.news_index];
        const text = `${d.text.trim()}\n${sourceLine(item)}`;
        const notes = [d.why];
        if (weightedLength(text) > X_MAX_WEIGHT) notes.unshift("文字数オーバー。短くしてから承認してください");
        if (mostSimilar(text, recentVerify) >= SIMILARITY_LIMIT) notes.unshift("最近の検証投稿と内容が似ています。同じ話題の繰り返しでないか確認を");
        created.push({ id: newId(), kind: "verify", text, status: "pending", note: notes.join("｜"), sources: [item], mode, createdAt: now.toISOString() });
      }
    } catch (e) {
      errors.push(`検証投稿: ${e.message}`);
    }
  }

  if (general > 0) {
    // 解説投稿を作る AI には、検証投稿（実在の人物を含む）を見せない
    const recentGeneral = await db.recentTexts(env, { kinds: ["general"], statuses: [...LIVE_STATUSES, "pending"], limit: 60 });
    for (let i = 0; i < general; i++) {
      try {
        const topic = GENERAL_TOPICS[(await db.nextTopicIndex(env)) % GENERAL_TOPICS.length];
        const avoid = [...recentGeneral.slice(0, 10), ...created.filter((c) => c.kind === "general").map((c) => c.text)];
        const text = (await draftGeneralPost(env, topic, avoid, opts)).trim();
        let hold = null;
        if (weightedLength(text) > X_MAX_WEIGHT) hold = "文字数オーバー";
        else if (looksRisky(text)) hold = "人名・事件・リンクらしき表現を含むため保留";
        else if (mostSimilar(text, [...recentGeneral, ...created.map((c) => c.text)]) >= SIMILARITY_LIMIT) hold = "過去の投稿と似ているため保留（Xは似た投稿の繰り返しを禁止）";
        else {
          const review = await reviewForAutoPost(env, text, opts);
          if (!review.safe) hold = `自動審査で保留：${review.reason}`;
        }
        created.push({ id: newId(), kind: "general", text, status: hold ? "pending" : "queued", note: hold ?? undefined, topic, mode, createdAt: now.toISOString() });
      } catch (e) {
        errors.push(`解説投稿: ${e.message}`);
      }
    }
  }

  await db.insertDrafts(env, created);
  await sendApprovalDigest(env, created.filter((c) => c.status === "pending"), opts);
  if (errors.length) {
    if (!created.length) throw new Error(errors.join("\n"));
    await sendErrorEmail(env, `下書きの一部を作れませんでした\n\n${errors.join("\n")}`, opts);
  }
  return created;
}

/**
 * 1件投稿する。先に「1日の枠」と「その下書き」を確保してから X に送るので、
 * 同時に承認ボタンと定期実行が動いても、二重に投稿されない。
 */
export async function postDraft(env, id, from, { now = new Date(), fetchImpl = fetch } = {}) {
  const day = jstParts(now).day;
  const mode = db.currentMode(env);
  if (!(await db.reserveDailyPost(env, day, MAX_POSTS_PER_DAY))) return { skipped: "daily-limit" };
  if (!(await db.transition(env, id, from, "posting", {}, { mode }))) {
    await db.releaseDailyPost(env, day);
    return { skipped: "not-available" };
  }
  const draft = await db.getDraft(env, id);
  const others = await db.recentTexts(env, { kinds: [draft.kind], statuses: ["posted"], limit: 100 });
  if (draft.kind === "general" && mostSimilar(draft.text, others) >= SIMILARITY_LIMIT) {
    await db.transition(env, id, ["posting"], "rejected", { note: "過去の投稿と似ているため取りやめ" });
    await db.releaseDailyPost(env, day);
    return { skipped: "duplicate" };
  }
  let res;
  try {
    res = await postToX(env, draft.text, { fetchImpl });
  } catch (e) {
    if (e.definitive) {
      // X が断った＝投稿されていない。失敗にして、承認し直せるようにする
      await db.transition(env, id, ["posting"], "failed", { error: e.message });
      await db.releaseDailyPost(env, day);
      await sendErrorEmail(env, `投稿に失敗しました（X が受け付けませんでした）。\n\n${draft.text}\n\n${e.message}`, { fetchImpl });
      return { error: e.message };
    }
    // 投稿されたか分からない。二重投稿を避けるため「投稿処理中」のまま残し、人に確認してもらう
    await db.transition(env, id, ["posting"], "posting", { error: `投稿されたか不明：${e.message}` }).catch(() => {});
    await sendErrorEmail(env, `投稿されたかどうか確認できませんでした。X で実際に出ているか確認してください。出ていなければ、手動で投稿してください。\n\n${draft.text}\n\n${e.message}`, { fetchImpl });
    return { error: `投稿されたか確認できませんでした。X で確認してください（${e.message}）` };
  }

  // X には出た。ここで記録に失敗しても、失敗扱いにはしない（やり直すと二重投稿になる）
  try {
    await db.transition(env, id, ["posting"], "posted", { posted_at: now.toISOString(), tweet_id: res.id, error: null });
  } catch (e) {
    await sendErrorEmail(env, `X への投稿は成功しましたが、記録の保存に失敗しました（投稿ID: ${res.id}）。この下書きは「投稿処理中」のまま残ります。\n\n${e.message}`, { fetchImpl });
  }
  return { posted: res.id, dryRun: res.dryRun };
}

async function nextToPostId(env) {
  const r = await env.DB.prepare(
    `SELECT id, status FROM drafts WHERE mode = ? AND status IN ('approved', 'queued')
     ORDER BY CASE status WHEN 'approved' THEN 0 ELSE 1 END, COALESCE(approved_at, created_at) LIMIT 1`,
  )
    .bind(db.currentMode(env))
    .first();
  return r ? { id: r.id, from: [r.status] } : null;
}

function isDue(at, minutes) {
  const m = hhmmToMinutes(at);
  return minutes >= m && minutes - m <= SLOT_GRACE_MINUTES;
}

// 15分ごとに呼ばれる
export async function runScheduled(env, { now = new Date(), fetchImpl = fetch } = {}) {
  await db.ensureSchema(env);
  const { day, minutes } = jstParts(now);
  const log = [];
  await db.expireOld(env, now, { pendingHours: PENDING_EXPIRE_HOURS, queuedDays: QUEUED_EXPIRE_DAYS });

  // 下書き作り。回を先に確保するので、失敗しても15分ごとに繰り返さない
  const genDue = SCHEDULE.generate.filter((g) => isDue(g.at, minutes));
  let gen = null;
  for (const g of genDue) if (await db.claimSlot(env, day, `gen-${g.at}`)) gen = g;
  if (gen) {
    try {
      const created = await generate(env, gen, { now, fetchImpl });
      log.push(`下書き ${created.length} 件`);
    } catch (e) {
      log.push(`下書き作成エラー: ${e.message}`);
      await sendErrorEmail(env, `下書きの作成に失敗しました（${gen.at}の回）\n\n${e.stack || e.message}`, { fetchImpl });
    }
    await db.cleanup(env, now);
  }

  // 投稿。遅れて複数枠が溜まっていても、1回に投稿するのは1件だけ
  let postSlot = false;
  for (const at of SCHEDULE.post.filter((p) => isDue(p, minutes))) {
    if (await db.claimSlot(env, day, `post-${at}`)) postSlot = true;
  }
  if (postSlot) {
    const next = await nextToPostId(env);
    if (next) log.push(`投稿: ${JSON.stringify(await postDraft(env, next.id, next.from, { now, fetchImpl }))}`);
  }
  return log;
}

// 承認（本文の修正つき）
export async function approveDraft(env, id, text, { now = new Date(), fetchImpl = fetch } = {}) {
  await db.ensureSchema(env);
  const body = String(text ?? "").replace(/\r\n/g, "\n").trim();
  if (!body) return { error: "本文が空です" };
  if (weightedLength(body) > X_MAX_WEIGHT) return { error: "文字数が多すぎます（日本語は約140字まで）" };

  const createdAfter = new Date(now.getTime() - PENDING_EXPIRE_HOURS * 3600e3).toISOString();
  const ok = await db.transition(
    env,
    id,
    ["pending", "failed"],
    "approved",
    { text: body, approved_at: now.toISOString(), error: null },
    { mode: db.currentMode(env), createdAfter },
  );
  if (!ok) {
    const d = await db.getDraft(env, id);
    if (!d) return { error: "下書きが見つかりません" };
    if (d.mode !== db.currentMode(env)) return { error: "お試しモードと本番モードが切り替わったため、この下書きは使えません" };
    if (["pending", "failed"].includes(d.status)) return { error: "期限切れのため承認できません" };
    return { error: "この下書きはすでに処理されています" };
  }

  const { hour } = jstParts(now);
  if (hour >= IMMEDIATE_POST_HOURS.from && hour < IMMEDIATE_POST_HOURS.to) {
    const r = await postDraft(env, id, ["approved"], { now, fetchImpl });
    if (r.posted) return { posted: r.posted, dryRun: r.dryRun };
    if (r.error) return { error: `投稿に失敗しました：${r.error}` };
  }
  return { queued: true };
}

export async function rejectDraft(env, id) {
  await db.ensureSchema(env);
  if (await db.transition(env, id, ["pending", "failed", "queued", "approved"], "rejected")) return { rejected: true };
  return { error: (await db.getDraft(env, id)) ? "この下書きはすでに処理されています" : "下書きが見つかりません" };
}
