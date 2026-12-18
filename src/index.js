import { runScheduled, approveDraft, rejectDraft, generate } from "./bot.js";
import * as db from "./db.js";
import { draftPage, statusPage, htmlResponse } from "./pages.js";
import { hmacSign, hmacVerify, jstParts, escapeHtml } from "./util.js";
import { sendErrorEmail } from "./email.js";
import { MAX_MANUAL_RUNS_PER_DAY } from "./config.js";

const forbidden = () => htmlResponse("エラー", "<p>リンクが正しくないか、期限が切れています。</p>", 403);

// 合言葉が正しいか（長さや中身の違いで時間差が出ないよう、署名どうしで比べる）
async function keyMatches(env, key) {
  if (!key || !env.APPROVAL_SECRET) return false;
  return hmacVerify(env.APPROVAL_SECRET, `key:${key}`, await hmacSign(env.APPROVAL_SECRET, `key:${env.APPROVAL_SECRET}`));
}

// 状況ページの署名つきリンクは7日間だけ有効
async function statusSigValid(env, day, sig, now = new Date()) {
  if (!day || !/^\d{4}-\d{2}-\d{2}$/.test(day)) return false;
  const age = (new Date(jstParts(now).day) - new Date(day)) / 86400e3;
  if (!(age >= 0 && age <= 7)) return false;
  return hmacVerify(env.APPROVAL_SECRET, `status:${day}`, sig);
}

// 別のサイトからフォームを送りつけられても受け付けない
function sameOrigin(request, url) {
  const origin = request.headers.get("Origin");
  return !origin || origin === url.origin;
}

async function handleFetch(request, env) {
  const url = new URL(request.url);
  const sig = url.searchParams.get("s") || "";

  // 下書きの確認・承認ページ
  const m = url.pathname.match(/^\/d\/([A-Za-z0-9_-]+)$/);
  if (m) {
    const id = m[1];
    if (!(await hmacVerify(env.APPROVAL_SECRET, `draft:${id}`, sig))) return forbidden();
    await db.ensureSchema(env);

    let message;
    // メールのリンク確認ソフトが勝手に開いても承認されないよう、操作は POST で、ボタンの指定があるときだけ
    if (request.method === "POST") {
      if (!sameOrigin(request, url)) return forbidden();
      const form = await request.formData();
      const action = form.get("action");
      let r;
      if (action === "approve") r = await approveDraft(env, id, form.get("text"));
      else if (action === "reject") r = await rejectDraft(env, id);
      else r = { error: "操作が指定されていません" };
      if (r.error) message = { error: true, text: r.error };
      else if (r.rejected) message = { text: "却下しました。" };
      else if (r.posted) message = { text: r.dryRun ? "承認しました（お試しモードのため、実際には投稿していません）。" : "投稿しました。" };
      else message = { text: "承認しました。次の投稿枠で投稿します。" };
    }
    const draft = await db.getDraft(env, id);
    if (!draft) return htmlResponse("エラー", "<p>下書きが見つかりません（古い下書きは自動で削除されます）。</p>", 404);
    return draftPage(draft, sig, message);
  }

  // 状況ページ。メールの署名つきリンク（7日間有効・見るだけ）か、?key=合言葉（下書き作成も可）で開く
  if (url.pathname === "/status") {
    const admin = await keyMatches(env, url.searchParams.get("key"));
    if (!admin && !(await statusSigValid(env, url.searchParams.get("d"), sig))) return forbidden();
    await db.ensureSchema(env);
    const day = jstParts().day;
    return statusPage(await db.listDrafts(env), await db.postedToday(env, day), { canRun: admin, mode: db.currentMode(env) });
  }

  // 今すぐ下書きを作る（合言葉が必要、1日の回数制限あり）
  if (url.pathname === "/run" && request.method === "POST") {
    if (!sameOrigin(request, url)) return forbidden();
    const form = await request.formData();
    const key = form.get("key");
    if (!(await keyMatches(env, key))) return forbidden();
    await db.ensureSchema(env);
    const back = `<p><a href="/status?key=${encodeURIComponent(key)}">状況に戻る</a></p>`;
    if (!(await db.reserveManualRun(env, jstParts().day, MAX_MANUAL_RUNS_PER_DAY))) {
      return htmlResponse("回数の上限", `<p>今日はもう ${MAX_MANUAL_RUNS_PER_DAY} 回作りました。明日また使えます。</p>${back}`, 429);
    }
    try {
      const created = await generate(env, { general: 1, verify: 2 });
      const pending = created.filter((c) => c.status === "pending").length;
      return htmlResponse("下書きを作りました", `<p>下書きを ${created.length} 件作りました（承認待ち ${pending} 件はメールで送りました）。</p>${back}`);
    } catch (e) {
      return htmlResponse("エラー", `<p class="warn">失敗しました：${escapeHtml(e.message)}</p>${back}`, 500);
    }
  }

  return new Response("ok", { headers: { "Content-Type": "text/plain" } });
}

export default {
  fetch: handleFetch,
  async scheduled(event, env, ctx) {
    try {
      const log = await runScheduled(env, { now: new Date(event.scheduledTime) });
      if (log.length) console.log(log.join("\n"));
    } catch (e) {
      console.error(e);
      ctx.waitUntil(sendErrorEmail(env, `定期実行でエラーが起きました\n\n${e.stack || e.message}`));
    }
  },
};
