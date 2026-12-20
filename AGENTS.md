# AGENTS.md

コーディングエージェント（Codex、Claude Code など）向けの作業メモです。人向けの説明は README.md にあります。

## このリポジトリについて

芸能・YouTuber 界隈の噂について、確認できる事実を整理して X に投稿する bot です。Cloudflare Workers（JavaScript、ES modules）で動き、保存先は D1 です。

- 実在の人物に触れる「検証投稿」は、必ず人がメールで承認してから投稿する。
- 一般論の「解説投稿」は、3段階のチェック（`looksRisky` による機械判定、`similarity` による重複判定、`reviewForAutoPost` による AI 審査）を通ったものだけ自動で投稿する。

この2つの流れを弱める変更はしないでください。変える必要があるときは、理由をはっきり説明してください。

## 開発環境

- Node 22。依存は `wrangler` だけ（devDependencies）。実行時の依存は入れない方針です。OpenAI・X・Resend はどれも `fetch` で直接呼んでいます。
- `npm ci` で入れる。
- `npm run dev` は `wrangler dev --test-scheduled` を起動します。

## テスト

- `npm test` で `node --test test/*.test.js` が走ります。ネットワークにも本物の API キーにもつながずに動きます（`test/bot.test.js` の `fakeFetch` と、`test/d1-shim.js` のメモリ上の D1 を使う）。
- コードを変えたら、テストを足すか直す。全部通るまで終わらせない。
- CI（`.github/workflows/build.yml`）は main への push で `npm ci` → `npm test` → `npm run build` を実行し、`dist/index.js` を Releases の `latest` に置きます。利用者はこのファイルを Cloudflare の画面に貼り付けるので、ビルドが通ることも確認する（`npm run build`）。
- プロンプトの評価（`evals/`）は本物の OpenAI API を呼ぶので、`npm test` には含めていません。`src/llm.js` の指示文を変えたときに、`evals/README.md` の手順で手動で走らせてください。

## コードの決まりごと

- 設定値（時刻、本数、検索語、題材、キャラ設定）は `src/config.js` にまとめる。ほかのファイルに数値を直に書かない。
- 時刻はすべて日本時間で考える（`src/util.js` の `jstParts`）。
- 投稿は「1日の枠を確保 → 下書きの状態を `posting` に移す → X に送る」の順で行う（`src/bot.js` の `postDraft`）。二重投稿を防ぐための順番なので崩さない。X に出たか分からないときに、自動でやり直す処理を足さない。
- 承認ページは GET では何も変えない。操作は POST で、同じ Origin から来たものだけ受け付ける。署名は `hmacSign` と `hmacVerify` を使う。
- HTML に埋め込む文字は必ず `escapeHtml` を通す。
- 本文には URL を入れない（X API の料金が上がるため）。出典は「（出典：媒体名、日付付）」の形式で書く。
- 秘密の値（API キー、`APPROVAL_SECRET`）はコードにも `wrangler.toml` にも書かない。

## 文章について

- README やコメント、画面の文言は日本語です。利用者はエンジニアではないので、専門用語を避けて短く書く。
- AI への指示文（`src/llm.js` と `src/config.js` の `PERSONA`）を変えるときは、事実をでっち上げない、一般人を特定しない、噂の中身を広めない、という制約を残す。

## PR

- PR を出す前に `npm test` と `npm run build` を通す。
- 投稿の流れや安全の仕組みに関わる変更は、PR の説明に「何が自動で投稿されうるようになるか」を書く。
