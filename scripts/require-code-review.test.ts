import { execFile, execFileSync } from 'node:child_process';
import { cpSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { availableParallelism, tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterAll, beforeAll, expect, test } from 'vitest';

const hook = resolve(dirname(fileURLToPath(import.meta.url)), '../.claude/hooks/require-code-review.mjs');
let repo: string;

beforeAll(() => {
  repo = mkdtempSync(join(tmpdir(), 'review-hook-'));
  const git = (...args: string[]) => execFileSync('git', args, { cwd: repo });
  git('init', '-q');
  git('remote', 'add', 'origin', 'https://github.com/o/r.git');
  git('remote', 'add', 'upstream', 'git@github.com:up/r.git');
  git('remote', 'add', 'mirror', 'https://gitlab.com/other/repo.git');
  git('remote', 'add', 'work', 'git@github-work:alias/r.git');
  mkdirSync(join(repo, '.claude', 'hooks'), { recursive: true });
  cpSync(hook, join(repo, '.claude', 'hooks', 'require-code-review.mjs'));
  writeFileSync(join(repo, 'file.txt'), 'one\n');
});

afterAll(() => rmSync(repo, { recursive: true, force: true }));

function denied(command: string, env: Record<string, string> = {}): Promise<boolean> {
  return new Promise((done, fail) => {
    const child = execFile(
      'node',
      [hook],
      {
        encoding: 'utf8',
        env: { ...process.env, GH_REPO: '', GH_HOST: '', ...env },
      },
      (error, out) => (error ? fail(error) : done(out.includes('"permissionDecision":"deny"'))),
    );
    child.stdin?.end(JSON.stringify({ tool_input: { command }, cwd: repo }));
  });
}

// Each check starts the hook in its own process, so checks run a few at a
// time instead of one after another. Every check finishes before the test
// reports the ones that got the wrong decision.
async function expectDecisions(commands: string[], expected: boolean) {
  const queue = [...commands];
  const wrong: string[] = [];
  await Promise.all(
    Array.from({ length: availableParallelism() }, async () => {
      for (let command = queue.shift(); command !== undefined; command = queue.shift()) {
        try {
          if ((await denied(command)) !== expected) wrong.push(command);
        } catch (error) {
          wrong.push(`${command}: ${(error as Error).message}`);
        }
      }
    }),
  );
  expect(wrong, `expected denied=${expected}`).toEqual([]);
}

// Each of these may open a pull request, so it needs a recorded review.
const gated = [
  'gh pr create --title x',
  'gh api repos/o/r/pulls -f title=x -f head=b -f base=main',
  "gh api 'repos/o/r/pulls' -F body=@body.md -f title=x",
  'gh api /repos/{owner}/{repo}/pulls --input pr.json',
  'gh api repos/:owner/:repo/pulls -f title=x',
  'gh api -X POST repos/o/r/pulls',
  'gh api --method=POST repos/o/r/pulls',
  'gh api -XPOST repos/O/R/pulls/',
  'gh api repos/o/r/pulls -ftitle=x -fhead=b -fbase=main',
  'gh api repos/o/r/pulls -if title=x',
  'gh api https://api.github.com/repos/o/r/pulls -f title=x',
  'gh -R o/r api repos/o/r/pulls -f title=x',
  'gh api repos/up/r/pulls -f head=me:b -f base=main',
  'gh api repos/o/r/pulls -f title=x && cd ..',
  // Text in a body doesn't make the call a read.
  'gh api repos/o/r/pulls -f title=x -f body="List them with gh api -X GET repos/o/r/pulls"',
  'gh api -X GET repos/o/r/pulls; gh api repos/o/r/pulls --input pr.json',
  // Forms the word reader doesn't follow count as opening one.
  'gh api repos/o/r/pulls 2>&1 -f title=x',
  'gh api 2>/dev/null repos/o/r/pulls -f title=x',
  'gh api $(echo repos/o/r/pulls) -f title=x',
  'PR_URL="$(gh api repos/o/r/pulls -f title=x --jq .html_url)"',
  'bash -c "gh api repos/o/r/pulls -f title=x"',
  'sudo -u gh gh api repos/o/r/pulls -f title=x',
  "cat <<'EOF' > pr.json && gh api repos/o/r/pulls --input pr.json\n{}\nEOF",
  'gh api "repos/$GITHUB_REPOSITORY/pulls" -f title=x',
  'gh api "$URL" -f title=x',
  'gh api graphql -f query="$Q"',
  "# don't forget the base\ngh api repos/o/r/pulls -f title='x' -f head=b -f base=main",
  'gh api -f title=x -f head=b -f base=main -- repos/o/r/pulls',
  "gh api repos/o/r/pu''lls -f title=x",
  'gh api graphql -f query="mutation { createPullRequest(input: {}) { clientMutationId } }"',
  // Calls inside compound commands and function bodies.
  'if true; then gh api repos/o/r/pulls -f title=x; fi',
  'if ! gh api repos/o/r/pulls -f title=x; then echo failed; fi',
  'while true; do gh api repos/o/r/pulls -f title=x; break; done',
  'open_pr() { gh api repos/o/r/pulls -f title=x; }; open_pr',
  'function open_pr { gh api repos/o/r/pulls -f title=x; }',
  'case x in x) gh api repos/o/r/pulls -f title=x;; esac',
  'if false; then :; elif true; then gh api repos/o/r/pulls -f title=x; fi',
  'if false; then :; else gh api repos/o/r/pulls -f title=x; fi',
  'until gh api repos/o/r/pulls -f title=x; do sleep 1; done',
  '{ gh api repos/o/r/pulls -f title=x; }',
  'coproc gh api repos/o/r/pulls -f title=x',
  'coproc P { gh api repos/o/r/pulls -f title=x; }',
  'PR_URL="$(gh pr create --title x --body y)"',
  "bash -c 'gh pr create --fill'",
  'for n in 1; do gh api "repos/o/r/$KIND" -f title=x; done',
  'gh api "$API/repos/o/r/pulls" -f title=x',
  // Double quotes still run substitutions.
  'echo "made `gh api repos/o/r/pulls -f title=x --jq .number`"',
  'echo "made $(gh api repos/o/r/pulls -f title=x --jq .number)"',
  // A wrapper in front of a shell, and shell options combined with -c.
  "timeout 60 bash -c 'gh api repos/o/r/pulls -f title=x'",
  "sudo bash -c 'gh pr create --fill'",
  "env FOO=1 sh -c 'gh pr create --fill'",
  "xargs sh -c 'gh api repos/o/r/pulls -f title=x'",
  "bash -lc 'gh api repos/o/r/pulls -f title=x'",
  'nice gh api repos/o/r/pulls -f title=x',
  'stdbuf -oL gh api repos/o/r/pulls -f title=x',
  // A `<<` that opens no heredoc doesn't hide the lines after it.
  "cat > body.md <<'EOF'\nUse cat <<EOF2 to write it\nEOF\ngh api repos/o/r/pulls -F body=@body.md -f title=x",
  "gh api repos/o/r/issues/1/comments -f body='use <<X'\ngh api repos/o/r/pulls -f title=x",
  'git commit -m "see <<EOF"\ngh api repos/o/r/pulls -f title=x',
  'echo $((1<<2))\ngh api repos/o/r/pulls -f title=x',
  'cat <<<word\ngh api repos/o/r/pulls -f title=x',
  'cat <<EOF\ngh api repos/o/r/pulls -f title=x',
  "cat <<'EOF' > body.md && gh pr create -F body.md\ntext\nEOF",
  // A path the command doesn't spell out.
  'cat path.txt | xargs gh api -f title=x -f head=b -f base=main',
  'xargs -a path.txt gh api -f title=x',
  'gh api graphql -f "$K"=@q.graphql',
  // A method the hook can't read may be POST.
  'METHOD=POST; gh api repos/o/r/pulls -X "$METHOD" -f title=x',
  'gh api repos/o/r/pulls --method=$METHOD -f title=x',
  'gh api repos/o/r/pulls -X $(echo POST) --input pr.json',
  // gh reads -X=POST as -X POST.
  'gh api -X=POST repos/o/r/pulls --input pr.json',
  'gh api -iX=POST repos/o/r/pulls --input pr.json',
  'gh api repos/o/r/pulls -f=title=x -f=head=b',
  // A script the shell reads from stdin.
  "bash <<'EOF'\ngh pr create --fill\nEOF",
  "bash -s <<'EOF'\ngh api repos/o/r/pulls -f title=x\nEOF",
  "echo 'gh pr create --fill' | bash",
  // An apostrophe in a comment or an earlier string doesn't hide the call.
  "# open the PR now that it's reviewed\ngh pr create --title 'fix: x' --body-file b.md",
  "git commit -m \"it's done\" && git push && gh pr create --title 'fix: x' --fill",
  // Text in a body isn't an assignment, and an SSH alias may be github.com.
  "gh api repos/o/r/pulls -f title=x -f body='Set GH_HOST=ghe to use it'",
  'bash -c \'gh api repos/o/r/pulls -f title=x -f body="Set GH_HOST=ghe"\'',
  'gh api repos/alias/r/pulls -f title=x',
];
const reads = [
  'gh api repos/o/r/pulls',
  'gh api -X GET repos/o/r/pulls -f state=open',
  'gh api repos/o/r/pulls/12/comments -f body=x',
  'gh api repos/o/r/pulls/12/comments -f body="see repos/o/r/pulls"',
  'gh api repos/o/r/pulls --paginate | jq length; gh api repos/o/r/issues/3/comments -f body=x',
  'gh api repos/o/r/pulls/12 -X PATCH -f title=x',
  "git commit -m 'gh api repos/o/r/pulls -f title=x'",
  'gh api graphql -f query="query { viewer { login } }"',
  "gh api graphql -f query='mutation($id: ID!) { resolveReviewThread(input: {threadId: $id}) { thread { isResolved } } }' -f id=PRRT_abc",
  "gh api repos/o/r/pulls/12/comments/34/replies -f body='Fixed `foo` with the env command'",
  'git commit -m "$(cat <<\'EOF\'\nfeat: gate gh api repos/OWNER/REPO/pulls\nEOF\n)"',
  "gh api repos/o/r/pulls --jq '.[].number' | xargs -I{} gh api repos/o/r/pulls/{}/reviews",
  'gh api repos/o/r/pulls/12 -X PATCH -f body="$(cat body.md)"',
  'echo gh api repos/o/r/pulls -f title=x',
  // Single quotes keep backticks and $(...) as text.
  "gh api repos/o/r/issues/1/comments -f body='Example: `gh api repos/other/repo/pulls -f title=x`'",
  "gh api repos/o/r/issues/1/comments -f body='Run $(gh api repos/other/repo/pulls -f title=x)'",
  // A variable that only picks the thread or issue isn't a pull request.
  'for n in 12 13; do gh api repos/o/r/issues/$n/comments -f body=done; done',
  'if [ -n "$PR" ]; then gh api repos/o/r/issues/$PR/comments -f body=x; fi',
  "gh api repos/o/r/pulls/$N/requested_reviewers -f 'reviewers[]=me'",
  // A shell that runs a file, or a script that only reads.
  'bash scripts/check.sh && gh pr view 12',
  'pnpm test; sh ./x.sh; gh pr checks 12',
  "bash -lc 'gh pr view 12'",
  "bash -lc 'gh api repos/o/r/pulls'",
  // GraphQL variables read from the shell don't make the query unreadable.
  'gh api graphql -f query=\'mutation($id: ID!) { resolveReviewThread(input: {threadId: $id}) { thread { isResolved } } }\' -f id="$THREAD"',
  "gh api graphql -F number=$PR -f query='query($number: Int!) { viewer { login } }'",
  'gh pr view 12; echo $((1<<2)); gh api repos/o/r/pulls',
  'gh api -X=GET repos/o/r/pulls -f state=open',
  'gh api -X "$METHOD" repos/o/r/issues/1/comments -f body=x',
  'git commit -m "it\'s done" && gh pr view 12',
  'git commit -m "docs: mention gh pr create and don\'t gate it"',
  // A heredoc closed by `EOF)` still ends there.
  'gh api repos/o/r/issues/1/comments -f body="$(cat <<EOF\ntext\nEOF)"',
  'gh api user\nx=$(cat <<EOF\nbody\nEOF)',
];
// Refused even after a review: they go somewhere the review doesn't cover.
const refused = [
  'gh api repos/other/repo/pulls -f title=x',
  'GH_REPO=other/x gh api repos/{owner}/{repo}/pulls -f title=x',
  'gh api user; cd /tmp && gh api repos/o/r/pulls -f title=x',
  'gh api https://ghe.corp.example/api/v3/repos/o/r/pulls -f title=x',
  // A cd inside a script or substitution moves where gh runs.
  "bash -c 'cd /tmp && gh api repos/{owner}/{repo}/pulls -f title=x'",
  'echo "$(cd /tmp; gh api repos/{owner}/{repo}/pulls -f title=x)"',
  // A REST call elsewhere next to a CLI one, and a call sent to another host.
  'gh pr create --fill; gh api repos/other/repo/pulls -f title=x',
  'GH_HOST=ghe.corp gh api repos/o/r/pulls -f title=x',
  // The same variables set inside a script or substitution.
  "bash -c 'GH_REPO=other/x gh api repos/{owner}/{repo}/pulls -f title=x'",
  'bash -c "GH_REPO=other/x gh api repos/{owner}/{repo}/pulls -f title=x"',
  'echo "$(GH_REPO=other/x gh api repos/{owner}/{repo}/pulls -f title=x)"',
  "bash -c 'GH_HOST=ghe.corp gh api repos/o/r/pulls -f title=x'",
];

test('blocks opening a pull request, by CLI or REST, before a review', { timeout: 120_000 }, async () => {
  await expectDecisions([...gated, ...refused], true);
  await expectDecisions(reads, false);
});

test('allows opening one over REST once the review is recorded', { timeout: 120_000 }, async () => {
  execFileSync('node', [hook, '--mark', repo]);
  await expectDecisions(gated, false);
  await expectDecisions(refused, true);
  expect(
    await denied('gh api repos/{owner}/{repo}/pulls -f title=x', { GH_REPO: 'other/x' }),
    'GH_REPO in the environment',
  ).toBe(true);
  expect(await denied(gated[1], { GH_HOST: 'ghe.corp.example' }), 'GH_HOST in the environment').toBe(true);
  expect(await denied(gated[1], { GH_HOST: 'github.com' }), 'GH_HOST set to github.com').toBe(false);
  writeFileSync(join(repo, 'file.txt'), 'two\n');
  expect(await denied(gated[1]), 'an edit after the review blocks it again').toBe(true);
});
