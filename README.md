# Friday

## 概要

Friday (Fleet Remix System — Day One) は、依頼に応じて AI エージェントを自動編成し、作業を実行・検証するローカルアプリです。

## 動作環境

- macOS
- Node.js 24.4.0 以上、npm
- [Task](https://taskfile.dev/) v3
- OpenAI API キー (通常の利用に必須)

API キーが未登録の場合はモックで起動します。処理の流れは確認できますが、実モデルの応答や生成した成果物の品質は検証できません。

## インストール

1. `task setup` で依存パッケージと画面テスト用の Chromium をインストールします。
2. `task key:set` で OpenAI API キーを macOS のキーチェーンに登録します。

## 使い方

`task start` を実行し、ブラウザーで [Friday](http://127.0.0.1:8787/) を開きます。

OpenAI API の利用には料金がかかります。実行前の推定やエージェントへの質問も課金対象です。

### モデル設定の更新

`task models` で API キーから参照できる登録モデルを公式資料と照合します。差分を確認して `y` を入力すると、`config/openai.json` の標準単価とトークン上限を更新します。差分の確認だけなら `task models -- --dry-run`、確認なしで反映する場合は `task models -- --update` を使います。変更は次回起動時に反映されます。

## テスト

`task check` でコードの検査とテストを実行します。設定だけを検査するには `task taxonomy:check` を使います。

## フォルダ構成

```text
friday/
├── config/                  # 設定ファイル
│   ├── agents.yaml          # エージェントの役割、権限、個体数、予算管理
│   ├── fleet-strategy.yaml  # フリートの編成戦略と協調方法
│   ├── model-policy.yaml    # モデルの選択方針と推論量
│   └── openai.json          # OpenAI モデルの対応機能と単価
├── src/                     # フリートの編成、実行、検証、報告
├── web/                     # 命題の入力、進捗の可視化、レポート表示
├── tests/                   # 自動テストとテスト用データ
└── scripts/                 # 画面のビルド用スクリプト
```

ローカルのデータセットを使う場合は `data/catalog.yaml` に登録します。実行履歴は `.friday/` に自動保存されます。どちらも Git の管理対象外です。

## ライセンス

Friday には [MIT License](LICENSE) を適用します。
