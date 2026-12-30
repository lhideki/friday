# Friday

## 概要

Friday (Fleet Remix System — Day One) は、依頼に応じて AI エージェントを自動編成し、作業の実行から成果物の検証までを行うローカルアプリです。

- **編成方式の自動選択** — 依頼に合う編成方式を 13 種類から選びます。手動でも指定できます。
- **作業ごとのモデル選択** — 各作業に必要な能力に応じて AI モデルを割り当てます。
- **予算と時間の管理** — 実行前に費用と所要時間を見積もり、予算と時間の上限を設定できます。
- **作業の並列実行** — 売上報告書の執筆とデータ分析のように、分担できる作業を同時に進めます。
- **進捗の可視化** — Fleet Pipeline で各担当の進捗と成果の受け渡しを追えます。
- **エージェントとの対話・介入** — 実行中や完了後にフリート全体や個別のエージェントへ質問できます。実行中には追加指示を与え、作業の進め方を調整できます。
- **成果物の検証** — 成果物が要件を満たすかを検査し、必要に応じて予算と時間の範囲内で修正と再検査を行います。

![Fleet Pipeline の編成例。売上報告書の執筆と分析を並行して進め、統括責任者が結果をまとめて検証担当に渡します。](docs/images/friday-concept.png)

## 動作イメージ

![Fleet Pipeline で執筆と分析を並行して進め、統括責任者が成果をまとめ、検証担当が検査結果を渡す様子です。](docs/images/friday-demo.gif)

## 動作環境

