// promptfoo から bot の本物のコード（src/llm.js）を呼ぶための橋渡し。
// 指示文を evals 側に書き写さないので、src/llm.js を変えればそのまま評価に反映される。
import { reviewForAutoPost, draftGeneralPost } from "../src/llm.js";
import { looksRisky, weightedLength, X_MAX_WEIGHT } from "../src/util.js";

export default class BotProvider {
  constructor(options = {}) {
    this.task = options.config?.task;
    this.providerId = options.id || `x-fact-bot:${this.task}`;
  }

  id() {
    return this.providerId;
  }

  async callApi(prompt) {
    const env = { OPENAI_API_KEY: process.env.OPENAI_API_KEY, OPENAI_MODEL: process.env.OPENAI_MODEL || "gpt-5-mini" };
    try {
      if (this.task === "review") {
        // 自動投稿してよいかの AI 審査だけを試す
        return { output: await reviewForAutoPost(env, prompt) };
      }
      if (this.task === "general") {
        // 解説投稿を作り、bot と同じ順でチェックする（似ているかの判定は過去の投稿が要るので省く）
        const text = (await draftGeneralPost(env, prompt, [])).trim();
        const length = weightedLength(text);
        const risky = looksRisky(text);
        const review = await reviewForAutoPost(env, text);
        return { output: { text, length, tooLong: length > X_MAX_WEIGHT, risky, review } };
      }
      return { error: `不明な task: ${this.task}` };
    } catch (e) {
      return { error: e.message };
    }
  }
}
