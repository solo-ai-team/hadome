---
name: rules
description: List the operations hadome stops and which ones this project has turned off (.hadome/allow.json). hadome が止める操作の一覧と、外している物を見せる。
disable-model-invocation: true
allowed-tools:
  - Bash(node "${CLAUDE_PLUGIN_ROOT}/scripts/report.js" *)
  - PowerShell(node "${CLAUDE_PLUGIN_ROOT}/scripts/report.js" *)
---

# 止める操作の一覧

!`node "${CLAUDE_PLUGIN_ROOT}/scripts/report.js" --rules`

上の一覧を、表を崩さずにそのまま利用者に見せてください。説明は利用者がふだん使っている言語で。利用者が「どれかを外したい」と言ったときだけ、.hadome/allow.json の書き方（README の「止めたくないとき」）を説明してください。許可リストを AI の判断で書き換えないでください。
