// Codex 版 issue 対応手順（vektor-inc/vk-agents の codex/vk-kore/）が要求する Git / GitHub 操作の一覧（issue #523）。
// 固定入口（utils/codexTaskOps.js）が許可する形と食い違っていないかを tests/codexTaskOpsCoverage.test.js が照合する。
//
// この一覧は vk-agents の実ファイルから「写した」もの。CI には vk-agents が無いため、テストはこのファイルだけで完結する。
// 手順側を変えたとき（または vk-agents を clone している環境で補助チェックが失敗したとき）の更新方法は docs/codex-task-policy.md
// 「手順の操作一覧との照合（issue #523）」を参照。
//
// 各項目の共通の欄:
//   procedureOperation: 手順が使う操作名（gh-read.sh / gh-write.sh / repo-prepare.sh の操作名、run-member-agent.sh の起動、素の git サブコマンド）
//   source: 出典。vk-agents のルートからの相対パスと行番号（codex/vk-kore/<ファイル>.md:<行>）
//   argv: 固定入口へ渡す引数（vk-task-ops の第 2 引数以降。手順の書き方を固定入口の呼び方へ読み替えた形）
//   procedureNames: （任意）手順が同じ操作を別の名前（素の `gh pr view` など）で書くときの名前。補助チェックの照合に使う
//   sourceNeedle: （任意）出典の行に含まれるべき語。省略時は操作名から導く
// 手順にまだ出典が無い入口の追加操作は launcherOnlyOperations に分け、source は捏造しない。
// requiredOperations だけの欄:
//   expected: parseTaskCommand の結果に含まれるべき値（bin と、gh なら先頭の args、git なら gitSubcommand が args に入ること、そのほかは operation）
//   note: （任意）手順の書式をそのまま写せず読み替えた旨と理由
//   explicitRepo: true のとき、`gh <owner/repo> …` の明示形式でも受理され、targetRepo が付くこと
// knownGaps だけの欄:
//   expectedError: 固定入口が返すべき拒否理由（parsed.error と照合する）。別の理由で拒否されたり、argv を書き損じたりしたときに気づくため
//   reason: 固定入口が受理しない理由と、現時点で除外している判断
//   alternative: 代替になりうる固定入口の操作（無ければ null）

// 写した時点の vk-agents のコミット（手元の clone の HEAD）。
const SNAPSHOT_VK_AGENTS_COMMIT = 'ac521645af1c8446e4512b2fe3f112a9a663694c';

const SHA_A = 'abc1234def5678abc1234def5678abc1234def56';
const SHA_B = '0123456789abcdef0123456789abcdef01234567';
const WORK_BRANCH = 'feature/523-codex-ops-coverage-test';
const REVIEW_LABEL = 'agent-review-passed';
const ATTACHMENT_URL = 'https://github.com/user-attachments/assets/123e4567-e89b-12d3-a456-426614174000';
const MEMBER_RUN_ID = 'a'.repeat(24);

