# 自分使い

Coheads の開発そのものを1つの案件にして、開発者がふだんの開発で使う。手作業の確認はしない。ふだん使うことが確かめになる。M3 で公開するかは、ここで残す「役に立った回」の記録を見て決める（acceptance.md の「M3 で公開する条件」）。

## 用意してあるもの（11/30）

- 資料フォルダ：`~/project/coheads-self`。案件は「Coheads開発」の1つ。本物の開発の記録なので、リポジトリには入れない。
- 承認待ちの候補 9件（理由つき）。提案した人は「Claude（下書き）」。
- 拡張機能の資料フォルダは、Claude Code がコマンドで切り替える（下の「切り替え」）。

## 始める（開発者がすること）

1. Claude Desktop を終了して、開き直す。
2. Claude Desktop で何か1つ頼んだあと、ブラウザで `http://127.0.0.1:4319` を開き、9件を読んで「まとめて承認する」を押す。

## ふだんの使い方

- 決め事が出たら：「これを Coheads開発の決定の候補にして」と頼み、承認ページで承認する。
- 打ち合わせや考えたこと：「今の話を Coheads開発のメモに残して」。
- **役に立った回**：記録のおかげで助かったら、「今の答えが役に立った、とメモに残して。何に使い、何が助かったかも」と頼む（題に「役に立った」を入れる）。合わなかった回も同じように残し、直すものは Issue にする。
- ChatGPT などで使うときは、承認ページの「ほかの AI に貼る」から。

## 切り替え（Claude Code が行う）

設定は `~/Library/Application Support/Claude/Claude Extensions Settings/local.mcpb.walkon.coheads.json` の `userConfig`（`folder` と `user_name`）。切り替える前の内容は、同じ場所の `.before-self-use` に控えてある。

- 自分使い：`folder` = `~/project/coheads-self`、`user_name` = `Hiroto`
- L3（架空のデータ）：`folder` = `~/project/coheads-l3`、`user_name` = `鈴木`

切り替えたあとは、Claude Desktop を開き直すと効く。Claude Desktop を開いたまま書き換えたとき、終了時に設定が書き戻されないかは未確認（開き直して承認ページの「資料フォルダ」が変わっていなければ、もう一度切り替える）。
