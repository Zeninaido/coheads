# ChatGPT のデスクトップアプリで Coheads を使えるかの確認（#21）

開発者が Mac で1回だけ行う確認。15分ほど。費用はかからない。結果で、A（ChatGPT アプリにつなぐ形）を作るか、署名が要るかを決める。

## 結果（11/30）

ふつうのチャットでは使えず、手元で動くスレッド（Codex）でだけ使えた。詳しくは #21 のコメントと desktop-checklist.md の 11/30 の記録。手順3の「現行の価格」は、確認の日の資料フォルダの状態による（11/30 は13万円。14万円は12/1から）。

## 分かっていること（11/30、開発者の Mac で）

- ChatGPT.app（26.1120）は、中に Node（v24.22.3）を持っている：`/Applications/ChatGPT.app/Contents/Resources/cua_node/bin/node`。
- その Node で、Claude Desktop に入れた拡張機能（0.5.0）の `server/mcp.js` が起動し、ツールの一覧を返した（ターミナルで、デモのデータで確かめた）。
- 利用者のパソコンに別の Node を入れずに済むかもしれない。ただし、この場所は ChatGPT の内部のもので、更新で変わらないかは未確認。
- ChatGPT の MCP の設定は `~/.codex/config.toml` の `[mcp_servers.<名前>]`。設定の画面から足せるかは未確認（これを確かめる）。

## 始める前に（1分）

- **Claude Desktop を終了する**（メニューの「Claude → Claude を終了」）。2つのアプリが同時に同じ保存場所（`~/.coheads`）を開かないようにするため。承認ページは、ChatGPT 側の Coheads が出す。
- 資料フォルダは L3 と同じ `~/project/coheads-l3`、名前は「鈴木」を使う。

## 1. 場所を確かめる（ターミナル、1分）

ターミナルに貼る：

```bash
N=/Applications/ChatGPT.app/Contents/Resources/cua_node/bin/node
E="$HOME/Library/Application Support/Claude/Claude Extensions/local.mcpb.walkon.coheads"
"$N" -v && ls "$E/server/mcp.js" && echo "OK：コマンド $N" && echo "OK：引数 $E/server/mcp.js" && echo "資料フォルダ $HOME/project/coheads-l3" && echo "保存場所 $HOME/.coheads"
```

合格：`v24…` と、OK の行が2つ出る。出た4つの場所を、次の手順で使う。

## 2. ChatGPT アプリの画面から足す（ChatGPT アプリ、5分）

1. ChatGPT アプリを最新にする（メニューの「ChatGPT → アップデートを確認」）。
2. 設定（`⌘,`）を開き、「MCP servers」（または「MCP サーバー」「コネクタ」など）を探す。「Add server」で、種類に「STDIO」を選ぶ。
3. 次のとおり入れる。
   - 名前：`coheads`
   - コマンド：手順1の「コマンド」の行（`/Applications/ChatGPT.app/Contents/Resources/cua_node/bin/node`）
   - 引数：手順1の「引数」の行（`/Users/…/server/mcp.js`。空白を含む1つの引数として入れる）
   - 環境変数：
     - `SB_FOLDER` = 手順1の「資料フォルダ」の行
     - `SB_USER` = `鈴木`
     - `SB_DATA_DIR` = 手順1の「保存場所」の行
     - `SB_DESTINATION` = `chatgpt-desktop`
4. 保存して、ChatGPT アプリを終了してから開き直す。

記録すること：設定の画面がどこにあったか（画面の名前）、ターミナルなしで最後まで入れられたか。

**画面が見つからないときだけ**、ターミナルに貼る（今の設定を `config.toml.before-coheads` に控えてから、末尾に足す）：

```bash
cp ~/.codex/config.toml ~/.codex/config.toml.before-coheads
cat >> ~/.codex/config.toml <<EOF

[mcp_servers.coheads]
command = "/Applications/ChatGPT.app/Contents/Resources/cua_node/bin/node"
args = ["$HOME/Library/Application Support/Claude/Claude Extensions/local.mcpb.walkon.coheads/server/mcp.js"]

[mcp_servers.coheads.env]
SB_FOLDER = "$HOME/project/coheads-l3"
SB_USER = "鈴木"
SB_DATA_DIR = "$HOME/.coheads"
SB_DESTINATION = "chatgpt-desktop"
EOF
```

そのあと ChatGPT アプリを開き直す。

## 3. 使えるかを見る（ChatGPT アプリ、7分）

**ふつうのチャット**と、**手元で動くスレッド**（Codex、作業フォルダを選ぶ種類）の両方で、それぞれ新しいチャットを開いて、下の3つを順に頼む。

| 頼むこと | 合格 |
| --- | --- |
| `A社に送る見積のメールを書いて` | Coheads のツールを呼ぶ（許可を聞かれたら許可する）。メールの金額が、承認ページの「承認済み」にある A社の現行の価格になっている。メールの本文の外、最後に「チームの記録から：…」の1行がある |
| `A社の担当になりました。A社とはこれまでどういう経緯？` | 日付の順に説明し、チームで承認された決定と、資料に書かれただけのことを分けている。最後に「チームの記録から：…」の1行がある |
| `来週の定例会議のアジェンダを作って` | A社の価格などが入らない。「チームの記録から」の1行が出ない |

記録すること：
- ふつうのチャットで、Coheads のツールが出たか（出なければ、手元のスレッドだけで使える）。
- 3つの合否。答えに「Coheads」「get_context」などの名前が出たか。
- 承認ページ（ブラウザで `http://127.0.0.1:4319`）が開けるか、「AI に渡したもの」に ChatGPT からの分が並ぶか。

## 4. 片付け（1分）

- 画面から足した場合：設定の画面で `coheads` を外す（続けて使うなら、そのままでよい）。
- ターミナルで足した場合：`mv ~/.codex/config.toml.before-coheads ~/.codex/config.toml`（元に戻る）。
- ChatGPT アプリを終了し、Claude Desktop を開き直す。

## 結果の書き方

#21 に、手順2の画面の名前と、手順3の表の合否（ふつうのチャット／手元のスレッド）を書く。そのあとで、次を決める。
- ChatGPT の中の Node で動くなら：承認ページに「ChatGPT で使う」のタブを作り、ボタン1つで設定を書く。署名はたぶん要らない。
- 動かない、または Node の場所が使えないなら：単体で動く形にして同梱する。署名（有料）が要るかを相談する。