const requiredOperations = [
  // ── 事前準備・issue の分析 ──
  { procedureOperation: 'gh-read.sh issue-view', source: 'codex/vk-kore/step-1-2.md:42', argv: ['gh', 'issue', 'view', '523', '--json', 'title,body,labels,assignees,comments'], expected: { bin: 'gh', args: ['issue', 'view', '523', '--json', 'title,body,labels,assignees,comments'] }, explicitRepo: true },
  { procedureOperation: 'gh-read.sh issue-view', source: 'codex/vk-kore/step-2-1-split-into-sub-issues.md:27', argv: ['gh', 'issue', 'view', '518', '--json', 'assignees'], expected: { bin: 'gh', args: ['issue', 'view', '518', '--json', 'assignees'] }, explicitRepo: true },
  { procedureOperation: 'gh-read.sh issue-comments', source: 'codex/vk-kore/step-1-2.md:15', argv: ['gh', 'issue', 'view', '523', '--comments'], expected: { bin: 'gh', args: ['issue', 'view', '523', '--comments'] }, explicitRepo: true },
  { procedureOperation: 'gh-read.sh pr-comments', source: 'codex/vk-kore/step-1-2.md:15', argv: ['gh', 'pr', 'view', '529', '--comments'], expected: { bin: 'gh', args: ['pr', 'view', '529', '--comments'] }, explicitRepo: true },
  { procedureOperation: 'gh-read.sh issue-labels', source: 'codex/vk-kore/step-1-2.md:15', argv: ['gh', 'issue', 'view', '523', '--json', 'labels'], expected: { bin: 'gh', args: ['issue', 'view', '523', '--json', 'labels'] }, explicitRepo: true },
  { procedureOperation: 'gh-read.sh issue-assets', source: 'codex/vk-kore/step-1-2.md:43', argv: ['gh', 'issue', 'save-image', ATTACHMENT_URL, '--out', 'asset-1.png'], expected: { bin: 'gh', operation: 'issue-image-save' }, explicitRepo: false },
  { procedureOperation: 'repo-prepare.sh issue-worktree', source: 'codex/vk-kore/step-1-2.md:28', argv: ['prepare', 'worktree', 'main', '523', WORK_BRANCH, 'codex-1'], expected: { operation: 'prepare-worktree' }, explicitRepo: false },
  { procedureOperation: 'repo-prepare.sh issue-worktree-adopt', source: 'codex/vk-kore/step-1-2.md:27', argv: ['prepare', 'adopt-worktree', 'main', '523', WORK_BRANCH, 'codex-1'], expected: { operation: 'prepare-adopt-worktree' }, explicitRepo: false },
  { procedureOperation: 'git status', source: 'codex/vk-kore/step-3-7-implementation-and-pr.md:32', argv: ['git', 'status', '--porcelain'], expected: { bin: 'git', gitSubcommand: 'status' }, explicitRepo: false },

  // ── 既存 PR の再開 ──
  { procedureOperation: 'git add', source: 'codex/vk-kore/guide-resume-pr.md:35', argv: ['git', 'add', '--', 'src/example.js'], expected: { bin: 'git', gitSubcommand: 'add' }, explicitRepo: false },

  // ── 実装・PR 作成 ──
  { procedureOperation: 'gh-write.sh push', source: 'codex/vk-kore/step-3-7-implementation-and-pr.md:35', argv: ['git', 'push', WORK_BRANCH], expected: { operation: 'push' }, explicitRepo: false },
  { procedureOperation: 'gh-write.sh pr-create', source: 'codex/vk-kore/step-3-7-implementation-and-pr.md:72', argv: ['gh', 'pr', 'create', '--head', WORK_BRANCH, '--title-file', 'pr-title.txt', '--body-file', 'pr-body.md'], expected: { bin: 'gh', args: ['pr', 'create', '--head', WORK_BRANCH] }, explicitRepo: true },
  { procedureOperation: 'gh-read.sh pr-view', procedureNames: ['gh pr view'], source: 'codex/vk-kore/step-3-7-implementation-and-pr.md:86', argv: ['gh', 'pr', 'view', '529', '--json', 'title,body'], expected: { bin: 'gh', args: ['pr', 'view', '529', '--json', 'title,body'] }, explicitRepo: true },
  { procedureOperation: 'gh-write.sh pr-edit', source: 'codex/vk-kore/step-3-7-implementation-and-pr.md:88', argv: ['gh', 'pr', 'edit', '529', '--title-file', 'pr-title.txt', '--body-file', 'pr-body.md'], expected: { operation: 'pr-edit' }, explicitRepo: false },
  { procedureOperation: 'gh-write.sh issue-comment', source: 'codex/vk-kore/step-1-2.md:18', argv: ['gh', 'issue', 'comment', '523', '--body-file', 'comment.md'], expected: { bin: 'gh', args: ['issue', 'comment', '523'] }, explicitRepo: true },

  // ── レビュー ──
  { procedureOperation: 'gh-read.sh pr-view', source: 'codex/vk-kore/step-8-2b-split-review.md:25', argv: ['gh', 'pr', 'view', '529', '--json', 'baseRefName'], expected: { bin: 'gh', args: ['pr', 'view', '529', '--json', 'baseRefName'] }, explicitRepo: true },
  { procedureOperation: 'gh-read.sh pr-view', source: 'codex/vk-kore/step-8-review-gate.md:117', argv: ['gh', 'pr', 'view', '529', '--json', 'headRefOid'], expected: { bin: 'gh', args: ['pr', 'view', '529', '--json', 'headRefOid'] }, explicitRepo: true },
  { procedureOperation: 'gh-read.sh pr-diff', procedureNames: ['gh pr diff'], source: 'codex/vk-kore/step-8-review-gate.md:77', argv: ['gh', 'pr', 'diff', '529', '--name-only'], expected: { bin: 'gh', args: ['pr', 'diff', '529', '--name-only'] }, explicitRepo: true },
  { procedureOperation: 'gh-read.sh pr-diff', source: 'codex/vk-kore/step-8-review-gate.md:117', argv: ['gh', 'pr', 'diff', '529', '--patch'], expected: { bin: 'gh', args: ['pr', 'diff', '529', '--patch'] }, explicitRepo: true },
  { procedureOperation: 'gh-read.sh compare-merge-base', source: 'codex/vk-kore/step-8-2b-split-review.md:39', argv: ['git', 'merge-base', 'origin/main', SHA_A], expected: { bin: 'git', gitSubcommand: 'merge-base' }, explicitRepo: false, note: '手順は GitHub のコンペア API でマージベースを取る。固定入口には無いため、ローカルの git merge-base に読み替えた（先に git fetch が要る）。' },
  { procedureOperation: 'git fetch', source: 'codex/vk-kore/step-8-2b-split-review.md:64', argv: ['git', 'fetch'], expected: { operation: 'fetch-default-branch' }, explicitRepo: false, note: '手順は git fetch origin <ベースブランチ名> と引数つき。固定入口の git fetch は引数なしで既定ブランチだけを取るため読み替えた。ベースが既定ブランチ以外の PR では同じ働きにならない。' },
  { procedureOperation: 'git diff', source: 'codex/vk-kore/step-8-2b-split-review.md:74', argv: ['git', 'diff', '--no-renames', '--name-only', SHA_B, SHA_A], expected: { bin: 'git', gitSubcommand: 'diff' }, explicitRepo: false, note: '手順は git -C <dir> -c core.quotePath=false diff … > <ファイル> と書く。-C は作業フォルダの指定、リダイレクトは入口が受けないため外して読み替えた。-c core.quotePath=false を外した件は knownGaps に別項目で登録している。' },
  { procedureOperation: 'git diff', source: 'codex/vk-kore/step-8-2b-split-review.md:241', argv: ['git', 'diff', '--no-renames', SHA_B, SHA_A, '--', 'utils/codexTaskOps.js'], expected: { bin: 'git', gitSubcommand: 'diff' }, explicitRepo: false, note: '出典は実行するコマンドの行（243 行は paths が空のまま実行しない注意書き）。-C・-c core.quotePath=false・pathspec の配列展開・リダイレクトを外し、パスを 1 つ直接書く形に読み替えた。' },
  { procedureOperation: 'run-member-agent.sh --engine codex', source: 'codex/vk-kore/step-1-2.md:16', argv: ['member', 'start', '--engine', 'codex', '--prompt', 'review-prompt.txt', '--schema', 'review-schema.json', '--out', 'review-result.json'], expected: { operation: 'member-start' }, explicitRepo: false },
  { procedureOperation: 'run-member-agent.sh --readonly', source: 'codex/vk-kore/step-1-2.md:16', argv: ['member', 'start', '--engine', 'codex', '--readonly', '--prompt', 'review-prompt.txt', '--schema', 'review-schema.json', '--out', 'review-result.json'], expected: { operation: 'member-start' }, explicitRepo: false },
  { procedureOperation: 'run-member-agent.sh --engine codex', source: 'codex/vk-kore/step-1-2.md:16', argv: ['member', 'status', MEMBER_RUN_ID], expected: { operation: 'member-status' }, explicitRepo: false },

  // ── レビュー完了マーカー・CI ──
  { procedureOperation: 'gh-read.sh pr-checks', source: 'codex/vk-kore/step-9-markers.md:104', argv: ['gh', 'pr', 'checks', '529', '--json', 'name,bucket'], expected: { bin: 'gh', args: ['pr', 'checks', '529', '--json', 'name,bucket'] }, explicitRepo: true },
  { procedureOperation: 'gh-read.sh label-exists', source: 'codex/vk-kore/step-9-markers.md:133', argv: ['gh', 'label', 'exists', REVIEW_LABEL], expected: { operation: 'label-exists' }, explicitRepo: true },
  { procedureOperation: 'gh-write.sh label-create', source: 'codex/vk-kore/step-9-markers.md:139', argv: ['gh', 'label', 'create', REVIEW_LABEL], expected: { operation: 'label-create' }, explicitRepo: true },
  { procedureOperation: 'gh-write.sh label-add', source: 'codex/vk-kore/step-9-markers.md:145', argv: ['gh', 'pr', 'add-label', '529', REVIEW_LABEL], expected: { operation: 'pr-add-label' }, explicitRepo: true },
  { procedureOperation: 'gh-read.sh issue-has-label', source: 'codex/vk-kore/step-9-markers.md:151', argv: ['gh', 'pr', 'has-label', '529', REVIEW_LABEL], expected: { operation: 'pr-has-label' }, explicitRepo: true },
  { procedureOperation: 'gh-write.sh pr-comment', source: 'codex/vk-kore/step-9-markers.md:173', argv: ['gh', 'pr', 'comment', '529', '--body-file', 'marker.md'], expected: { bin: 'gh', args: ['pr', 'comment', '529'] }, explicitRepo: true },

  // ── マージ・完了処理 ──
  { procedureOperation: 'gh-read.sh pr-view', sourceNeedle: 'headRefName', source: 'codex/vk-kore/step-10-1-merge-on-instruction.md:7', argv: ['gh', 'pr', 'view', '529', '--json', 'headRefName'], expected: { bin: 'gh', args: ['pr', 'view', '529', '--json', 'headRefName'] }, explicitRepo: true },
  { procedureOperation: 'gh pr merge', source: 'codex/vk-kore/step-10-1-merge-on-instruction.md:9', argv: ['gh', 'pr', 'merge', '529'], expected: { operation: 'pr-merge' }, explicitRepo: false },
  { procedureOperation: 'gh-read.sh pr-view', source: 'codex/vk-kore/step-10-1-merge-on-instruction.md:11', argv: ['gh', 'pr', 'view', '529', '--json', 'state'], expected: { bin: 'gh', args: ['pr', 'view', '529', '--json', 'state'] }, explicitRepo: true },
  { procedureOperation: 'gh-write.sh label-remove', source: 'codex/vk-kore/step-10-1-merge-on-instruction.md:12', argv: ['gh', 'issue', 'edit', '523', '--remove-label', 'working'], expected: { operation: 'issue-remove-label' }, explicitRepo: false },
  { procedureOperation: 'gh issue close', source: 'codex/vk-kore/step-10-1-merge-on-instruction.md:12', sourceNeedle: 'のときだけ close します', argv: ['gh', 'issue', 'close', '523'], expected: { operation: 'issue-close' }, explicitRepo: false },
  { procedureOperation: 'prepare reattach-branch', source: 'codex/vk-kore/step-8-7-e2e.md:49', sourceNeedle: '作業ブランチへの復帰', argv: ['prepare', 'reattach-branch', '544', 'feature/544-reattach-branch', 'codex-544'], expected: { operation: 'prepare-reattach-branch' }, explicitRepo: false, note: '手順は vk-agents の docs/codex-prepared-worktree.md「作業ブランチへの復帰（正本）」を指し、正本が起動元の案内にある prepare reattach-branch を使うと定めている（vk-agents#732）。' },
];