- macOS
- Node.js 24.4.0 以上と npm
- [Task](https://taskfile.dev/) v3
- OpenAI API キー (実モデルの利用に必要です)

## インストールと初期設定

リポジトリのルートで次のコマンドを順に実行します。

```sh
task setup
task key:set
```

`task setup` は依存パッケージと Playwright 用の Chromium をインストールします。`task key:set` で OpenAI API キーを入力すると、macOS のキーチェーンに保存されます。登録状況は `task key:status` で確認できます。

## 使い方

`task start` でサーバーを起動し、ブラウザーで [管制画面](http://127.0.0.1:8787/) を開きます。起動後に API キーを登録・変更した場合は、サーバーを再起動してください。

**実行前の推定やエージェントへの質問にも OpenAI API の利用料金がかかります。**

1. 「MISSION / 命題」に依頼内容を入力します。必要に応じて「添付」から資料を追加します。
2. 「STRATEGY / 編成方式」で Auto または任意の編成方式を選びます。予算に上限がある場合は「BUDGET / 予算 USD」に入力します。
3. 「推定」を押し、編成案、費用、時間上限を確認します。「予算の内訳」には作業ごとの見積もりが表示されます。
4. 「実行」を押します。条件変更後や推定前は「推定して実行」で、最新の条件を推定してから実行確認へ進めます。確認画面が表示されたら、初回の推定費用と予算上限を確認し、「費用を確認して実行」を押します。
5. Fleet Pipeline で作業の進捗を追います。完了後は「レポートを開く」から検査結果を確認し、実行レポートを Markdown または PDF で保存できます。Reporter は命題と成果の根拠から報告書の見出し・本文・表・流れ図・比較グラフ・検査画面の配置を選びます。構成の生成は実行前の見積もりに含まれ、検証記録や原資料を置き換えません。非公開の添付データを報告担当に追加送信せず、利用可能な予算や根拠が不足する場合は検証済みの成果に基づく従来の報告書を保存します。

### ローカル操作の模擬実行

`task demo:local` では、手順の選択を模擬し、メモリ内の一時設定を実際に読み書きします。API キーは不要です。指定した初期状態から毎回開始し、終了時に設定と履歴を破棄します。通常の `task mission` や管制画面に書き込み権限は追加されません。

```sh
task demo:local -- --strategy=single --mode=read
task demo:local -- --strategy=hierarchical --mode=ensure --initial=on
task demo:local -- --strategy=single --mode=perform --initial=on
```

- `read` は現在の値を読みます。`ensure` は希望どおりなら変更を省略し、`perform` は既に値が一致していても指定した操作を実行します。
- 初期値は `--initial=off`、変更先は `--target=on` が既定です。それぞれ `off` と `on` を指定できます。`read` では変更先を指定しません。
- 出力の `receipt.calls` は前後の検査を含む操作回数、`changes` は変更を試みた回数、`confirmed` は実行記録と再読取の両方を確認できた回数です。変更が不要だった件数は `already` に入ります。
- `task demo:local -- --mode=perform --external` では外部の予定イベントが同じ値に変更します。実行担当の記録がないため、`unattributed` として失敗し、終了コードがゼロ以外になります。
- `task demo:local -- --mode=perform --calls=2` では変更前、変更、変更後の3回の枠が足りず、操作を始めずに失敗します。`--calls` で通常の上限を下げられます (読取は1、変更は1から3)。
- `explanation` に検査結果を表示します。操作の試行や受け付けだけでは、依頼が達成されたとは限りません。変更の途中で停止した場合は再送の前に記録と状態を確認してください。

[実装例](scripts/demo-local.ts) の `Runtime.startLocal` は信頼するホストが使い捨ての環境、対象と引数ごとの権限、操作記録と確認方法を指定したときだけ使えます。モデルの出力やアプリの応答を実行許可の根拠にはできません。手順選択に有料の推論を使う場合は、ホスト側で事前の費用予約と精算が必要です。操作の照合だけで回答全体の正確さは判定できません。

計画の実行可否は宣言された前提に基づく下限の検査です。途中で前提が分かった場合、最初の変更前に限り必要な読取を追加できます。取得時に切れた結果は手掛かりに限ります。入力枠で省略された結果は操作を再送せずに再表示できます。再表示は判断を1回消費します。ホストが開示を許可した場合のみ、完全な読取の全部または出典位置付きの抜粋を回答担当に渡します。

### ライブ観測

EVENT STREAM の LIVE 行は、実モデルが返した途中出力や公開推論要約、検索状況です。監査イベントとは分離し、直近240行を一時的に保持します。再生・監査JSON・費用集計には含めません。推論要約が返らないモデルや判定APIでは、従来のイベントを表示します。管制画面の実行時のみ既存の推論呼び出しをストリーミングで受信し、利用量は確定応答で精算します。推論要約が追加される場合は利用量に含まれます。

## Fleet Strategy (編成方式)

編成方式は 13 種類あります。どの方式でも同じ依頼を扱えますが、作業の分担、情報を共有するタイミング、成果のまとめ方が異なります。選択を任せる場合は Auto を使います。

たとえば、複数の案を比較するとき、途中で互いの案を読んで改善するなら **スウォーム型**、各案を独立に作って最後に比べるなら **独立並列型** を選びます。

| 編成方式           | 設定 ID        | 概要                                                                               | 出典                                                                               | 出典の概要                                                                                                 |
| ------------------ | -------------- | ---------------------------------------------------------------------------------- | ---------------------------------------------------------------------------------- | ---------------------------------------------------------------------------------------------------------- |
| Auto (自動選択)    | `auto`         | 依頼内容と実行条件に合う編成方式を自動で選びます。                                 | —                                                                                 | —                                                                                                         |
| 単一構成           | `single`       | 1 体の総合担当が調査と作業を順に進めます。途中参加はなく、固定試験は別に行います。 | [Kim ほか][scaling]                                                                | 単独で作業する場合と、複数のエージェントが協調する 4 方式の性能を比較しています。                          |
| 階層型             | `hierarchical` | 責任者が作業を割り振り、各担当の成果を統合して最終判断します。                     | [Horling & Lesser][organizations]、[Magentic-One][magentic]、[Anthropic][patterns] | Horling と Lesser は階層組織を、ほかの 2 文献は統括役による作業の分解と委譲を解説しています。              |
| スウォーム型       | `swarm`        | 対等な担当が別々の案を出し、互いの前提を確かめながら矛盾を解消します。             | [Tran ほか][collaboration]                                                         | エージェント同士の協調を、対等な関係での直接通信や統括役を介した連携などに分類しています。                 |
| フェデレーション型 | `federated`    | 班ごとに作業を分担し、各班の代表が仕様をすり合わせて成果をまとめます。             | [Horling & Lesser][organizations]                                                  | 各集団の代表が窓口となり、メンバーの能力や依頼内容を他の集団に伝える仕組みを解説しています。               |
| 共同チーム型       | `team`         | 各担当が確認結果を持ち寄り、共通の目標に照らして合意点をまとめます。               | [Horling & Lesser][organizations]                                                  | 目標や計画を共有し、個々の判断がチーム全体に及ぼす影響を考慮する仕組みを扱っています。                     |
| 臨時連合型         | `coalition`    | 必要な専門知識を持つ担当が一時的に集まり、分担した成果をまとめます。               | [Horling & Lesser][organizations]                                                  | 特定の目的のために結成し、役割を終えると解散する組織を解説しています。                                     |
| ホラーキー型       | `holarchy`     | 各班が成果をまとめて上位の班に渡し、同じ手順を繰り返して段階的に統合します。       | [Horling & Lesser][organizations]                                                  | 自律的に活動する集団が、より大きな集団の一員にもなる入れ子構造を解説しています。                           |
| マトリクス型       | `matrix`       | 職能別の責任者と案件全体の責任者が、双方の要件を照合して優先順位を調整します。     | [Horling & Lesser][organizations]                                                  | 一人の担当が複数の責任者から指示を受け、異なる目標を調整する組織を扱っています。                           |
| 市場型             | `market`       | 必要な能力を持つ候補から見積もりを集め、費用を比較して担当を決めます。             | [Horling & Lesser][organizations]、[Contract Net][contract]                        | Horling と Lesser は市場での競争を、Contract Net は入札と交渉で作業を割り当てる手順を扱っています。        |
| 関心別集団型       | `congregation` | 関心や能力が共通する担当をグループに分け、成果を必要な担当にだけ配信します。       | [Horling & Lesser][organizations]                                                  | 能力が似ている、または互いに補い合えるエージェントが集まり、協力相手を探す仕組みを扱っています。           |
| 社会型             | `society`      | 参加者の能力と権限を確認し、共通の規則に従って成果を統合します。                   | [Horling & Lesser][organizations]                                                  | 参加者が自由に出入りする組織で、共通の規則が果たす役割を論じています。                                     |
| 独立並列型         | `independent`  | 各担当が互いの途中結果を見ずに回答を作り、集約担当が各案の根拠を比較します。       | [Kim ほか][scaling]、[Anthropic][patterns]                                         | Kim ほかは独立並列型の性能を評価し、Anthropic は同じ課題を並列に解いて回答を集める方法を紹介しています。   |
| 複合型             | `hybrid`       | 責任者が設計と統合を担い、作業中は担当同士で途中結果を照合します。                 | [Horling & Lesser][organizations]、[Kim ほか][scaling]                             | Horling と Lesser は組織形態の併用を、Kim ほかは中央の統括と担当間の連携を組み合わせた構成を扱っています。 |

## CLI で公開情報を1回調べる

単一構成と階層型のどちらでも、命題とは別に公開の検索語を指定できます。モックで計画を確認する例です。

```bash
task plan -- --mock --strategy=single --search-topic='大気 光 散乱' 'なぜ空は青いのですか？'
```

`--search-topic` は `task plan` と `task mission` で使えます。検索語は文字、数字、空白、ハイフンを使って240文字以内で指定します。公開できる語だけを入力してください。検索用モデルには指定語と調査の観点を渡し、命題の全文、担当への追加指示、添付を含めません。ほかの担当は通常どおり命題を受け取ります。外部調査を禁止する指示や複数回の検索依頼と競合すると、計画が保留になります。

`task mission` は実モデルを使い、見積もり、検索、推論の費用がかかります。実行前に予算と時間を確認してください。オプションを省略した場合の検索条件は変わりません。

## モデル設定の更新

`task models` は、登録した API キーで利用できるモデルについて、`config/openai.json` の標準単価とトークン上限を OpenAI の公式資料と照合します。次のコマンドはいずれも外部に接続しますが、モデルによる推論は行いません。

**設定を更新すると、停止中の実行を再開できなくなる場合があります。** 再開予定がある場合は、先に差分だけを確認してください。

| コマンド | 動作 |
| --- | --- |
| `task models -- --dry-run` | 差分を表示し、設定は保存しません。 |
| `task models` | 差分を表示し、確認時に `y` を入力すると保存します。 |
| `task models -- --update` | 確認を省略して差分を保存します。 |

変更は `config/openai.json` に保存され、次回のサーバー起動時に反映されます。

## テスト

| コマンド | 検査内容 |
| --- | --- |
| `task check` | コードの書式、型、設定間の参照を検査し、全テストを実行します。 |
| `task test` | 全テストを実行します。 |
| `task taxonomy:check` | 役割、編成方式、モデル設定の参照関係を検査します。 |

## フォルダ構成

```text
friday/
├── config/                  # 設定ファイル
│   ├── agents.yaml          # エージェントの役割、権限、個体数、予算管理
│   ├── fleet-strategy.yaml  # フリートの編成戦略と協調方法
│   ├── model-policy.yaml    # モデルの選択方針と推論量
│   └── openai.json          # OpenAI モデルの対応機能と単価
├── docs/images/             # 概念図と動作イメージ
├── src/                     # フリートの編成、実行、検証、報告
├── web/                     # 命題の入力、進捗の可視化、レポート表示
├── tests/                   # 自動テストとテスト用データ
└── scripts/                 # 画面のビルド用スクリプト
```

ローカルのデータセットを使う場合は `data/catalog.yaml` に登録します。実行履歴は `.friday/` に自動保存されます。どちらも Git の管理対象外です。

## 参考文献

- Bryan Horling, Victor Lesser. [A Survey of Multi-Agent Organizational Paradigms][organizations] (PDF)
- Adam Fourney ほか. [Magentic-One: A Generalist Multi-Agent System for Solving Complex Tasks][magentic]
- Anthropic. [Building Effective Agents][patterns]
- Khanh-Tung Tran ほか. [Multi-Agent Collaboration Mechanisms: A Survey of LLMs][collaboration]
- R. G. Smith. [The Contract Net Protocol: High-Level Communication and Control in a Distributed Problem Solver][contract] (PDF)
- Yubin Kim ほか. [Towards a Science of Scaling Agent Systems][scaling]

## ライセンス

Friday には [MIT License](LICENSE) を適用します。

[organizations]: https://mas.cs.umass.edu/Documents/bhorling/horling-paradigms.pdf
[magentic]: https://arxiv.org/abs/2411.04468
[patterns]: https://www.anthropic.com/research/building-effective-agents
[collaboration]: https://arxiv.org/abs/2501.06322
[contract]: https://publications.gc.ca/collections/collection_2025/rddc-drdc/D68-18-2-1982-eng.pdf
[scaling]: https://arxiv.org/abs/2512.08296
