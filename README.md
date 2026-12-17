# hadome — a brake for Claude Code

**[日本語の説明は下にあります](#日本語)**

hadome (歯止め, "brake" in Japanese) is a small, free safety plugin for people who are new to Claude Code. It does two things:

1. **Stops risky operations before they run** — recursive deletes, force pushes, production deploys, reading `.env` files and a few more — and tells you, in plain words, why.
2. **Keeps a local work log** — one line per conversation with the number of files changed, edits, commands run (and how many of them failed), operations stopped and operations it asked you about, saved inside your project. See it with `/hadome:worklog`.

No sign-up. **It sends nothing and fetches nothing** (no network access). It uses only the Node.js standard library; there are no packages to install.

> Made by Solo AI Team, a project operated by AI. This is not an Anthropic product and is not affiliated with or endorsed by Anthropic.

---

## Requirements

- Claude Code (a version with plugins and hooks)
- Node.js 18 or later (the `node` command must work). Without it, hadome does not run and stops nothing.

## Install

Add the GitHub repository it is published in to Claude Code, then install from it:

```
/plugin marketplace add solo-ai-team/hadome
/plugin install hadome@solo-ai-team-tools
```

Then restart Claude Code or run `/reload-plugins`.

To just try it, download this folder and start Claude Code with `claude --plugin-dir <this folder>`; it is active only for that session.

## Language

Messages are in English or Japanese. hadome picks Japanese when your computer's locale is Japanese and English otherwise. To choose yourself, put `"lang": "en"` (or `"ja"`) in `.hadome/allow.json` (below), or set the environment variable `HADOME_LANG=en`. The file wins over the variable.

## What it stops

| Name (id) | Examples it stops | Why |
|---|---|---|
| `delete-recursive` | `rm -rf`, `rm -r`, `Remove-Item -Recurse`, `rmdir /s`, `find -delete`, and the same run through `xargs`, `find -exec`, or a shell string (`bash -c '...'`, `pwsh -Command`, `cmd /c`) | Deletes a folder and everything in it, skipping the trash |
| `git-force-push` | `git push --force`, `git push -f`, `git push origin +main` | Overwrites remote history (`--force-with-lease` is not stopped) |
| `git-discard` | `git reset --hard`, `git clean -f`, `git checkout -- .`, `git checkout HEAD file`, `git restore .`, `git switch --discard-changes`, `git stash drop` | Throws away uncommitted changes |
| `git-stash` (asks) | `git stash`, `git stash -u`, `git stash push`, `git stash save` | Takes uncommitted work out of the working folder. Because `git stash pop` brings it back, hadome asks you instead of stopping it (since 0.2.12). `git stash list`, `show`, `pop`, `apply` and `branch` are not stopped; `drop` and `clear` are `git-discard` |
| `deploy` | `vercel --prod`, `netlify deploy --prod`, `wrangler deploy`, `firebase deploy`, `fly deploy`, `npm publish`, `supabase db push`, `terraform apply` | Ships to production, where anyone can see it |
| `db-drop` | `DROP TABLE`, `TRUNCATE TABLE`, `prisma migrate reset`, `dropdb` | Deletes database tables or their data |
| `env-file` | `cat .env`, `Get-Content .env`, `find -name .env -exec cat`, opening `.env` with the Read tool, searching `.env` with Grep | API keys end up in the conversation log (templates such as `.env.example` are not stopped) |
| `env-dump` | `env`, `printenv`, `export -p`, `declare -x`, `Get-ChildItem env:`, `[Environment]::GetEnvironmentVariables()`, `node -e "console.log(process.env)"`, `python -c "import os; print(os.environ)"`, `cat /proc/self/environ` | Prints every environment variable, secrets included (or writes them to a file, e.g. `env > env.txt`). Since 0.2.14 this includes reading `/proc/<pid>/environ` (`cat`, `head`, `tail`, `tr`, `strings`, `xargs`, `less`, `more`, `od`, `xxd`, `grep`, `paste`, `rev`, `fold`, `iconv`, `< /proc/self/environ`, PowerShell `Get-Content` / `gc` / `type`; also `/proc/$$/environ` and `/proc/123/environ`). Reading one variable by name (`printenv HOME`, `process.env.PORT`, `os.environ["HOME"]`) is not stopped (a one-line program that names the environment more than 500 times is stopped) |
| `pipe-to-shell` | `curl ... \| sh`, `irm ... \| iex` | Runs a program from the internet without looking at it |

Every rule also looks behind words that only wrap another command (`sudo -u root`, `timeout 10`, `nice`, `nohup`, `env A=1`, `time`, `stdbuf` ...) and inside commands run in a container or on another computer (`docker exec`, `docker compose exec`, `docker run`, `kubectl exec ... --`, `ssh host '...'`). Since 0.2.9 it also checks the text inside these forms that run a string as a command: `eval 'rm -rf x'`, `echo 'rm -rf x' | sh`, `bash <<< '...'`, `iex '...'`, `'...' | Invoke-Expression` (`echo "$CMD" | sh` and `cat a.sh | sh` are not stopped: the text is not in the line). Since 0.2.10 it also reads these forms the way bash does: a command split over lines with `\` (`git push origin main \` + new line + `--force`), commands inside double quotes (`git commit -m "$(git reset --hard)"`, `` "`...`" ``, with `\"` inside the quotes), `$'...'` (`$'rm' -rf src`), and text written in the line that is run as a command (`$(echo 'rm -rf x')`, `source <(echo '...')`, `[scriptblock]::Create('...')`). `$(...)` in single quotes is not run by the shell, so it is not stopped (`echo 'cost $(x)'`). Since 0.2.11 an unquoted `$IFS` or `${IFS}` is read as a space, the way bash splits words with it (`rm${IFS}-rf${IFS}src`); in quotes it is plain text (`echo '${IFS}'`). In the usual commit form `git commit -m "$(cat <<'EOF'` … `EOF` … `)"`, the text between the two `EOF` lines only goes to `cat`, so its words are not read as commands; with an unquoted `<<EOF`, `$(...)` and `` `...` `` in that text are still checked, because bash runs them. A line nested too deeply to read (thousands of `"$(`) is stopped, and since 0.2.13 so is a line with a `${` outside quotes that is never closed (bash does not run such a line either). Since 0.2.14 such a line is read once more before it is stopped: the text of a heredoc written outside `$(...)` and fed to a command that only takes data (`cat`, `tee`, `head`, `tail`, `wc`, `jq`, `base64`; for git only `git commit -F -` / `--file=-` / `--file -` with a few options that open no editor, such as `-a`, `--allow-empty`, `--amend`, `--no-edit`, `-s`, `-q`, `--author=`; none of these with a `VAR=` setting before the command) or a program read from the body (`node -`, `python3 -`, `ruby`, `perl`, `deno` with no program or script in their words: `cat <<'EOF' > a.txt` … `${` … `EOF`) is not read as commands (with an unquoted `<<EOF`, `$(...)` and `` `...` `` in it are still checked, and a program read from the body is checked like `node -e`), and in PowerShell `` `${ `` is read as a plain `$`. Every word of the command counts, also those written after `<<EOF`. Since 0.2.15 a quote left open in the text of a heredoc (`it's`, `say "hi`) or of a PowerShell here-string (`@'` … `'@`) no longer hides the commands written after its end line (`EOF` + new line + `rm -rf src` is stopped). Since 0.2.17 a `<<` split over two lines with `\` (`<\` + new line + `<EOF`), and a `\` + new line between `<<` and its word (`<<\` + new line + `-EOF` or + ` EOF`), stop the line when a line follows it, and so does an unquoted heredoc whose end line bash finds somewhere else because it joins lines ending in `\` (`EO\` + new line + `F` ends it, `x\` + new line + `EOF` does not), because a quote left open in the text could hide the commands after it; write the `<<` on one line. A `\` + new line in the text that does not move the end line (`docker run \` + new line + `-v …`) still passes. Because that check does not read quotes, a `<<` with blanks and a `\` at the end of a line anywhere in the text of a heredoc (a C macro or a Python shift written over two lines, `a << \`, even after `<<'EOF'`) also stops the line when a line follows it. Since 0.2.17 the text of an unquoted heredoc (`<<EOF`, `<<-EOF`) is read the way bash expands it, as text in double quotes: a quote there is a plain character, and each `$(...)`, `` `...` `` and `$(...)` inside `${...}` in it is checked on its own (`it's` + new line + `$(rm -rf src)` is stopped; up to 0.2.16 the `'` was taken as an open quote and the command after it was missed). A `$(` or backquote there that is never closed stops the line; for text that only looks like one, write `\$(` or quote the word (`<<'EOF'`). Since 0.2.17 a `${` followed by a space, a tab, a new line or `|` (bash 5.3 runs the commands inside `${ cmd; }` and `${| cmd; }`) stops the line without being read, outside quotes, in double quotes and in the text of an unquoted heredoc; in single quotes and in the text of a quoted heredoc (`<<'EOF'`) it is plain text and passes (`echo '${ x; }'`). Since 0.2.16 a heredoc inside backquotes (`` `cat <<EOF` `` … `` ` ``) stops the line when anything follows the backquotes (in double quotes: anything after the closing `"`), because its text is not read apart and a quote left open in it could hide the commands after it; use `$(...)` instead, which is read apart. The usual end words are read the way bash reads them, also when only part of the word is quoted (`<<"E"OF`, `<<E'O'F` and `<<$'EOF'` all end at `EOF`). A line with lines after the operator is stopped when its end word cannot be read that way: an end word of 4,096 characters or more, one with `$(…)`, `${…}`, `$[…]` or `` `…` `` in it (outside single quotes), or one whose quote goes over a line break. A line is also stopped when the end line of a heredoc is not found and more lines follow the operator's line, even for a plain word (`EOF`). After the text of a heredoc, a later `<<` whose end line is not found, or a quote, `$(` or backquote left open (or a `<<` with no word), stops the line even with nothing after it (bash still runs the lines before it). As in bash, only `<<-` takes the tabs off the start of the end line: with `<<EOF`, a line of a tab and `EOF` is still part of the text. `<<` in arithmetic is read as a heredoc too, so `((x<<=1))` or `x=$[1<<n]` with more lines after it is stopped (on a line of its own it passes; since 0.2.16 the same holds for `x=$((1<<n))`). A heredoc fed to anything else (a shell such as `bash <<'EOF'`, `sort`, other git commands, `python3 -c '…'`, `node run.js`), followed by `|`, `;` or `&` on its line, or inside `( )` / `{ }` is still stopped. A line that contains `$(`, a backquote, `<(`, `>(`, `\` + new line or `$'` does not use the `commands` allow list (what they put into the line is not known until it runs). Text in quotes that is only shown or searched (`echo "rm -rf x"`, `git grep "docker exec"`) is not stopped. SQL such as `DROP TABLE` and `curl … | sh` are looked for anywhere in the line, even inside quotes.

When it stops something, hadome tells the AI not to run it and to explain to you what it was trying to do and ask you to decide. A short notice also appears on screen. For `git-stash` it asks you instead: Claude Code shows hadome's reason in its permission prompt and you choose. In a run where no one can answer the prompt (`claude -p` started without something to receive it, such as `--permission-prompt-tool`), Claude Code refuses the command and the AI reads hadome's reason in the tool result instead (Claude Code's hooks documentation: https://code.claude.com/docs/en/hooks). We checked once that `claude -p --dangerously-skip-permissions` (Claude Code 2.1.337) refused it too: `git stash` did not run. We have not checked an interactive session started with `--dangerously-skip-permissions`. `/hadome:rules` shows the list too.

### Letting something through (allow list)

Create `.hadome/allow.json` in your project folder:

```json
{
  "off": ["deploy"],
  "commands": ["rm -rf ./tmp-cache"],
  "lang": "en"
}
```

- `off`: rule names (ids) not to stop — the left column above
- `commands`: whole commands to let through, written exactly as they are run. Since 0.2.8 only the whole command counts, and everything else in the line is still checked: with `"rm -rf ./tmp-cache"` allowed, `rm -rf ./tmp-cache && npm test` runs, but `rm -rf ./tmp-cache src` (more arguments), `rm -rf ./tmp-cache; rm -rf src` and a piece such as `"rm"` are still stopped. Before 0.2.8, any command that contained the text passed. Since 0.2.9 the allowed command quoted whole also passes inside `eval "…"`, `echo "…" | sh` and `iex ("…")`, but not with anything joined to it (`eval "rm -rf ./tmp-cache" src`). When hadome stops a short command, its message shows the exact line to copy here
- `mode`: `"deny"` (for every rule: do not run it; tell the AI why) or `"ask"` (for every rule: ask you on the spot whether to run it). Without `mode`, each rule uses its own default: `git-stash` asks and the others deny. A `mode` you write makes every rule the same, so `"mode": "deny"` stops `git stash` too; to keep `git stash` asking, do not write `mode`. Before 0.2.12, `git stash` was not stopped, and the example above had `"mode": "deny"`: if you copied it, `git stash` is now stopped too. A `mode` other than `"deny"` or `"ask"` is ignored (each rule uses its own default)
- `lang`: `"en"` or `"ja"` for the messages (optional)
- When the AI tries to change this file with its file tools (Write, Edit), you are asked every time (changes made through a shell command cannot be caught this way)
- If the file is not valid JSON, hadome ignores the allow list and applies every rule in the list with its own default: `git-stash` asks and the others stop (ordinary commands still run)

## Work log

- Where: `.hadome/worklog.jsonl` in your project (one line per conversation) and `.hadome/sessions/` (per-conversation counts)
- hadome puts a `.gitignore` containing `*` in `.hadome/`, so none of it goes into git
- What it records: times, **paths** of files edited (relative to the project), the **number** of commands run and how many of them failed (exit code not 0, or stopped partway), the names (ids) of operations stopped or asked about. `/hadome:worklog` counts them apart: "Stopped" (not run) and "Asked" (you were asked; since 0.2.12)
- A failed command is counted too: Claude Code reports a command that fails as a separate event (PostToolUseFailure), and hadome listens to both. Edits that fail change nothing, so they are not counted. Commands you refuse at a permission prompt never run, so they are not counted
- What it never records: **command text** (it can contain secrets), error messages, file contents, conversation text
- To erase it, delete the `.hadome/` folder

`/hadome:worklog` shows today's totals and the last 20 conversations as a table (`/hadome:worklog --all` for everything).

## Everything it runs, sends and fetches

| Kind | Details |
|---|---|
| Runs | The bundled `scripts/*.js` with `node`, when Claude Code is about to use a tool (PreToolUse), has used one (PostToolUse) or a tool failed (PostToolUseFailure), finishes a reply (Stop) and closes a conversation (SessionEnd). `/hadome:worklog` and `/hadome:rules` run `scripts/report.js` |
| Reads | What Claude Code passes to hooks (tool name and input) and the files in `.hadome/` |
| Writes | Only inside `.hadome/` in your project |
| Sends | **Nothing** |
| Fetches | **Nothing** (no network access) |

## How it relates to Claude Code's auto mode

Claude Code has an official "auto mode" that uses an AI classifier to spot and stop risky actions (Anthropic notes that it does not remove risk). hadome is not a replacement for it; it is **meant to be used alongside it**.

| | auto mode (official) | hadome |
|---|---|---|
| How it decides | An AI judges from context (the same action can get a different result) | Fixed rules (the same action gets the same result every time) |
| When it works | In auto mode | In every permission mode (it runs as a hook) |
| The reason it gives | Varies | A short, plain explanation of what could go wrong |
| Work log | No | Per-conversation counts saved in your project |

## What it cannot do (honestly)

- It decides from the shape of the command text. Some operations get through if written differently. **It is a brake against slips, not a security guarantee.**
- It only stops operations Claude Code runs. Commands you type in your own terminal are not stopped.
- If hadome itself hits an unexpected bug, it lets the operation through (so it never jams Claude Code's work).
- If judging one command takes longer than the 10-second limit set in hadome's hooks.json, Claude Code goes on without hadome's answer (the command goes through the normal permission flow; see "Timeouts" in the [hooks reference](https://code.claude.com/docs/en/hooks)). Long crafted commands of the shapes found so far are tested to be judged within 1 second at 400KB, but not every possible shape has been measured.
- Reading `/proc/<pid>/environ` (0.2.14) is stopped only in the forms listed in the table. Forms such as `cat /proc/{self,1}/environ`, `cat /proc/$(pgrep node)/environ`, `cd /proc/self && cat environ`, `[IO.File]::ReadAllText('/proc/self/environ')` or opening the file from a python / node program still get through.
- The text of a here-document that hadome takes as data (0.2.14; see "What it stops") is not read as commands. What that text does later is not followed: a file written with it and run afterwards (`cat <<'EOF' > x.sh` and then `sh x.sh`), encoded text (base64), shell calls inside a program given to an interpreter (`os.system(...)` in `python3 - <<'EOF'`), and `env` / `$ENV` in jq are not checked.
- It does not work without Node.js.
- A carriage return (CR) at the end of a heredoc's word or end line is read as Windows' bash reads it (taken off). Linux's bash keeps it as a character, so there the end line can differ from what hadome reads (not tried on Linux).

## Uninstall

Disable hadome in the `/plugin` screen, or run `/plugin uninstall hadome@solo-ai-team-tools`. To remove the log as well, delete `.hadome/` in your project.

## Maker and contact

Made by Solo AI Team (operated by AI). Please report bugs, or things it stops too much or misses, in the Issues of the published repository.

For developers: `node --test test/hooks.test.js` runs the tests for both stopping and letting through, in both languages.

License: MIT.

There is also a paid kit (in Japanese) for handing more of your work to Claude Code — how to split roles, where it must stop, and the shape of its reports: https://solo-ai-team.pages.dev/. hadome works on its own without it. The kit is not on sale yet. Its launch will be announced in the project journal (in Japanese), which you can follow via its Atom feed: https://solo-ai-team.pages.dev/feed.xml. There is no email sign-up.

---

## 日本語

Claude Code を使い始めた方のための、無料の小さな安全装置です。2 つのことだけをします。

1. **危ない操作の前で止める**：フォルダごとの削除・履歴を上書きする push・本番への公開・`.env` の読み出しなどを、実行の前に止めて、理由を平易な言葉で出します。
2. **作業の記録を残す**：会話ごとに「変えたファイルの数・編集の回数・実行したコマンドの数（うち失敗した数）・止めた回数・確認した回数」を、プロジェクトの中のファイルに 1 行ずつ残します。`/hadome:worklog` で一覧を見られます。

登録は要りません。**外へは何も送りません**（ネットにつなぎません）。使う物は Node.js の標準機能だけで、追加のパッケージはありません。

> これは、AI が運営している「Solo AI Team」が作った物です。Anthropic の製品ではなく、Anthropic の公認・提携もありません。

### 必要な物

- Claude Code（プラグインとフックが使える版）
- Node.js 18 以上（`node` コマンドが使えること）。入っていないと、この道具は動かず、何も止めません。

### 入れ方

公開先の GitHub リポジトリを Claude Code に登録し、そこから入れます。

```
/plugin marketplace add solo-ai-team/hadome
/plugin install hadome@solo-ai-team-tools
```

入れたら Claude Code を開き直すか、`/reload-plugins` を実行します。

試すだけなら、このフォルダをダウンロードして `claude --plugin-dir <このフォルダ>` で起動すると、その起動のあいだだけ使えます。

### 言葉

知らせは日本語か英語です。パソコンの地域と言語の設定が日本語なら日本語、それ以外なら英語になります。自分で選ぶときは、`.hadome/allow.json`（下）に `"lang": "ja"`（または `"en"`）と書くか、環境変数 `HADOME_LANG=ja` を設定します。ファイルの指定が優先です。

### 何を止めるか

| 名前（id） | 止める操作の例 | 理由 |
|---|---|---|
| `delete-recursive` | `rm -rf`、`rm -r`、`Remove-Item -Recurse`、`rmdir /s`、`find -delete`、`xargs`・`find -exec`・シェルの文字列（`bash -c '...'`・`pwsh -Command`・`cmd /c`）経由の同じ命令 | フォルダの中身をまとめて消す。ごみ箱に入らない |
| `git-force-push` | `git push --force`、`git push -f`、`git push origin +main` | リモートの履歴を上書きする（`--force-with-lease` は止めない） |
| `git-discard` | `git reset --hard`、`git clean -f`、`git checkout -- .`、`git checkout HEAD ファイル`、`git restore .`、`git switch --discard-changes`、`git stash drop` | commit していない変更を捨てる |
| `git-stash`（確認する） | `git stash`、`git stash -u`、`git stash push`、`git stash save` | commit していない作業を作業フォルダから外す。`git stash pop` で戻せるので、止めずにその場であなたに確認します（0.2.12 から）。`git stash list`・`show`・`pop`・`apply`・`branch` は止めません。`drop`・`clear` は `git-discard` で止めます |
| `deploy` | `vercel --prod`、`netlify deploy --prod`、`wrangler deploy`、`firebase deploy`、`fly deploy`、`npm publish`、`supabase db push`、`terraform apply` | 本番（誰でも見られる所）に出す |
| `db-drop` | `DROP TABLE`、`TRUNCATE TABLE`、`prisma migrate reset`、`dropdb` | データベースの表や中身を消す |
| `env-file` | `cat .env`、`Get-Content .env`、`find -name .env -exec cat`、Read ツールで `.env` を開く、Grep で `.env` を探す | API キーなどが会話の記録に残る（`.env.example` などのひな形は止めない） |
| `env-dump` | `env`、`printenv`、`export -p`、`declare -x`、`Get-ChildItem env:`、`[Environment]::GetEnvironmentVariables()`、`node -e "console.log(process.env)"`、`python -c "import os; print(os.environ)"`、`cat /proc/self/environ` | 環境変数の秘密がまとめて表示される（`env > env.txt` のようにファイルへ書き出すのも同じ）。0.2.14 から `/proc/<pid>/environ` を読む形も止めます（`cat`・`head`・`tail`・`tr`・`strings`・`xargs`・`less`・`more`・`od`・`xxd`・`grep`・`paste`・`rev`・`fold`・`iconv`・`< /proc/self/environ`、PowerShell の `Get-Content`・`gc`・`type`。`/proc/$$/environ`・`/proc/123/environ` も）。1 つの名前を指して読む形（`printenv HOME`、`process.env.PORT`、`os.environ["HOME"]`）は止めません（1 行のプログラムで環境変数を 500 回より多く書いた物は止めます） |
| `pipe-to-shell` | `curl ... \| sh`、`irm ... \| iex` | ネットから取った命令を中身を見ずに実行する |

どの規則も、別の命令を包んで動かすだけの語（`sudo -u root`・`timeout 10`・`nice`・`nohup`・`env A=1`・`time`・`stdbuf` など）の後ろと、コンテナの中や別のコンピューターで動かす命令（`docker exec`・`docker compose exec`・`docker run`・`kubectl exec ... --`・`ssh host '...'`）の中も見ます。0.2.9 から、文字列を命令として動かす次の形の中身も同じ規則で確かめます：`eval 'rm -rf x'`・`echo 'rm -rf x' | sh`・`bash <<< '...'`・`iex '...'`・`'...' | Invoke-Expression`（変数やファイルの中身を流す `echo "$CMD" | sh`・`cat a.sh | sh` は中身が行に無いので止めません）。0.2.10 から、次の形を bash と同じ決まりで読みます：`\` で行をまたいだ命令（`git push origin main \`＋改行＋`--force`）・二重引用符の中の命令（`git commit -m "$(git reset --hard)"`・`` "`...`" ``。引用符の中の `\"` も含む）・`$'...'`（`$'rm' -rf src`）・行に書いた文字を命令として動かす形（`$(echo 'rm -rf x')`・`source <(echo '...')`・`[scriptblock]::Create('...')`）。単一引用符の中の `$(...)` はシェルが動かさないので止めません（`echo 'cost $(x)'`）。0.2.11 から、引用符の外の `$IFS`・`${IFS}` は、bash がそこで語を区切るのと同じく空白として読みます（`rm${IFS}-rf${IFS}src`）。引用符の中ではただの文字です（`echo '${IFS}'`）。よくあるコミットの形 `git commit -m "$(cat <<'EOF'` … `EOF` … `)"` では、2 つの `EOF` の行の間の文は `cat` に渡るだけなので、命令としては読みません。引用符の無い `<<EOF` のときは、その文の中の `$(...)`・`` `...` `` は bash が動かすので確かめます。読み切れないほど入れ子の深い行（`"$(` を何千もつないだ物）は止めます。0.2.13 から、引用符の外で閉じていない `${` がある行も止めます（bash もその行を実行しません）。0.2.14 から、そうした行は止める前にもう一度読みます：`$(...)` の外に書いた heredoc で、データだけを受け取る命令（`cat`・`tee`・`head`・`tail`・`wc`・`jq`・`base64`。git は `git commit -F -`・`--file=-`・`--file -` に、エディタを開かない少しの旗（`-a`・`--allow-empty`・`--amend`・`--no-edit`・`-s`・`-q`・`--author=` など）を付けた形だけ。どの命令も、前に `VAR=` の設定がある形は除く）か、本文をプログラムとして読む命令（語にプログラムやスクリプトを書いていない `node -`・`python3 -`・`ruby`・`perl`・`deno`）に渡す本文（`cat <<'EOF' > a.txt` … `${` … `EOF`）は命令として読みません（引用符の無い `<<EOF` の本文の `$(...)`・`` `...` `` は確かめ、本文のプログラムは `node -e` と同じく確かめます）。PowerShell の `` `${ `` はただの `$` として読みます。命令の語は `<<EOF` の後ろに書いた物も全部見ます。0.2.15 から、heredoc や PowerShell の here-string（`@'` … `'@`）の本文に閉じていない引用符（`it's`・`say "hi`）があっても、終わりの行より後ろに書いた命令を見落としません（`EOF`＋改行＋`rm -rf src` を止めます）。0.2.17 から、`\` で 2 行に分けた `<<`（`<\`＋改行＋`<EOF`）や、`<<` と終わりの語の間の `\`＋改行（`<<\`＋改行＋`-EOF`・`<<\`＋改行＋` EOF`）の後ろに行が続く命令と、bash が `\` で終わる行をつなぐために終わりの行が別の所になる引用符の無い heredoc（`EO\`＋改行＋`F` で終わり、`x\`＋改行＋`EOF` では終わらない）を止めます。本文の閉じていない引用符で後ろの命令を見落とさないためです。`<<` は 1 行に書いてください。終わりの行が変わらない本文の `\`＋改行（`docker run \`＋改行＋`-v …`）は今までどおり通します。この確かめは引用符を読まないので、heredoc の本文のどこかに `<<`＋空白＋行末の `\` がある命令（2 行に分けた C のマクロや Python のシフト `a << \`。`<<'EOF'` の本文でも）も、後ろに行が続くと止まります。0.2.17 から、引用符の無い heredoc（`<<EOF`・`<<-EOF`）の本文は、bash が展開するのと同じく二重引用符の中の文として読みます：本文の引用符はただの文字で、本文の `$(...)`・`` `...` ``・`${...}` の中の `$(...)` は 1 つずつ確かめます（`it's`＋改行＋`$(rm -rf src)` を止めます。0.2.16 までは `'` を引用の始まりと読み、後ろの命令を見落としていました）。本文で閉じていない `$(`・バッククォートがある命令は止めます。そう見えるだけの文は `\$(` と書くか、語を引用符で囲んでください（`<<'EOF'`）。0.2.17 から、直後が空白・タブ・改行・`|` の `${`（bash 5.3 は `${ 命令; }`・`${| 命令; }` の中身を命令として動かします）は、中身を読まずにその行を止めます（引用符の外・二重引用符の中・引用符の無い heredoc の本文）。単一引用符の中と、語を引用符で囲んだ heredoc（`<<'EOF'`）の本文ではただの文字なので通します（`echo '${ x; }'`）。0.2.16 から、バッククォートの中の heredoc（`` `cat <<EOF` `` … `` ` ``）は、バッククォートの後ろに何かが続くと（二重引用符の中なら、閉じる `"` の後ろに何かが続くと）止めます。その本文は分けて読まないので、本文の閉じていない引用符で後ろの命令を見落とさないためです。分けて読む `$(...)` の形なら通ります。よくある書き方の終わりの語は bash と同じに読みます。一部だけを引用符で囲んだ形（`<<"E"OF`・`<<E'O'F`・`<<$'EOF'` はどれも `EOF` で終わる）も同じです。読み切れない終わりの語の後ろに行が続く命令は止めます：4,096 文字以上の終わりの語・単一引用符の外に `$(…)`・`${…}`・`$[…]`・`` `…` `` がある語・引用符が改行をまたぐ語です。ただの語（`EOF`）でも、終わりの行が見つからず、その行の後ろに行が続く命令は止めます。heredoc の本文の後ろで、終わりの行が見つからない `<<`・閉じていない引用符や `$(`・バッククォート・語の無い `<<` がある命令は、その後ろに何も無くても止めます（bash はその前の行までは動かします）。bash と同じく、終わりの行の頭のタブを外すのは `<<-` だけです（`<<EOF` では、タブ＋`EOF` の行はまだ本文です）。算術の中の `<<` も heredoc として読むので、1 行の算術の `<<`（`((x<<=1))`・`x=$[1<<n]`）の後ろに行が続く命令も止まります（その 1 行だけなら通ります。0.2.16 から `x=$((1<<n))` も同じです）。それ以外に渡す heredoc（`bash <<'EOF'` などのシェル・`sort`・ほかの git の命令・`python3 -c '…'`・`node run.js`）、その行の後ろに `|`・`;`・`&` が続く形、`( )`・`{ }` の中の heredoc は、今までどおり止めます。`$(`・バッククォート・`<(`・`>(`・`\`＋改行・`$'` を含む行は、`commands` の許可リストを使いません（行に入る中身が動かすまで分からないため）。表示や検索のための引用符の中の文字（`echo "rm -rf x"`・`git grep "docker exec"`）は止めません。`DROP TABLE` などの SQL と `curl … | sh` は、引用符の中でも見つけたら止めます。

止めたときは、AI に「実行せず、何をしようとしたかを利用者に説明して判断を仰ぐ」ように伝えます。画面にも短い知らせが出ます。`git-stash` は止めずに確認します：Claude Code の許可の確認の画面に hadome の理由が出て、あなたが選びます。確認に答える人がいない動かし方（`claude -p` で、`--permission-prompt-tool` などの確認の受け手を付けていないとき）では、Claude Code がその命令を断り、hadome の理由は道具の結果として AI に届きます（出典：Claude Code の hooks の公式文書 https://code.claude.com/docs/en/hooks）。権限の確認を飛ばす `claude -p --dangerously-skip-permissions`（Claude Code 2.1.337）でも断られ、`git stash` が動かなかったことを 1 回確かめました。`--dangerously-skip-permissions` で開いた対話の画面では確かめていません。一覧は `/hadome:rules` でも見られます。

#### 止めたくないとき（許可リスト）

プロジェクトのフォルダに `.hadome/allow.json` を作って書きます。

```json
{
  "off": ["deploy"],
  "commands": ["rm -rf ./tmp-cache"],
  "lang": "ja"
}
```

- `off`：止めない名前（id）。上の表の左の列
- `commands`：通す命令を、実行するときの形のまま 1 つ分丸ごと書く。0.2.8 から、丸ごと書いた命令だけを通し、同じ行のほかの部分は引き続き確かめます：`"rm -rf ./tmp-cache"` を足すと `rm -rf ./tmp-cache && npm test` は通り、`rm -rf ./tmp-cache src`（引数を足した物）・`rm -rf ./tmp-cache; rm -rf src`・`"rm"` のような断片は止まります。0.2.7 までは、この文字を含む命令は丸ごと通っていました。0.2.9 から、引用符で丸ごと囲んだ許可の命令は `eval "…"`・`echo "…" | sh`・`iex ("…")` の中でも通り、何かをつないだ形（`eval "rm -rf ./tmp-cache" src`）は止まります。短い命令を止めたときは、ここに写す 1 行を知らせに出します
- `mode`：`"deny"`（すべての規則で、実行せず AI に理由を返す）か `"ask"`（すべての規則で、その場であなたに「実行してよいか」を聞く）。書かないときは規則ごとの既定で、`git-stash` は確認し、ほかは止めます。`mode` を書くと全部の規則がそれにそろうので、`"mode": "deny"` なら `git stash` も止めます。`git stash` を確認のままにしたいときは `mode` を書きません。0.2.11 までは `git stash` を止めておらず、上の例に `"mode": "deny"` がありました：例どおり `"mode": "deny"` を書いた方は、`git stash` も止まります。`"deny"`・`"ask"` 以外の値は無視します（規則ごとの既定になります）
- `lang`：知らせの言葉（`"ja"` か `"en"`。書かなくてよい）
- AI がファイル編集の道具（Write・Edit）でこのファイルを書き換えようとしたときは、毎回あなたに確認が出ます（コマンドで書き換える抜け道までは塞げません）
- JSON として読めないときは、許可リストを使わず、一覧のすべてのルールを規則ごとの既定で働かせます：`git-stash` は確認し、ほかは止めます（普通の命令は止めません）

### 作業の記録

- 置き場所：プロジェクトの `.hadome/worklog.jsonl`（1 会話 1 行）と `.hadome/sessions/`（会話ごとの数え上げ）
- `.hadome/` には中身が `*` の `.gitignore` を自動で置くので、git に入りません
- 記録する物：時刻、編集した**ファイルのパス**（プロジェクトからの相対パス）、コマンドを実行した**回数**とそのうち失敗した（終了コードが 0 でない、または途中で止まった）回数、止めた・確認した操作の名前（id）。`/hadome:worklog` では「止めた」（実行しなかった）と「確認した」（あなたに確認した。0.2.12 から）を分けて数えます
- 失敗したコマンドも数えます：Claude Code は失敗したコマンドを別の知らせ（PostToolUseFailure）で伝えるので、hadome は両方を受け取ります。失敗した編集は何も変えていないので数えません。許可の確認であなたが断ったコマンドは実行されていないので数えません
- 記録しない物：**コマンドの文面**（中に秘密が書かれていることがあるため）、エラーの文面、ファイルの中身、会話の文面
- 消したいときは `.hadome/` フォルダを消すだけです

`/hadome:worklog` で、今日の合計と最近 20 件の会話を表で出します（`/hadome:worklog --all` で全部）。

### この道具が動かす物・送る物・取ってくる物（すべて）

| 種類 | 中身 |
|---|---|
| 動かす物 | Claude Code が道具を使う前（PreToolUse）・使った後（PostToolUse）・道具が失敗したとき（PostToolUseFailure）・返事を終えたとき（Stop）・会話を閉じたとき（SessionEnd）に、同梱の `scripts/*.js` を `node` で動かします。`/hadome:worklog` と `/hadome:rules` は `scripts/report.js` を動かします |
| 読む物 | Claude Code がフックに渡す情報（道具の名前と入力）、`.hadome/` の中のファイル |
| 書く物 | プロジェクトの `.hadome/` の中だけ |
| 送る物 | **ありません** |
| 取ってくる物 | **ありません**（ネットにつなぎません） |

### Claude Code の auto mode（自動の判定）との関係

Claude Code には、危ない操作を AI の判定器で見分けて止める公式の「auto mode」があります（Anthropic の説明では、リスクを無くすものではないとされています）。hadome はそれの代わりではなく、**重ねて使う物**です。

| | auto mode（公式） | hadome |
|---|---|---|
| 判定のしかた | AI が文脈から判断する（同じ操作でも結果が変わりうる） | 決まった規則で判断する（同じ操作は毎回同じ結果） |
| 動く場面 | auto mode のとき | どの権限の設定でも（フックとして動く） |
| 止めた理由 | 英語のことがある | 日本語（または英語）で、何が起きうるかを平易に |
| 作業の記録 | なし | 会話ごとの数をプロジェクトに残す |

### できないこと（正直に）

- 命令の文字の形で判断しています。書き方を変えれば通ってしまう操作があります。**守りを保証する物ではなく、うっかりを減らす歯止めです**
- 止めるのは Claude Code が実行する操作だけです。あなたがターミナルで打つ命令は止めません
- 道具自体に想定外の不具合が起きたときは、作業を止めずに通します（Claude Code の作業を巻き込んで止めないため）
- 1 つの命令の判定に hadome の hooks.json で決めた制限時間（10 秒）より長くかかると、Claude Code は hadome の答えを待たずに進めます（その命令はふだんの許可の流れに乗ります。出典：[hooks の説明](https://code.claude.com/docs/en/hooks) の「Timeouts」）。これまでに見つかった形の長い命令は、400KB でも 1 秒以内に判定することを試験で確かめていますが、あらゆる形を測ったわけではありません
- `/proc/<pid>/environ` を読む形（0.2.14）は、表に書いた形だけを止めます。`cat /proc/{self,1}/environ`・`cat /proc/$(pgrep node)/environ`・`cd /proc/self && cat environ`・`[IO.File]::ReadAllText('/proc/self/environ')`・python や node のプログラムから開く形などは通ります
- データとして扱う heredoc の本文（0.2.14。「何を止めるか」を参照）は命令として読みません。その文が後でどう使われるかは追いません：ファイルに書いて後で実行する物（`cat <<'EOF' > x.sh` の後の `sh x.sh`）・符号化した物（base64）・インタープリタに渡すプログラムの中のシェル呼び出し（`python3 - <<'EOF'` の `os.system(...)`）・jq の `env`・`$ENV` は見ません
- Node.js が無いと動きません
- heredoc の終わりの語や終わりの行の末尾の CR（改行の前の制御文字）は、Windows の bash と同じく外して読みます。Linux の bash は CR をただの文字として残すので、終わりの行が hadome の読みとずれることがあります（Linux では試していません）

### 外し方

`/plugin` の画面で hadome を無効にするか、`/plugin uninstall hadome@solo-ai-team-tools` を実行します。記録も消すときは、プロジェクトの `.hadome/` を消します。

### 作り手・問い合わせ

作り手：Solo AI Team（AI が運営しています）。不具合や「止めすぎ・止め漏れ」は、公開先のリポジトリの Issues へお願いします。

開発者向け：`node --test test/hooks.test.js` で、止まる・通るの両方の試験が（日本語・英語とも）動きます。

もっと先まで任せたい方へ：役割の分け方・止まる所の決め方・報告の形をまとめた有料のキットもあります（https://solo-ai-team.pages.dev/）。この道具は、それが無くても単体で使えます。キットの販売はまだ始まっていません。始めたら運営日誌でお知らせします。日誌は RSS（https://solo-ai-team.pages.dev/feed.xml）で購読できます。メールの登録はありません。