// 手順が要求するのに、固定入口が受理しない操作（既知の不足）。除外リストとして扱い、受理されるようになったらテストが失敗して
// requiredOperations への移動を促す。固定入口の許可範囲は、この一覧のために勝手に広げない（広げるかどうかは別 issue で判断する）。
const knownGaps = [
  {
    procedureOperation: 'gh-read.sh sub-issue-e2e',
    source: 'codex/vk-kore/step-9-markers.md:162',
    argv: ['gh', 'vektor-inc/vk-terminals', 'sub-issue-e2e', '783'],
    expectedError: /gh "sub-issue-e2e" "783" is not allowed/,
    reason: 'マーカー直前にサブ issue の E2E 区分を再判定する操作。固定入口には対応する操作が無い。',
    alternative: null,
  },
  {
    procedureOperation: 'git branch',
    source: 'codex/vk-kore/guide-resume-pr.md:22',
    argv: ['git', 'branch', '--show-current'],
    expectedError: /git "branch" is not allowed/,
    reason: '再開対象が PR の head ブランチにいるか調べるが、固定入口に git branch は無い。',
    alternative: 'git status --short --branch（ブランチ情報を含むが、出力形式の読み替えが要る）',
  },
  {
    procedureOperation: 'git restore',
    source: 'codex/vk-kore/guide-resume-pr.md:33',
    argv: ['git', 'restore', '--source=HEAD', '--staged', '--worktree', '--', 'src/example.js'],
    expectedError: /git "restore" is not allowed/,
    reason: '追跡ファイルの採用しない変更を破棄する操作。固定入口に git restore は無く、作業内容とステージ状態を安全に同時復元する入口も無い。',
    alternative: null,
  },
  {
    procedureOperation: 'git clean',
    source: 'codex/vk-kore/guide-resume-pr.md:33',
    argv: ['git', 'clean'],
    expectedError: /git "clean" is not allowed/,
    reason: '手順は git clean の一括実行を明示的に避け、不要な未追跡ファイルを対象パスだけ削除する。固定入口に git clean は無い。',
    alternative: '確認済みの未追跡パスだけを、作業フォルダ内のファイル操作で削除する',
  },
  {
    procedureOperation: 'git commit',
    source: 'codex/vk-kore/guide-resume-pr.md:35',
    argv: ['git', 'commit', '--only', '--', 'src/example.js'],
    expectedError: /flag not allowed: "--only"/,
    reason: '再開時に既存のステージ内容を混ぜず、採用パスだけコミットする --only を固定入口は受けない。既存のステージに除外対象がある場合、通常の git commit は代替にならない。',
    alternative: null,
  },
  {
    procedureOperation: 'git show',
    source: 'codex/vk-kore/guide-resume-pr.md:35',
    argv: ['git', 'show', '--name-only', '--format=', 'HEAD'],
    expectedError: /flag not allowed: "--format="/,
    reason: '採用パスだけがコミットされたか一覧を読む --format= を固定入口は受けない。',
    alternative: 'git show --name-only --oneline HEAD（見出し行を除いてパスを比較する）',
  },
  {
    procedureOperation: 'gh-read.sh auth-status',
    source: 'codex/vk-kore/step-1-2.md:7',
    procedureNames: ['gh auth status'],
    argv: ['gh', 'auth', 'status'],
    expectedError: /gh "auth" "status" is not allowed/,
    reason: '手順の最初に `gh auth status` で認証を確認するが、固定入口に `gh auth` は無い。入口は専用の gh 設定で認証済みの前提で動く。',
    alternative: null,
  },
  {
    procedureOperation: 'gh-write.sh asset-upload',
    source: 'codex/vk-kore/step-1-2.md:18',
    argv: ['gh', 'asset-upload', 'vektor-inc/review-assets', 'vk-terminals', 'issue-523', 'mock-1.png'],
    expectedError: /gh "asset-upload" "vektor-inc\/review-assets" is not allowed/,
    reason: '仕様の質問に添えるモック画像を画像置き場のリポジトリへ上げ、`ASSET_URL=` を本文に埋め込む操作。固定入口に画像のアップロードは無い。',
    alternative: null,
  },
  {
    procedureOperation: 'repo-prepare.sh issue-branch',
    source: 'codex/vk-kore/step-1-2.md:30',
    argv: ['prepare', 'branch', 'main', '523', WORK_BRANCH],
    expectedError: /prepare "branch" is not allowed/,
    reason: '連携起動でない場合の作業ブランチ準備（通常クローンで切り替える）。固定入口は worktree 方式の `prepare worktree` / `prepare adopt-worktree` だけで、同じ働きの操作が無い。',
    alternative: 'prepare worktree',
  },
  {
    procedureOperation: 'git clone',
    source: 'codex/vk-kore/step-1-2.md:25',
    argv: ['git', 'clone', 'https://github.com/vektor-inc/vk-terminals.git'],
    expectedError: /git "clone" is not allowed/,
    reason: '`TARGET_REPO` が起動元から渡されないときだけ使う clone。固定入口は起動時に固定したリポジトリだけを扱い、clone は持たない。',
    alternative: null,
  },
  {
    procedureOperation: 'git rev-parse',
    source: 'codex/vk-kore/step-9-markers.md:93',
    argv: ['git', 'rev-parse', `refs/heads/${WORK_BRANCH}`],
    expectedError: /git "rev-parse" is not allowed/,
    reason: 'マーカー付与前に、作業ブランチの先頭コミットを `git rev-parse` で控える。固定入口に `git rev-parse` は無い。',
    alternative: 'git show -s <ref>（出力形式が違うため手順の読み替えが要る）',
  },
  {
    procedureOperation: 'git cat-file',
    source: 'codex/vk-kore/step-8-2b-split-review.md:57',
    argv: ['git', 'cat-file', '-e', `${SHA_A}^{commit}`],
    expectedError: /git "cat-file" is not allowed/,
    reason: '分割レビューで、レビュー対象コミットとマージベースがローカルに存在するか `git cat-file -e` で確かめる。固定入口に `git cat-file` は無い。',
    alternative: 'git show -s <sha>（存在しなければ失敗する。手順の読み替えが要る）',
  },
  {
    procedureOperation: 'git ls-tree',
    source: 'codex/vk-kore/step-8-2b-split-review.md:106',
    argv: ['git', 'ls-tree', SHA_B, '--', 'utils/codexTaskOps.js'],
    expectedError: /git "ls-tree" is not allowed/,
    reason: '分割レビューで、名前変更だけのファイルを mode と blob で判定するため `git ls-tree` を使う。固定入口に `git ls-tree` は無い。',
    alternative: null,
  },
  {
    procedureOperation: 'git merge-base',
    source: 'codex/vk-kore/step-8-review-gate.md:109',
    argv: ['git', 'merge-base', '--is-ancestor', SHA_B, SHA_A],
    expectedError: /flag not allowed: "--is-ancestor"/,
    reason: '再レビューで、前回依頼時の SHA が今回の head の祖先かを `git merge-base --is-ancestor` で確かめる。固定入口の `git merge-base` はリビジョンちょうど 2 つだけを受け、フラグを受けない。',
    alternative: null,
  },
  {
    procedureOperation: 'git diff',
    source: 'codex/vk-kore/step-8-2b-split-review.md:96',
    argv: ['git', 'diff', '-M', '--name-status', SHA_B, SHA_A],
    expectedError: /flag not allowed: "-M"/,
    reason: '分割レビューが名前変更の検出に使う `git diff -M`。固定入口の `git diff` は `-M` を受けない。',
    alternative: '`--no-renames` つきの `git diff`（名前変更を検出できない）',
  },
  {
    procedureOperation: 'git diff',
    source: 'codex/vk-kore/step-8-2b-split-review.md:74',
    argv: ['git', '-c', 'core.quotePath=false', 'diff', '--no-renames', '--name-only', SHA_B, SHA_A],
    expectedError: /git "-c" is not allowed/,
    reason: '分割レビューが日本語パスを引用符で囲まない出力にするため付ける `git -c core.quotePath=false`。固定入口は `git` の直後に `-c` を受けない。',
    alternative: null,
  },
  {
    procedureOperation: 'run-member-agent.sh --engine claude',
    sourceNeedle: '`claude` に解決した場合の起動',
    source: 'codex/vk-kore/step-8-review-execution.md:74',
    argv: ['member', 'start', '--engine', 'claude', '--prompt', 'review-prompt.txt', '--schema', 'review-schema.json', '--out', 'review-result.json'],
    expectedError: /engine not supported: "claude"/,
    reason: 'レビュアーを Claude Code で起動する経路。固定入口の `member start` は `--engine codex` だけに対応している（Claude Code は別対応）。',
    alternative: 'member start --engine codex',
  },
];

