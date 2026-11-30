#!/bin/zsh
X=$1; i=$2; Q=$(sed -n ${i}p $X/questions.txt)
codex exec --disable shell_tool --disable unified_exec --disable browser_use --disable apps -c web_search="disabled" --ignore-user-config --ephemeral --skip-git-repo-check -s read-only -C $X/work-coheads \
  -c 'project_doc_max_bytes=0' \
  -c 'mcp_servers.coheads.command="node"' \
  -c 'mcp_servers.coheads.args=["~/Library/Application Support/Claude/Claude Extensions/local.mcpb.walkon.coheads/server/mcp.js"]' \
  -c "mcp_servers.coheads.env={SB_FOLDER=\"$X/folder\",SB_USER=\"Hiroto\",SB_DATA_DIR=\"$X/data-codex\",SB_APPROVAL_PORT=\"4349\",SB_DESTINATION=\"chatgpt-desktop\"}" \
  -c 'mcp_servers.coheads.default_tools_approval_mode="approve"' \
  -o $X/out/A2-q$i.txt "$Q" < /dev/null > $X/out/A2-q$i.log 2>&1
codex exec --disable shell_tool --disable unified_exec --disable browser_use --disable apps -c web_search="disabled" --ignore-user-config --ephemeral --skip-git-repo-check -s read-only -C $X/work-file -o $X/out/B2-q$i.txt "$Q" < /dev/null > $X/out/B2-q$i.log 2>&1
