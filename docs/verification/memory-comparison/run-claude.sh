#!/bin/zsh
X=$1; i=$2; Q=$(sed -n ${i}p $X/questions.txt)
MEM="以下は、このリポジトリの CLAUDE.md（開発者が書いて、変わったら書き直している記憶のファイル）です。

$(cat $X/work-file/CLAUDE.md)"
( cd $X/work-file && claude -p "$Q" --strict-mcp-config --setting-sources project --tools '' --append-system-prompt "$MEM" --max-turns 1 --output-format json > $X/out/B1-q$i.json 2>$X/out/B1-q$i.err ) &
( cd $X/work-coheads && claude -p "$Q" --mcp-config $X/mcp.json --strict-mcp-config --setting-sources project --tools '' --allowedTools mcp__coheads__get_context,mcp__coheads__get_document --max-turns 6 --output-format json > $X/out/A1-q$i.json 2>$X/out/A1-q$i.err ) &
wait
