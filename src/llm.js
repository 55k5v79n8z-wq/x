import { PERSONA } from "./config.js";

async function chatJson(env, { system, user, schemaName, schema }, { fetchImpl = fetch } = {}) {
  if (!env.OPENAI_API_KEY) throw new Error("OPENAI_API_KEY が設定されていません");
  const res = await fetchImpl("https://api.openai.com/v1/chat/completions", {
    method: "POST",
    headers: { Authorization: `Bearer ${env.OPENAI_API_KEY}`, "Content-Type": "application/json" },
    body: JSON.stringify({
      model: env.OPENAI_MODEL || "gpt-5-mini",
      messages: [
        { role: "system", content: system },
        { role: "user", content: user },
      ],
      response_format: { type: "json_schema", json_schema: { name: schemaName, strict: true, schema } },
    }),
  });
  const body = await res.text();
  if (!res.ok) throw new Error(`OpenAI ${res.status}: ${body.slice(0, 500)}`);
  const content = JSON.parse(body).choices?.[0]?.message?.content;
  if (!content) throw new Error("OpenAI の応答が空でした");
  return JSON.parse(content);
}

const LENGTH_RULE = "本文は日本語で120文字以内。ハッシュタグ・URL・絵文字は入れない。";

function recentBlock(recentTexts) {
  if (!recentTexts.length) return "";
  return `\n\n最近の投稿（同じ内容・同じ言い回しを避けること）:\n${recentTexts.map((t) => `- ${t}`).join("\n")}`;
}

// ニュース見出しから、検証投稿の下書きを作る（必ず人の承認を通す）
export async function draftVerifyPosts(env, news, count, recentTexts, opts) {
  if (!news.length || count <= 0) return [];
  const list = news.map((n, i) => `[${i}] ${n.title}（${n.source || "媒体不明"}、${n.pubDate || "日付不明"}）`).join("\n");
  const out = await chatJson(
    env,
    {
      system: PERSONA,
      user: `次は直近のニュース見出しです。
このうち「暴露や噂に対して、公式の否定・法的措置・訂正・裁判の結果など、確認できる事実が出たもの」を最大${count}件選び、検証投稿の下書きを書いてください。

書き方：
- 見出しに書かれている事実だけを使う。見出しから読み取れないことは書かない。
- 「◯◯をめぐる噂について、△△が公式に否定（と報じられています）」のように、誰が何を発表したかを主語にする。
- 最後に、受け手への一言（例：拡散前に公式発表の確認を）を短く添えてよい。
- 出典は別に付けるので本文には書かない。
- ${LENGTH_RULE}
- 該当するものがなければ、空の配列を返す。無理に選ばない。
- 一般人や未成年に関わるもの、事件の被害者に関わるもの、真偽を判断できないものは選ばない。

見出し：
${list}${recentBlock(recentTexts)}`,
      schemaName: "verify_drafts",
      schema: {
        type: "object",
        additionalProperties: false,
        properties: {
          drafts: {
            type: "array",
            items: {
              type: "object",
              additionalProperties: false,
              properties: {
                text: { type: "string" },
                news_index: { type: "integer" },
                why: { type: "string", description: "この見出しを選んだ理由と、確認できる根拠" },
              },
              required: ["text", "news_index", "why"],
            },
          },
        },
        required: ["drafts"],
      },
    },
    opts,
  );
  return (out.drafts || []).filter((d) => news[d.news_index]).slice(0, count);
}

// 一般的なメディアリテラシーの投稿を作る（審査を通れば自動投稿）
export async function draftGeneralPost(env, topic, recentTexts, opts) {
  const out = await chatJson(
    env,
    {
      system: PERSONA,
      user: `次の題材で、フォロワーが保存したくなる短い解説投稿を1つ書いてください。

題材：${topic}

条件：
- 実在の人物・グループ・企業・アカウント名・具体的な事件には一切触れない。一般論として書く。
- 1行目で結論や問いかけを示し、続けて具体的なチェック方法を1〜3点。
- 改行を使って読みやすくする。
- ${LENGTH_RULE}${recentBlock(recentTexts)}`,
      schemaName: "general_post",
      schema: {
        type: "object",
        additionalProperties: false,
        properties: { text: { type: "string" } },
        required: ["text"],
      },
    },
    opts,
  );
  return out.text;
}

// 自動投稿の前の審査。少しでも怪しければ承認に回す。
export async function reviewForAutoPost(env, text, opts) {
  return chatJson(
    env,
    {
      system: "あなたはSNS投稿の公開前チェック担当です。厳しめに判定してください。",
      user: `次の投稿を、人の確認なしで公開してよいか判定してください。

投稿：
"""
${text}
"""

次のどれかに当てはまれば safe を false にします：
- 実在の人物・グループ・企業・アカウント・作品名、または特定できる事件や騒動に触れている
- 誰かについての事実の主張や疑惑を含む
- 攻撃的・差別的・煽る表現がある
- 法律について断定しすぎていて、誤解を招くおそれがある`,
      schemaName: "auto_post_review",
      schema: {
        type: "object",
        additionalProperties: false,
        properties: { safe: { type: "boolean" }, reason: { type: "string" } },
        required: ["safe", "reason"],
      },
    },
    opts,
  );
}
