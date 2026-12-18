import { escapeHtml, formatJst } from "./util.js";

const STATUS_LABEL = {
  pending: "承認待ち",
  queued: "自動投稿待ち",
  approved: "承認済み（投稿待ち）",
  posting: "投稿処理中",
  posted: "投稿済み",
  rejected: "却下",
  expired: "期限切れ",
  failed: "投稿失敗",
};

function layout(title, body) {
  return `<!DOCTYPE html>
<html lang="ja"><head><meta charset="utf-8">
<meta name="viewport" content="width=device-width,initial-scale=1">
<meta name="robots" content="noindex">
<title>${escapeHtml(title)}</title>
<style>
body{font-family:-apple-system,BlinkMacSystemFont,"Hiragino Sans",sans-serif;max-width:640px;margin:0 auto;padding:16px;line-height:1.6;color:#111}
textarea{width:100%;box-sizing:border-box;font-size:16px;padding:10px;border-radius:8px;border:1px solid #bbb;min-height:180px}
button{font-size:16px;padding:12px 18px;border-radius:8px;border:0;cursor:pointer}
.ok{background:#111;color:#fff}.ng{background:#eee;color:#900}
.card{border:1px solid #ddd;border-radius:10px;padding:12px;margin:12px 0}
.muted{color:#666;font-size:13px}.warn{color:#b00}
pre{white-space:pre-wrap;font-family:inherit;margin:6px 0}
</style></head><body>${body}</body></html>`;
}

export function htmlResponse(title, body, status = 200) {
  return new Response(layout(title, body), {
    status,
    headers: { "Content-Type": "text/html; charset=utf-8", "Cache-Control": "no-store" },
  });
}

export function draftPage(draft, sig, message) {
  const sources = (draft.sources || [])
    .map((s) => `<li>${escapeHtml(s.title)}（${escapeHtml(s.source)}）<br><a href="${escapeHtml(s.link)}" target="_blank" rel="noopener">元記事を開く</a></li>`)
    .join("");
  const editable = ["pending", "failed"].includes(draft.status);
  const action = `/d/${encodeURIComponent(draft.id)}?s=${encodeURIComponent(sig)}`;
  return htmlResponse(
    "下書きの確認",
    `<h2>下書きの確認</h2>
${message ? `<p class="${message.error ? "warn" : ""}"><b>${escapeHtml(message.text)}</b></p>` : ""}
<p class="muted">${draft.kind === "verify" ? "検証投稿" : "解説投稿"}｜状態：${STATUS_LABEL[draft.status] || draft.status}｜作成 ${formatJst(draft.createdAt)}</p>
${draft.note ? `<p class="muted">メモ：${escapeHtml(draft.note)}</p>` : ""}
${draft.error ? `<p class="warn">エラー：${escapeHtml(draft.error)}</p>` : ""}
${sources ? `<div class="card"><b>根拠にした記事</b>（必ず読んで、本文と食い違いがないか確認）<ul>${sources}</ul></div>` : ""}
${
  editable
    ? `<form method="post" action="${action}">
<p class="muted">本文は直接書き換えられます。書き換えた内容で投稿されます。</p>
<textarea name="text" id="t">${escapeHtml(draft.text)}</textarea>
<p class="muted">文字数の目安：<span id="c"></span> / 280（日本語は1文字2で数えます）</p>
<p style="display:flex;gap:12px">
<button class="ok" name="action" value="approve">承認して投稿</button>
<button class="ng" name="action" value="reject">却下</button>
</p></form>
<script>
const t=document.getElementById('t'),c=document.getElementById('c');
function w(s){let n=0;s=s.replace(/https?:\\/\\/\\S+/g,()=>{n+=23;return''});for(const ch of s){const p=ch.codePointAt(0);n+=(p<=0x10ff||(p>=0x2000&&p<=0x200d)||(p>=0x2010&&p<=0x201f)||(p>=0x2032&&p<=0x2037))?1:2}return n}
function u(){const n=w(t.value);c.textContent=n;c.className=n>280?'warn':''}t.addEventListener('input',u);u();
</script>`
    : `<div class="card"><pre>${escapeHtml(draft.text)}</pre></div>
${draft.tweetId && !draft.dryRun ? `<p><a href="https://x.com/i/web/status/${escapeHtml(draft.tweetId)}">投稿を見る</a></p>` : ""}
${draft.dryRun ? `<p class="muted">お試しモード（DRY_RUN）のため、実際には投稿していません。</p>` : ""}`
}`,
  );
}

export function statusPage(drafts, postedToday, { canRun, mode }) {
  const rows = drafts
    .map(
      (d) => `<div class="card"><div class="muted">${STATUS_LABEL[d.status] || d.status}｜${d.kind === "verify" ? "検証" : "解説"}｜${formatJst(d.postedAt || d.createdAt)}${d.mode === "test" ? "｜お試し" : ""}</div><pre>${escapeHtml(d.text)}</pre>${d.note ? `<div class="muted">${escapeHtml(d.note)}</div>` : ""}${d.error ? `<div class="warn">${escapeHtml(d.error)}</div>` : ""}</div>`,
    )
    .join("");
  return htmlResponse(
    "投稿の状況",
    `<h2>投稿の状況</h2>
<p>モード：${mode === "live" ? "<b>本番</b>（X に投稿します）" : "<b>お試し</b>（X には投稿しません）"}｜今日の投稿：${postedToday} 件</p>
${canRun ? `<form method="post" action="/run"><input type="hidden" name="key" id="k"><button class="ok">今すぐ下書きを作る</button></form>
<script>document.getElementById('k').value=new URLSearchParams(location.search).get('key')||''</script>` : ""}
${rows || "<p>まだ下書きはありません。</p>"}`,
  );
}
