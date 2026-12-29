# Repository Guidelines

## プロジェクト概要

**Friday** (FRIDAY、Fleet Remix System — Day One) は、命題に応じて AI エージェントを編成し、作業を実行・検証するローカルアプリです。

## 設計原則

- 命題から必要な能力を判断します。特定の題材に依存する分岐、プロンプト、固定テンプレート、専用ロールは追加しません。
- Strategy は分担と通信を決めます。対応できる命題は制限しません。Single では途中参加を認めません。
- Manager が予算を配分し、Observer が戦略に沿って支出と改善を監査します。
- 共有ツールの作成・改善は Manager 経由で ToolMaker に依頼し、Verifier が独立して検査します。

## ソースコードと設定

- 計画と見積もりは `src/planning/`、編成と通信は `src/fleet/`、実行制御は `src/runtime/` にあります。
- 役割別の処理は `src/agents/`、OpenAI Agents SDK とモデル選択は `src/models/`、ツールは `src/tools/` にまとめます。
- Auto の判定を調べるときは、命題の分類を `src/fleet/taxonomy.ts`、実モデルによる候補比較を `src/agents/strategy-advice.ts` で確認します。
- 管制画面は `web/`、ロゴは `web/branding/`、レポートは `src/reporting/` にあります。生成先の `dist/` は直接編集しません。

役割・編成・モデルの設定は `config/` で管理し、TypeScript に重複定義しません。履歴が参照する役割 ID は維持し、表示名は `name` で変更します。

| ファイル | 管理する内容 |
| --- | --- |
| `config/agents.yaml` | 役割、能力、権限、個体数、Observer の監査方針 |
| `config/fleet-strategy.yaml` | 組織構造、協調方法、命題の分類語彙 |
| `config/model-policy.yaml` | 優先モデル、能力別の推論量と判定観点 |
| `config/openai.json` | モデルの単価、トークン上限、対応機能 |

## 開発コマンド

動作環境と初期設定は [README.md](README.md) を参照します。以下はリポジトリのルートで実行します。

| コマンド | 用途 |
| --- | --- |
| `task setup` | 依存パッケージと Playwright 用 Chromium をインストール |
| `task start` | 管制画面を起動 (`http://127.0.0.1:8787/`) |
| `task plan -- --mock '議事録を英訳してください'` | 外部推論なしで編成と予算を確認 |
| `task build` | 型検査後に画面を `dist/web/` に出力 |
| `task taxonomy:check` | 設定間の参照を検査 |
| `task test` | 外部モデルを呼ばずに全テストを実行 |
| `task check` | 整形・型・設定を検査して全テストを実行 |

## コーディング規約

- TypeScript の strict モードと Prettier (空白 2 文字、シングルクォート、行幅 120 文字) を使います。関数・変数は camelCase、型は PascalCase、ファイル名は kebab-case にします。
- 文書と画面の説明は日本語のですます調で書き、括弧は半角にします。

## テストと完了条件

- テストは `node:test` で記述し、`tests/<機能名>/*.test.ts` に置きます。不具合修正には修正前の問題を再現する回帰テストを追加します。
- 実装を変更したら関連テスト (例 `node --test tests/fleet/mission.test.ts`) を実行し、`task check` の合格を確認します。画面変更では `tests/web/` の Playwright テストで対象の操作を確認します。
- 設定だけを変更したら `task taxonomy:check` と関連テストを実行します。文書だけの場合はリンク、パス、コマンドを実際の構成と照合します。
- 完了前に依頼内容と差分を照合し、未追跡ファイルも確認します。変更内容、検証結果、未検証の項目と理由を報告します。

## セキュリティと操作制限

- 検証は原則モックで行います。実モデルでは推定や質問も課金対象です。承認済みの予算・時間・検索範囲を守ります。
- OpenAI API キーは `task key:set` で macOS キーチェーンに登録し、`.env` やログに残しません。
- `task models -- --dry-run` は外部に接続して差分を確認します。推論や設定の保存は行いません。`task models` で `config/openai.json` を更新すると、停止中の実行を再開できない場合があります。更新前に再開予定を確認します。
- 作業前に `git status --short` で既存の変更を確認し、依頼と無関係な変更を上書きしません。
- `data/` の資料と `.friday/` の実行履歴は依頼なく変更・削除せず、コミットにも含めません。テストには `tests/fixtures/` や一時ディレクトリを使います。

## ブランチ・コミット・プルリクエスト

PR 用のブランチ名は `type/短い説明` の形式にします。主な変更種別に合わせて、新機能は `feat/`、不具合修正は `fix/`、文書は `docs/`、テストは `test/`、リファクタリングは `refactor/` で始めます。

コミットメッセージは Conventional Commits に従い、件名を `type(scope): 変更内容` の形式で書きます。変更対象を示す `scope` は省略できます。破壊的変更は `feat(fleet)!:` のように `!` で示します。

| PR 用ブランチ名 | コミット件名 |
| --- | --- |
| `feat/compare-fleet-strategies` | `feat(fleet): 編成候補の比較を追加` |
| `fix/resume-double-charge` | `fix(runtime): 再開時に費用が二重計上される問題を修正` |
| `docs/update-setup` | `docs: セットアップ手順を更新` |

PR には目的、関連 Issue、検証手順と結果を記載します。

- PR 専用の画像・動画・ログ・生成レポートなどは Git 管理外の場所 (例 `tmp/pr/`) に出力し、コミットしません。README や利用ガイドなどの恒久的な文書から直接参照する画像は引き続き Git で管理します。
- 共有前に資料から機密情報を除きます。画面変更では、変更前後の画像を PR 本文に添付するか、再現可能な CI で生成して GitHub Actions の Artifact に保存します。
- Artifact の[保存期間](https://docs.github.com/ja/actions/how-tos/manage-workflow-runs/download-workflow-artifacts)は既定で 90 日です (設定により変わります)。期限後も確認できるよう、PR 本文にワークフロー実行へのリンクと再生成手順を記載します。
- 添付も CI も利用できない場合は、変更前後の画面を再現する手順を PR 本文に記載します。
