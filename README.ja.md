<div align="center">
  <img src="docs/logo.svg" alt="Logo" width="88" height="88" />
  <h1>Information Gathering · 信息雷达</h1>
  <p><strong>カスタムルールで動くセルフホスト型の情報モニタリング：関心事を定義すれば、あとはウェブを見張ってくれる</strong></p>
  <p>ビジュアルルール · リアルタイム照合 + 定期アクティブ検索 · FTS5 全文検索 · AI 関連度判定 · 即時 / まとめ / 日次通知</p>

  ---

  <p>
    <a href="README.md">简体中文</a> · <a href="README.en.md">English</a> · <a href="README.ja.md">日本語</a>
  </p>

  <p>
    <img src="https://img.shields.io/badge/Node.js-%E2%89%A522.5-339933?logo=nodedotjs&logoColor=white" alt="Node.js" />
    <img src="https://img.shields.io/badge/SQLite-Built--in-003B57?logo=sqlite&logoColor=white" alt="SQLite" />
    <img src="https://img.shields.io/badge/React-19%20%2B%20Vite-61DAFB?logo=react&logoColor=black" alt="React" />
    <img src="https://img.shields.io/badge/License-MIT-blue.svg" alt="MIT License" />
  </p>
</div>

---

**Information Gathering** は、オープンソースの [Resource Radar（freebie-radar）](https://github.com/ZiChuanLan/freebie-radar) をベースに改造したプロジェクトです。元のプロジェクトは 100 以上の情報源から無料配布・セール・OSS・ニュースを収集・分類・配信します。本プロジェクトはそこに **カスタム監視タスク** を追加し、任意のトピックを見張れる情報レーダーにしました。

監視タスク = **ルール + 情報源の範囲 + アクティブ検索 + AI 判定 + 通知**：

- **トピックを見張る**：例「`オープンソース` かつ（`データベース` または `コンパイラ`）、`求人` を除外、48 時間以内」。全情報源の新着をリアルタイムで照合します。
- **自分から検索する**：Google / Bing ニュース、Hacker News、GitHub、Bilibili、Weibo などを設定した頻度で検索し、新しい結果を自動で取り込んで照合します。
- **ノイズを減らす**：欲しいものを一文で書くと（例「新プロジェクトの公開だけ、チュートリアルは不要」）、AI が各ヒットを採点し、低スコアは折りたたんで通知しません。「関連なし」と付けたものは反例として使われます。
- **自分のペースで受け取る**：タスクごとに即時 / まとめ / 日次ダイジェストとおやすみ時間を設定でき、Telegram・Webhook・個人チャネルに配信します。

---

## 機能

| | |
|---|---|
| **ルール** | キーワード（いずれか / すべて / 除外、単語境界、`*` 前方一致）、安全な正規表現、情報源（`rss-*` 対応）、分類、種別、タグ、ドメイン、言語、鮮度、スコアを AND / OR / NOT で自由に入れ子 |
| **3 つのエディタ** | シンプルモード、ビジュアルビルダー、JSON を相互に切り替え可能。テンプレート内蔵 |
| **正規化** | 繁体字→簡体字、全角 / 半角、大文字 / 小文字を統一してから照合 |
| **アクティブ検索** | Google ニュース（中 / 英）、Bing ニュース、Hacker News、GitHub、Bilibili、Weibo、外部検索プラグイン。永続スケジュール、ホスト別レート制限、指数バックオフ。初回実行はベースライン作成のみ |
| **プレビューとバックフィル** | 編集中にヒット候補をリアルタイム表示。保存時に直近 1 / 7 / 30 日を静かにバックフィル可能 |
| **ヒットタイムライン** | 未読 / 既読 / 関連なし / AI 折りたたみ。同一事象の複数ソース報道をまとめ、一致語を原文上でハイライト |
| **通知** | 即時 / まとめ / 日次、おやすみ時間、1 時間あたり上限、再試行。Telegram、Webhook（構造化ヒット一覧）、個人チャネル |
| **AI 関連度** | タスクの説明に対して 0–100 点で採点、しきい値で折りたたみ。OpenAI 互換 API に対応 |
| **ライブラリ検索** | FTS5 trigram 全文索引、`"フレーズ"`・`-除外`・`title:` に対応。検索条件をそのまま監視タスクとして保存 |
| **カスタム情報源** | RSS に加え、HTML リスト（CSS セレクタ）と JSON API。保存前に試し取得でプレビュー |

元のプロジェクトの機能（116 の内蔵情報源、分類とブロックリスト、マルチルート配信、外部検索、外部 DB 不要、`SITE_MODE` による単一 / 複数ユーザー運用）もそのまま使えます。

---

## クイックスタート

```bash
git clone https://github.com/30390xi/Information-gathering.git
cd Information-gathering
cp .env.example .env          # 少なくとも ADMIN_TOKEN を変更
docker compose up -d --build  # ソースからビルドして起動
```

<http://127.0.0.1:8788> を開き、`ADMIN_TOKEN` で管理エリアにログインし、サイドバーの **信息雷达**（`#radar`）から最初の監視タスクを作成します。

> `--build` を付けてください。上流の `zichuanlan/freebie-radar` イメージには監視タスク機能が含まれていません。

ソースから動かす場合は Node.js ≥ 22.5 と pnpm 10 が必要です：`pnpm install && pnpm build && pnpm start`。

## ドキュメント

ルール構文、Webhook ペイロード、API は [docs/radar.md](docs/radar.md) を参照してください（ドキュメントは主に中国語です）。そのほか [機能一覧](docs/features.md)、[デプロイ](docs/deploy.md)、[変更履歴](CHANGELOG.md)。

---

## ライセンスと謝辞

- 公開されているウェブページと API のみを集約します。各サイトの利用規約を守り、適切な取得頻度で運用してください。
- [MIT License](LICENSE) で公開し、元のプロジェクトの著作権表示を保持しています。
- [ZiChuanLan/freebie-radar](https://github.com/ZiChuanLan/freebie-radar)（MIT）をベースにしています。原作者とコントリビューターに感謝します。
- 外部検索は [SearchGal](https://github.com/Moe-Sakura/SearchGal)（AGPL-3.0）、[PanSou](https://github.com/fish2018/pansou)（MIT）、[SearXNG](https://github.com/searxng/searxng)（AGPL-3.0）の API を HTTP で呼び出すだけで、コードは含みません。
