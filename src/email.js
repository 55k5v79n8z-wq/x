import { escapeHtml, hmacSign, jstParts } from "./util.js";
import { PENDING_EXPIRE_HOURS } from "./config.js";

export async function draftLink(env, id) {
  return `${env.PUBLIC_URL.replace(/\/$/, "")}/d/${id}?s=${await hmacSign(env.APPROVAL_SECRET, `draft:${id}`)}`;
}

// 状況ページのリンクは、発行日から7日で使えなくなる
export async function statusLink(env, now = new Date()) {
  const day = jstParts(now).day;
  return `${env.PUBLIC_URL.replace(/\/$/, "")}/status?d=${day}&s=${await hmacSign(env.APPROVAL_SECRET, `status:${day}`)}`;
}

async function sendEmail(env, { subject, html }, { fetchImpl = fetch } = {}) {
  if (!env.RESEND_API_KEY || !env.APPROVER_EMAIL) {
    console.warn("RESEND_API_KEY か APPROVER_EMAIL がないため、メールを送りませんでした");
    return false;
  }
  const res = await fetchImpl("https://api.resend.com/emails", {
    method: "POST",
    headers: { Authorization: `Bearer ${env.RESEND_API_KEY}`, "Content-Type": "application/json" },
    body: JSON.stringify({
      from: env.EMAIL_FROM || "うわさ検証室bot <onboarding@resend.dev>",
      to: [env.APPROVER_EMAIL],
      subject,
      html,
    }),
  });
  if (!res.ok) throw new Error(`Resend ${res.status}: ${(await res.text()).slice(0, 300)}`);
  return true;
}

// 承認待ちの下書きをまとめて1通で知らせる
export async function sendApprovalDigest(env, drafts, opts) {
  if (!drafts.length) return false;
  const blocks = [];
  for (const d of drafts) {
    const src = (d.sources || [])
      .map((s) => `<li>${escapeHtml(s.title)}（${escapeHtml(s.source)}）<br><a href="${escapeHtml(s.link)}">元記事を開く</a></li>`)
      .join("");
    blocks.push(`
<div style="border:1px solid #ccc;border-radius:8px;padding:12px;margin:12px 0">
  <div style="font-size:12px;color:#666">${d.kind === "verify" ? "検証投稿" : "解説投稿（自動審査で保留）"}${d.note ? `｜${escapeHtml(d.note)}` : ""}</div>
  <p style="white-space:pre-wrap;font-size:15px">${escapeHtml(d.text)}</p>
  ${src ? `<div style="font-size:13px">根拠にした記事：<ul>${src}</ul></div>` : ""}
  <a href="${await draftLink(env, d.id)}" style="display:inline-block;background:#111;color:#fff;padding:10px 16px;border-radius:6px;text-decoration:none">確認して承認・修正する</a>
</div>`);
  }
  const html = `<div style="font-family:sans-serif;max-width:600px">
<p>承認待ちの下書きが ${drafts.length} 件あります。元記事を読んで、内容が合っているものだけ承認してください。${PENDING_EXPIRE_HOURS}時間で期限切れになります。</p>
${blocks.join("")}
<p style="font-size:12px"><a href="${await statusLink(env)}">投稿の状況を見る</a></p>
</div>`;
  return sendEmail(env, { subject: `【承認待ち ${drafts.length}件】うわさ検証室`, html }, opts);
}

export async function sendErrorEmail(env, message, opts) {
  return sendEmail(
    env,
    { subject: "【エラー】うわさ検証室bot", html: `<pre style="white-space:pre-wrap">${escapeHtml(message)}</pre>` },
    opts,
  ).catch((e) => console.error("エラーメールも送れませんでした", e));
}
