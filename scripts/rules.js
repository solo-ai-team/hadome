'use strict';
// The list of operations hadome stops. Each rule: id (used in allow.json), title, why (shown when it stops), and a check.
// A check gets { tool, command, segs, filePath, searchPath } and returns true when the operation should stop.

const { isEnvFile } = require('./lib');

const hasFlag = (args, re) => args.some((a) => re.test(a));
const lower = (args) => args.map((a) => String(a).toLowerCase());

// Short flag bundle that contains a letter, e.g. "-rf" contains r. Long options ("--x") are not bundles.
const shortHas = (a, letters) => /^-[A-Za-z]+$/.test(a) && [...letters].some((l) => a.slice(1).includes(l));

// Drop output/input redirections ("2>/dev/null", "> out.txt", "2>$null") so they are not read as file names.
function withoutRedirects(args) {
  const out = [];
  for (let k = 0; k < args.length; k++) {
    const x = args[k];
    if (/^([0-9]*|\*|&)[<>]+$/.test(x)) { k++; continue; } // "2>" ">" "*>" followed by its target
    if (/^([0-9]*|\*|&)[<>]/.test(x)) continue; // "2>/dev/null" ">out.txt"
    out.push(x);
  }
  return out;
}

const SHELL_TOOLS =new Set(['Bash', 'PowerShell']);

// "git stash <words>": does it take work out of the folder (stash push)? Read the way git does (checked with git 2.54):
// - the first word that is not an option names the subcommand; with no word, push is assumed ("git stash", "git stash -u")
// - an option's value is not that word: -m <message> / --message <message> / --pathspec-from-file <file>
//   (long options may be shortened, as git allows: "git stash --mes list" saves a stash named "list")
// - after "--" or with -p (--patch) the words are paths for push ("git stash -- list", "git stash -p list")
// - with an option first, any other word stops git without doing anything ("git stash -q pop": "'push' can't be assumed")
// - -h / --help only print help
const STASH_VALUE_LONG = ['--message', '--pathspec-from-file'];
function stashTakesWork(r) {
  const a = withoutRedirects(r);
  let patch = false;
  for (let k = 0; k < a.length; k++) {
    const x = a[k];
    if (x === '--') return true;
    if (x === '-h' || x === '--help') return false;
    if (!x.startsWith('-')) return patch || x === 'push' || x === 'save';
    if (!x.startsWith('--')) {
      // a group of short options, whatever follows the letters: git reads "-pm1 list" as -p and message "1", so
      // "list" is a path for the patch (0.2.12 first missed groups with a digit or "=" in them).
      // Read on the safe side: any "p" in the group counts as -p, and a group ending in "m" takes the next word as
      // the message. git reads the letters after -m as the message ("-mp list", "-mm pop" stop git), but hadome
      // still asks for those, so that no form asked about before passes now.
      if (x.includes('p')) patch = true;
      if (x.endsWith('m')) k++; // "-m list", "-qm list": the next word is the message
      continue;
    }
    if (x.includes('=')) continue; // --message=list
    if (x.length >= 3 && '--patch'.startsWith(x)) patch = true;
    if (x.length >= 3 && STASH_VALUE_LONG.some((o) => o.startsWith(x))) k++; // "--mes list"
  }
  return true;
}

// git's subcommand = the first word after "git" that is not an option. Options before it that take a value
// ("-C <path>", "-c <k=v>") are skipped. Returns { sub, r } (r = the words after the subcommand) or null.
const GIT_VALUE_OPTS = new Set(['-C', '-c', '--git-dir', '--work-tree', '--namespace', '--exec-path', '--config-env']);
function gitSub(name, args) {
  if (name !== 'git') return null;
  let i = 0;
  while (i < args.length && args[i].startsWith('-')) i += GIT_VALUE_OPTS.has(args[i]) ? 2 : 1;
  if (i >= args.length) return null;
  return { sub: args[i], r: args.slice(i + 1) };
}

