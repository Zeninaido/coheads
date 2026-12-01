# 日本語検索の評価

## 意味で探す（30問、#13）

架空の3案件（新人研修・C社・連載）の資料とひとことメモ54件（`memory_set.json`）に、30問を投げる。多くは資料と言葉が重ならない言い換え。実際の検索（searchMemory）を、言葉だけ（モデルなし）と、言葉＋意味（モデルあり）で比べる。探す範囲は質問の案件だけ。結果は `memory_search_results.md`。

```bash
cd core && bun ../eval/search/run_memory_search.ts          # 表を出す
cd core && bun ../eval/search/run_memory_search.ts --save   # memory_search_results.md に書く
```

| | 1位が正解 | 上位3件に正解 |
| --- | --- | --- |
| 言葉だけ | 13/30 | 24/30 |
| 言葉＋意味 | 19/30 | 28/30 |

## キーワード検索の比較（12問）

架空の資料（`corpus/`、7件）に、自然な日本語の質問12問を投げ、正解の資料が上位3件に入るかを比べた。P-01（検索はコアが pg_bigm で持つ）の根拠。結果は [docs/spec-changes.md](../../docs/spec-changes.md) の P-01。

| ファイル | 中身 |
| --- | --- |
| `memory_set.json`、`run_memory_search.ts`、`memory_search_results.md` | 意味で探す評価（54件・30問、#13） |
| `queries.json` | 12問と正解の資料 |
| `run_search_eval.py` | pg_bigm と gbrain のキーワード検索の比較（PostgreSQL が要る） |
| `run_embed_eval_mac.py` | キーワード（bigram）、埋め込み、ハイブリッドの比較（Ollama が要る） |
| `search_results.json` | 比較の結果 |
| `marks.json`、`run_marks.ts` | ［旧い］の印が、同じ件の後の決め事にだけ付くか（架空の新人研修の案件、SC-40）。メモは実際のひとことメモの形で書く（SC-43）。`cd core && bun ../eval/search/run_marks.ts [境目 ...]`。モデルは `~/.coheads/models` のものを使う |

## 意味検索を比べる（Mac、Ollama）

標準ライブラリだけで動く。PostgreSQL は要らない。

```bash
ollama pull qwen3-embedding:0.6b
python3 eval/search/run_embed_eval_mac.py
```

モデル名が違う場合は `OLLAMA_EMBED_MODEL=<名前>` を付ける。結果は `eval/search/embed_results.json`（コミットしない）。

## PostgreSQL 側の比較を回し直す

PostgreSQL＋pg_bigm を用意する（`cd docker && docker compose up -d`、ポート 5433。Mac では未確認）。

```bash
pip install "psycopg[binary]"
GBRAIN_HOME=<gbrainの作業用ディレクトリ> python3 eval/search/run_search_eval.py
```

gbrain は、`corpus/` を取り込んだ作業用の brain を使う（`gbrain init --pglite` → `gbrain import corpus --no-embed`）。普段使っている brain には取り込まない。

コアの自動テストを PostgreSQL で回すときは `cd core && SB_ENGINE=postgres SB_DATABASE_URL=postgres://postgres@127.0.0.1:5433/sbcore bun test`。
