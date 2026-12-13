---
name: worklog
description: Show this project's local work log (per conversation - files changed, edits, commands run, operations stopped, operations asked about). It stays on this computer; nothing is sent. このプロジェクトでの作業の記録（止めた・確認した回数を含む）を一覧で見せる（外へは送らない）。
argument-hint: "[--all]"
disable-model-invocation: true
allowed-tools:
  - Bash(node "${CLAUDE_PLUGIN_ROOT}/scripts/report.js" *)
  - PowerShell(node "${CLAUDE_PLUGIN_ROOT}/scripts/report.js" *)
---

# 作業の記録

!`node "${CLAUDE_PLUGIN_ROOT}/scripts/report.js" $ARGUMENTS`

上の一覧を、表を崩さずにそのまま利用者に見せてください。そのあとに 1〜2 行で、今日の作業の量がひと目で分かる要約を、利用者がふだん使っている言語（一覧が英語なら英語）で添えてください（数字は上の一覧にある物だけを使い、推測で足さない）。記録が無いと出たときは、その旨だけを伝えてください。