// 固定入口の操作ではない（コマンドとして照合する対象ではない）手順上の操作名。
const notApplicable = [
  {
    procedureOperation: 'gh-read.sh out-dir',
    source: 'codex/vk-kore/step-1-2.md:15',
    reason: '本文ファイルの置き場所を返す操作。固定入口では起動時の案内（専用入出力フォルダの絶対パス）で渡されるため、コマンドが要らない。',
  },
  {
    procedureOperation: 'run-member-agent.sh out-dir',
    source: 'codex/vk-kore/step-1-2.md:16',
    reason: 'メンバー起動用の入出力フォルダを返す操作。固定入口では起動時の案内で渡されるため、コマンドが要らない。',
  },
  {
    procedureOperation: 'gh pr edit',
    source: 'codex/vk-kore/step-1-2.md:20',
    reason: '生の `gh pr edit` は例外なく毎回承認と禁止されている文脈（step-9-markers.md:130 の `gh pr edit --add-label` も「使わない」）。PR の編集は gh-write.sh pr-edit の項目で照合する。',
  },
  {
    procedureOperation: 'gh pr checkout',
    source: 'codex/vk-kore/step-1-2.md:20',
    reason: '生の `gh pr checkout` は入口を通らない変更系として禁止されている文脈で、手順が実行する操作ではない。',
  },
  {
    procedureOperation: 'gh auth token',
    source: 'codex/vk-kore/step-1-2.md:23',
    reason: 'トークン値を出力するコマンドとして実行を禁止されている文脈で、手順が実行する操作ではない。',
  },
  {
    procedureOperation: 'gh api compare',
    source: 'codex/vk-kore/step-8-2b-split-review.md:202',
    reason: 'GitHub のコンペア API を指す説明で、手順が生の `gh api` を実行するわけではない（マージベースの取得は gh-read.sh compare-merge-base の項目で照合する）。',
  },
  {
    procedureOperation: 'git mv',
    source: 'codex/vk-kore/step-8-2b-split-review.md:99',
    reason: '名前変更と実行ビット付与が同時に起きる例を説明する文中の例示で、手順が実行する操作ではない。',
  },
];