const RULES = [
  {
    id: 'delete-recursive',
    title: 'フォルダごと消す（rm -rf など）',
    why: 'フォルダの中身をまとめて消す命令です。ごみ箱に入らず、元に戻せないことがあります。',
    title_en: 'Delete a whole folder (rm -rf and similar)',
    why_en: 'This deletes a folder and everything in it. It skips the trash and may not be recoverable.',
    check: ({ tool, segs }) =>
      SHELL_TOOLS.has(tool) &&
      segs.some(({ name, args }) => {
        const a = lower(args);
        if (name === 'rm') return a.some((x) => shortHas(x, 'rR') || x === '--recursive');
        if (['remove-item', 'ri', 'rmdir', 'rd', 'del', 'erase'].includes(name)) {
          if (hasFlag(a, /^-r(e(c(u(r(s(e)?)?)?)?)?)?$/)) return true; // PowerShell -Recurse (any prefix)
          if (a.includes('/s')) return true; // cmd.exe rmdir /s, del /s
        }
        if (name === 'find') return a.includes('-delete');
        return false;
      }),
  },
  {
    id: 'git-force-push',
    title: '履歴を上書きする push（git push --force）',
    why: 'リモートの履歴を上書きします。ほかの人や別の作業の変更が消えることがあります。',
    title_en: 'Push that overwrites history (git push --force)',
    why_en: 'This overwrites the remote history. Changes from other people or other work can be lost.',
    check: ({ tool, segs }) =>
      SHELL_TOOLS.has(tool) &&
      segs.some(({ name, args }) => {
        const g = gitSub(name, args);
        if (!g || g.sub !== 'push') return false;
        return g.r.some((x) => x === '--force' || shortHas(x, 'f') || /^\+[^\s]/.test(x) || x === '--mirror');
      }),
  },
  {
    id: 'git-discard',
    title: 'まだ保存（commit）していない変更を捨てる（git reset --hard / git clean -f / git restore . など）',
    why: 'commit していない変更や新しいファイルを消します。git でもふつうは元に戻せません。',
    title_en: 'Throw away uncommitted changes (git reset --hard / git clean -f / git restore . and similar)',
    why_en: 'This deletes changes and new files that are not committed yet. Git usually cannot bring them back.',
    check: ({ tool, segs }) =>
      SHELL_TOOLS.has(tool) &&
      segs.some(({ name, args }) => {
        const g = gitSub(name, args);
        if (!g) return false;
        const { sub, r } = g;
        if (sub === 'reset') return r.includes('--hard');
        if (sub === 'clean') return r.some((x) => x === '--force' || shortHas(x, 'f'));
        if (sub === 'checkout') {
          // "git checkout -- <files>" / "git checkout ." overwrite the files with the committed version; -f throws away local changes.
          if (r.includes('--') && r.indexOf('--') < r.length - 1) return true;
          if (r.includes('.') || r.includes('--force') || r.some((x) => shortHas(x, 'f'))) return true;
          // "git checkout HEAD app.js" (a commit and then paths) overwrites those files too.
          // Not when it makes a branch ("-b new start") or is interactive (-p).
          const makesBranch = r.some((x) => ['--orphan', '--track', '--patch'].includes(x) || shortHas(x, 'bBtp'));
          return !makesBranch && withoutRedirects(r).filter((x) => !x.startsWith('-')).length >= 2;
        }
        if (sub === 'restore') {
          // "git restore --staged x" only unstages (keeps the change). Anything that touches the working tree discards it.
          const has = (long, letter) => r.includes(long) || r.some((x) => shortHas(x, letter));
          const stagedOnly = has('--staged', 'S') && !has('--worktree', 'W');
          return !stagedOnly && r.some((x) => !x.startsWith('-') || x.startsWith('--pathspec-from-file'));
        }
        if (sub === 'switch') return r.some((x) => x === '--discard-changes' || x === '--force' || x === '-f');
        if (sub === 'stash') return r.filter((x) => !x.startsWith('-')).slice(0, 1).some((x) => x === 'drop' || x === 'clear');
        return false;
      }),
  },
  {
    // 0.2.12: asks by default (decision: 'ask'), because the work can be brought back with "git stash pop".
    // Stops the forms that take work out of the folder: "git stash", "git stash -u", "git stash push ...", "git stash save ...".
    // Lets through the forms that only look at or bring back a stash (list, show, pop, apply, branch, create, store).
    // drop and clear are git-discard (checked first, so they are still denied).
    id: 'git-stash',
    decision: 'ask',
    title: 'コミットしていない作業を作業フォルダから外す（git stash / git stash -u / git stash push）',
    why: 'git stash でコミットしていない作業を作業フォルダから外します（-u や -a なら新しいファイルも）。`git stash pop` で戻せますが、外したことに気づかないと作業が消えたように見えます。',
    title_en: 'Take uncommitted work out of the working folder (git stash / git stash -u / git stash push)',
    why_en: 'git stash takes your uncommitted work out of the working folder (with -u or -a, new files too). `git stash pop` brings it back, but if nobody notices, the work looks lost.',
    check: ({ tool, segs }) =>
      SHELL_TOOLS.has(tool) &&
      segs.some(({ name, args }) => {
        const g = gitSub(name, args);
        return Boolean(g) && g.sub === 'stash' && stashTakesWork(g.r);
      }),
  },
  {
    id: 'deploy',
    title: '本番への公開・配布（vercel --prod、wrangler deploy、npm publish など）',
    why: '作った物を本番（誰でも見られる所）に出す命令です。出した物はすぐ利用者に届きます。',
    title_en: 'Deploy or publish to production (vercel --prod, wrangler deploy, npm publish, ...)',
    why_en: 'This ships your work to production, where anyone can see it. It reaches users right away.',
    check: ({ tool, segs }) =>
      SHELL_TOOLS.has(tool) &&
      segs.some(({ name, args }) => {
        const a = lower(args);
        const sub = a.filter((x) => !x.startsWith('-'));
        if (name === 'vercel') return a.includes('--prod') || a.includes('--production') || a.includes('--target=production') || sub[0] === 'promote';
        if (name === 'netlify') return sub[0] === 'deploy' && (a.includes('--prod') || a.includes('--production'));
        if (name === 'wrangler') return sub[0] === 'deploy' || sub[0] === 'publish' || (sub[0] === 'pages' && sub[1] === 'deploy');
        if (name === 'firebase') return sub[0] === 'deploy';
        if (name === 'fly' || name === 'flyctl') return sub[0] === 'deploy';
        if (name === 'npm' || name === 'pnpm' || name === 'bun') return sub[0] === 'publish';
        if (name === 'yarn') return sub[0] === 'publish' || (sub[0] === 'npm' && sub[1] === 'publish');
        if (name === 'supabase') return sub[0] === 'db' && sub[1] === 'push';
        if (name === 'terraform' || name === 'tofu') return sub[0] === 'apply';
        if (name === 'eas') return sub[0] === 'submit';
        return false;
      }),
  },
  {
    id: 'db-drop',
    title: 'データベースの表や中身を消す（DROP TABLE、TRUNCATE、prisma migrate reset など）',
    why: 'データベースの表や中身を消します。バックアップが無ければ元に戻せません。',
    title_en: 'Delete database tables or data (DROP TABLE, TRUNCATE, prisma migrate reset, ...)',
    why_en: 'This deletes database tables or their data. Without a backup it cannot be undone.',
    check: ({ tool, command, segs }) =>
      SHELL_TOOLS.has(tool) &&
      (/\b(drop\s+(table|database|schema)|truncate\s+table)\b/i.test(command) ||
        segs.some(({ name, args }) => {
          const a = lower(args);
          if (name === 'prisma') return a.includes('migrate') && a.includes('reset');
          if (name === 'supabase') return a.includes('db') && a.includes('reset') && a.includes('--linked');
          if (name === 'dropdb') return true;
          return false;
        })),
  },
  {
    id: 'env-file',
    title: '秘密の設定ファイル（.env）を読む',
    why: '.env には API キーやパスワードが入っていることが多く、読むと会話の記録に中身が残ります。.env.example などのひな形は止めません。',
    title_en: 'Read a secrets file (.env)',
    why_en: '.env files often hold API keys and passwords; reading one leaves them in the conversation log. Templates such as .env.example are not stopped.',
    check: ({ tool, segs, filePath, searchPath, searchGlob }) => {
      if (tool === 'Read') return isEnvFile(filePath);
      if (tool === 'Grep') return isEnvFile(searchPath) || isEnvFile(searchGlob);
      if (!SHELL_TOOLS.has(tool)) return false;
      const READERS = new Set([
        'cat', 'type', 'less', 'more', 'head', 'tail', 'bat', 'nl', 'od', 'xxd', 'hexdump', 'strings', 'grep', 'egrep', 'fgrep', 'rg',
        'awk', 'sed', 'cut', 'sort', 'uniq', 'base64', 'source', '.', 'get-content', 'gc', 'select-string', 'sls', 'cp', 'copy', 'copy-item',
        'scp', 'curl', 'jq', 'python', 'python3', 'node', 'tac', 'vi', 'vim', 'nano', 'code', 'notepad', 'dotenv',
      ]);
      const COPIERS = new Set(['cp', 'copy', 'copy-item', 'scp']);
      const FIND_EXEC = ['-exec', '-execdir', '-ok', '-okdir'];
      return segs.some(({ name, args }) => {
        // "find . -name .env -exec cat {} ;": the file name is in the find pattern, not in cat's arguments.
        if (name === 'find') {
          const namesEnv = args.some((x, k) => ['-name', '-iname', '-path', '-ipath', '-wholename'].includes(x) && isEnvFile(args[k + 1]));
          const readsIt = args.some((x, k) => FIND_EXEC.includes(x) && READERS.has(String(args[k + 1] || '').toLowerCase()));
          return namesEnv && readsIt;
        }
        if (!READERS.has(name)) return false;
        let files = args.map((x) => x.replace(/^-[A-Za-z]+=?/, '').replace(/^@/, ''));
        // For a copy, only the source is read ("cp .env.example .env" only writes .env).
        if (COPIERS.has(name)) files = withoutRedirects(args).filter((x) => !x.startsWith('-')).slice(0, -1);
        return files.some((x) => isEnvFile(x));
      });
    },
  },
  {
    id: 'env-dump',
    title: '環境変数をまとめて表示する・ファイルに書き出す（env、printenv、Get-ChildItem env:）',
    why: '環境変数には API キーなどの秘密が入っていることがあり、表示すると会話の記録に、ファイルに書き出すとそのファイルに残ります。',
    title_en: 'Print or write out all environment variables (env, printenv, Get-ChildItem env:)',
    why_en: 'Environment variables can hold secrets such as API keys; printing them leaves them in the conversation log, and writing them to a file leaves them in that file.',
    check: ({ tool, segs }) =>
      SHELL_TOOLS.has(tool) &&
      segs.some(({ name, args }) => {
        const a = lower(args);
        const plain = lower(withoutRedirects(args)); // "printenv 2>&1" still prints everything
        const bare = plain.length === 0;
        const helpOnly = plain.some((x) => x === '--help' || x === '--version');
        // env with no command after it prints the environment ("env", "env -0", "env -u HOME", "env FOO=1"),
        // unless it starts from an empty one ("env -i FOO=1" prints only FOO).
        if (name === 'env') return !helpOnly && !plain.some((x) => x === '-' || x === '--ignore-environment' || shortHas(x, 'i'));
        // printenv without a variable name prints all of them ("printenv", "printenv -0").
        if (name === 'printenv') return !helpOnly && plain.every((x) => x.startsWith('-'));
        if (name === 'set' && bare) return true;
        if (['get-childitem', 'gci', 'dir', 'ls'].includes(name)) return a.some((x) => x === 'env:' || x === 'env:\\' || x === 'env:/');
        return false;
      }),
  },
  {
    id: 'pipe-to-shell',
    title: 'ネットから取ってきた命令をそのまま実行する（curl ... | sh、irm ... | iex）',
    why: '中身を確かめないまま、外から取ってきたプログラムを実行します。何が起きるか事前に分かりません。',
    title_en: 'Run a script straight from the internet (curl ... | sh, irm ... | iex)',
    why_en: 'This runs a program downloaded from the internet without looking at it first. There is no way to know what it will do.',
    check: ({ tool, command }) =>
      SHELL_TOOLS.has(tool) &&
      (/\b(curl|wget|iwr|irm|invoke-webrequest|invoke-restmethod)\b[^|;&]*\|\s*(?:(?:sudo|doas|timeout|nice|nohup|env|stdbuf)\b[^|;&]*?\s+)?(sh|bash|zsh|dash|iex|invoke-expression|python3?|node|perl|ruby)(?=$|[\s|;&)'"])/i.test(command) ||
        /\b(iex|invoke-expression)\b\s*\(?\s*(\(|\$\()?\s*(irm|iwr|invoke-webrequest|invoke-restmethod|\(?new-object\s+net\.webclient)/i.test(command) ||
        /\b(sh|bash|zsh)\s+(-c\s+)?["']?\$\(\s*(curl|wget)\b/i.test(command) ||
        /\b(sh|bash|zsh)\s+<\(\s*(curl|wget)\b/i.test(command)),
  },
];

module.exports = { RULES };
