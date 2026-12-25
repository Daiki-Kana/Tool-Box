# WebSlideSwitch インストーラ作成ガイド (Windows / macOS)

このフォルダには、Python / PySide6 / Node.js 本体を同梱した **スタンドアロン型インストーラ** を生成するための構成が入っています。エンドユーザーは Python や Node.js を個別にインストールせずに利用できます。

## 自動ビルド（推奨：GitHub Actions）

現在の作業環境が Linux の場合でも、GitHub Actions 上の `windows-latest` / `macos-latest` ランナーで両 OS のインストーラを自動ビルドできます。

### 手動実行（テストビルド）
1. GitHub リポジトリの **Actions** タブを開く
2. **Build Installers (Windows & macOS)** を選択
3. **Run workflow** を実行
4. 完了後、以下の Artifact をダウンロードできます
   - `WebSlideSwitch-Windows-Installer` (`WebSlideSwitch-Setup-Windows.exe`)
   - `WebSlideSwitch-macOS-Installer` (`WebSlideSwitch-macOS.dmg`)

### リリース発行（タグプッシュ）
```bash
git tag v1.0.0
git push origin v1.0.0
```
GitHub Release が自動作成され、`.exe` と `.dmg` の両方が添付されます。

## 初回起動時の注意（未署名ビルド）

コード署名証明書を適用していない場合、初回起動時に OS の警告が表示されます。

- **Windows (SmartScreen)**: 「詳細情報」→「実行」
- **macOS (Gatekeeper)**: `WebSlideSwitch.app` を右クリック（または Ctrl+クリック）→「開く」
- **macOS (スライド操作)**: 「システム設定」→「プライバシーとセキュリティ」→「アクセシビリティ」で `WebSlideSwitch` を許可してください。

## 構成ファイル

- `installer/generate_icons.py` : Windows (`.ico`) / macOS (`.iconset`) アイコン自動生成
- `installer/WebSlideSwitch.spec` : PyInstaller 設定（macOS は `LSUIElement: true` でメニューバー常駐）
- `installer/windows/WebSlideSwitch.iss` : Inno Setup 6 インストーラ定義（日本語 / 英語・自動起動選択可）
- `installer/macos/build_dmg.sh` : macOS `.app` パッケージング・署名・`.dmg` 作成スクリプト
- `.github/workflows/build-installers.yml` : 自動ビルド & リリースワークフロー