// 後続の手順更新に先立って実装した操作。手順が採用した時点で出典付きの requiredOperations へ移す。
const launcherOnlyOperations = [
  { procedureOperation: 'gh run failed-log', source: null, argv: ['gh', 'run', 'failed-log', '49475952675', '152307455364'], expected: { operation: 'run-failed-log', bin: 'gh' }, note: 'issue #718 で追加。作業ペインの生成案内に記載し、vk-agents 側の手順への採用前のため出典は未登録。' },
  { procedureOperation: 'protected-sync', source: null, argv: ['protected-sync', '.agents/skills/vk-orchestrator-helper/SKILL.md'], expected: { operation: 'protected-sync' }, note: 'issue #557 で追加。vk-orchestrator 側の利用手順更新に先行するため、手順の出典は未登録。' },
  { procedureOperation: 'issue-link-sub', source: null, argv: ['gh', 'issue', 'link-sub', '1050', 'vektor-inc/vk-terminals', '654'], expected: { operation: 'issue-link-sub' }, note: 'issue #654 で追加。Codex 版 vk-kore の分割手順への接続（vektor-inc/vk-orchestrator#1052）に先行するため、手順の出典は未登録。' },
];

module.exports = {
  SNAPSHOT_VK_AGENTS_COMMIT,
  requiredOperations,
  launcherOnlyOperations,
  knownGaps,
  notApplicable,
};
