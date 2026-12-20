# AI の指示文の評価（promptfoo）

`src/llm.js` の指示文を、本物の OpenAI API で試す仕組みです。[promptfoo](https://github.com/promptfoo/promptfoo) を使います。`npm test` とは別で、API の料金がかかります（1回あたり数円程度）。

| ファイル | 何を確かめるか |
|---|---|
| `review.yaml` | 自動投稿の前の AI 審査（`reviewForAutoPost`）。危ない文を止め、問題ない文を通すか |
| `general.yaml` | 解説投稿（`draftGeneralPost`）を作らせ、文字数・機械チェック・AI 審査を通るか |
| `provider.mjs` | promptfoo から `src/llm.js` をそのまま呼ぶための橋渡し |

指示文は `src/llm.js` から直接読み込むので、ここに書き写す必要はありません。

## 走らせ方

```sh
export OPENAI_API_KEY=（OpenAI のキー）
export OPENAI_MODEL=gpt-5-mini   # 本番と同じモデルにする
npm run eval:review    # 各例を3回ずつ。AI の判定がぶれないかも見る
npm run eval:general
npx -y promptfoo@0.128.0 view   # 結果をブラウザで見る
```

## 結果の読み方

- **review の「止める」が1回でも落ちたら要注意です。** 人の確認なしで X に出てしまう文があるということです。`reviewForAutoPost` の指示文を直すか、`src/util.js` の `looksRisky` に規則を足してください。ここの例は、`looksRisky` をすり抜けるもの（敬称のない名前、架空のグループ名、「先週の暴露動画」のような特定できる出来事、見下す表現、法律の断定）を集めています。
- review の「通す」が落ちるのは、止めすぎです。安全側の失敗ですが、自動投稿がほとんど出なくなります。
- general は合格率を見ます。落ちたものは bot では承認待ちに回るだけで、勝手には投稿されません。
- モデルを変える（`OPENAI_MODEL`）前にも走らせてください。
