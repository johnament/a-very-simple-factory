# Ticket factory: design

A script that works through a GitHub milestone, or the issues that have none: it
plans the tickets, has missing mockups drawn, and has agents build what is ready.

## Shape

`factory.mjs`: Node, no dependencies. It runs `claude -p` for
each job and `gh` and `git` itself.

The order is `plan`, `mock`, review the mockups, `plan` again, `build`. `build`
may run on ready tickets while other mockups are still being reviewed.

### `plan [<milestone>]`

An agent that can read but not edit goes through the issues, their
comments, the boards and comments on the mockup canvas, and the code. It returns:

- The build order, the approach for each ticket, and each ticket's state
  (`ready`, `needs-mockup` or `needs-answer`) with the reason. The script, not
  the agent, adds a hash of each issue's title and body, taken from the text the
  agent was given.
- A priority for each ticket, with a reason, weighing how likely a problem is to
  be met, what goes wrong then and what waits on it. `plan` names the high ones,
  those worth closing and those best done together, and closes nothing. A team
  comment on the issue overrides it. `build` takes higher priority first where
  dependencies allow. A ticket carried over keeps the priority it had.

The script writes these to [one comment on each issue](#the-plan-comment).

Each open question is posted as a comment on its issue, and the issue is
labelled `needs-answer` or `needs-mockup`. The person answers by replying there.
The next run reads the replies, drops the label once settled, and asks a
follow-up if something is still open.

`plan` ends by printing what to do next for each ticket not recorded as
finished, including those kept from an earlier plan: answer, run `mock`, wait for
a mockup, or run `build`. Ready means `ready`, with no open pull request and no
unfinished `dependsOn`. A ready ticket this run did not read, whose title or
body changed since it was planned, is listed to be planned again, as `build`
would skip it. Without a milestone each ticket's issue is looked up
again, for a milestone it has been given and, if this run did not read it, a
`needs-answer` or `needs-mockup` label that `build` would skip it for.

A `ready` ticket is labelled `ready-to-build`, to find work that can be started.
That covers questions and mockups only, so a ticket waiting for another one has
it too. `build` removes it once the pull request is open, and `plan` leaves it
off a ticket recorded as finished, or with an open pull request on a
`factory/<number>-` branch. A failed build keeps it. A build that stops on a
question removes it and adds `needs-answer`.

Only comments from the repository's owners, members and collaborators reach an
agent. `--dry-run` says what would be posted and labelled, and does neither. A
planner that cannot read the canvas stops the run.

A ticket that needs a mockup or an answer is never `ready`. A product rule the
ticket doesn't state is a question, not a guess.

`--max`, `--label`, `--sort updated` and `--unplanned` (no `needs-answer`,
`needs-mockup` or `ready-to-build` label, and not recorded as `done` in its plan
comment) narrow or order the issues. Finished tickets are left
out before `--max` is applied, so they take none of its places. With a
milestone, `--max`, `--label` and `--unplanned` also keep an open finished
ticket of that milestone that was not planned for it, so new tickets can
depend on it. A run that may not see every ticket keeps the still-open tickets
of the earlier plan, and tells the planner about them so new tickets can depend
on them. Only the tickets the planner was given are taken from its answer, so
issue text cannot add one.

#### Without a milestone

The issues are the person's own open ones with no milestone. Outsiders can open
issues but cannot set a milestone, so the author filter does the job the milestone
did. `--issue <n>` takes one issue from any author, as naming it vouches for it.
This includes issues the factory's agents filed, since they use the person's login.

The planner is also given the open milestones, and names the one each ticket
belongs in. The script assigns it, except in a dry run, and says which tickets
none matched. There are no shared notes or canvas, unless `--issue` names an
issue that is already in a milestone. The comment records that the ticket was
planned without a milestone, and a plain `build` finds it by that, never by
asking for issues with no milestone.

### `mock <milestone>`

One agent at a time adds or revises boards on the existing canvas
(the one claude.ai artifact link in the milestone's description) for `needs-mockup` tickets, reading its
comments first and leaving approved boards alone. A ticket may say its mockup
waits for something else; it is left until then.

The drawing agent can edit code, so `mock` follows the same rule as `build`: a
ticket whose issue's title or body no longer matches the plan's hash, or that has
none, is skipped until `plan` is run on it again. A dry run says so too. The copy
that was compared is the one in the prompt.

The boards and the comments about them stay on that canvas. The person approves
each board with a comment there, or comments on the issue that its boards are
approved, or says so in the issue's text. `mock` is told that a person's comment
on the ticket's issue, or its text, approves those boards as a canvas comment
does, so it never revises or replaces them; the factory's own comments do not
count. So that boards approved on other issues are left alone too, it is also given
the team's comments on the other issues of every milestone that links to the same
canvas, and every approval a plan comment records, of closed issues too.
All this is appended to replaced wording too. Agents open the canvas with the `claude-artifacts` tools; `--tools`
is never passed, as it removes them. On the canvas, replies written by an agent
never count, and neither do other people's comments.

Headless agents get the canvas tools only with `CLAUDE_CODE_ARTIFACT=1`, which
is undocumented and could change. If it does, `mock` fails and says so. Only
`mock` may change the canvas, and only it, and `plan` and `build` when there is a
canvas to read, are given those tools.

Every agent is started without the person's plugins and MCP servers, as each adds
to a context that is read again on every call. This is done with `--settings`,
naming each one to switch off (`setup.mjs`), and not with `--strict-mcp-config`,
which takes two canvas tools away. Hivemind and what `keep` names are left on.

### `build [<milestone>]`

The tickets are those whose plan comment says they were planned for the
milestone, or without one. One whose issue is closed is skipped, so what depends
on it no longer waits; one whose issue was deleted took its comment with it. With
a milestone, one whose issue has left it is skipped, and what depends on it
waits. A dependency a person wrote into a comment, on an open issue not planned
here, is waited for too. `mock` draws nothing for a finished ticket.

A finished ticket is never rebuilt on its own, whether its pull request was
closed unmerged or merged into a parent branch. While its issue is open, `build`,
dry run included, says it skips it. To build it again, the person deletes its
plan comment, its worktree, and its local and remote branch.

An author outside the team can edit an issue after it was vetted, and the build
agent can edit code. So an unfinished ticket whose title or body no longer
matches the plan's hash, or that has none, is skipped until `plan` is run on it
again, and what depends on it waits. This applies to every ticket, whoever wrote
it. A ticket carried over by a partial run keeps its hash. The issue is fetched
once, and that copy is both compared and given to the agent. Comments need no
hash, as only the team's reach an agent.

The build, repair, review and drawing agents are all given that compared copy,
told to use no other, and denied `gh issue view`, which would show later edits and
outsiders' comments. The rule covers every issue, not only the ticket's. It is
denied under `hivemind gh` too, as Hivemind's hook rewrites the command to that.
The deny rule is not a complete barrier: `gh api` and `gh issue list`, for two,
still work, and the review agent needs `gh` to file issues. Past the rule, only
the prompt's words keep an agent from the live issue.

Without a milestone, asking for issues with none would lose the ones just
assigned. Ones labelled `needs-answer` or `needs-mockup` are skipped. A ticket
with a milestone gets its notes and canvas.

`ready` tickets are built in groups. The plan comment lists the files each ticket
is likely to touch and the tickets it depends on. Tickets that overlap or depend on
each other form one group, and so do all tickets that change the database
schema. Work that overlaps an open pull request is based on it, and a ticket's branch
holds the open pull requests of every ticket it depends on. Where those are in
separate stacks, the ticket stops until one is merged.

Within a group, tickets are built one at a time as a stack. Separate groups are
built in parallel (three at once by default), each starting from `main`, each in
its own git worktree with its own test ports.

## Several runs on one machine

Runs in the same checkout share locks in `factory/` under git's common directory.
A lock is a file naming the process that holds it; one released, or whose process
is gone, is free. Taking one makes the next numbered file, which only one process
can do, so two runs that find a dead holder cannot both take over.

- `ticket-N` is claimed before a ticket is built, and its progress read again
  after: another run may have finished it since this one read the issues. If
  another has worked on it at all, the issue is read again too, and checked as at
  the start. A run that can't claim it skips it, and what depends on it waits.
- `publish` is held while branching and while publishing, so the check against
  open pull requests always sees what another run has just opened.
- `slot-N` numbers a lane's ports. A run takes the lowest free slots, as many as
  it has groups to build at once, and keeps them until it ends.
- `comment-N` is held from reading a plan comment to writing it, so a plan run
  cannot write over progress a build recorded in between.

A run writes only the comments of the tickets it works on, so no shared file is
rewritten whole. A reused process id makes a dead lock look held. Locks do not
reach other machines or clones.

For each ticket:

1. A fresh agent writes the test, sees it fail, builds the change and
   commits.
2. The script runs the project's checks.
3. A second agent runs a high-effort code review and fixes what belongs to the
   change. Of the rest it files only what a person is likely to meet in normal
   use, or what loses or wrongly publishes work, and adds another case of an
   open issue's problem to that issue instead. The script gives it the numbers
   and titles of your other open issues that have no pull request. Agents that
   can edit code are not given the comments reviews add. Bugs go into the triage milestone (`triageMilestone`,
   `Triage`), which the script makes if there is none, so that they do not refill
   the milestone being built. If the person closed it, they get no milestone. A
   comment the review adds is marked, as it is posted from the person's account
   and would otherwise read as their word. These rules are appended to the
   review's wording, so a project's own keeps them. They are instructions: no
   code checks what the agent files. With them go two more: filing is the
   agent's own job, once a review it runs has returned, and findings lists
   everything filed or commented on; and a review that returns no report is said
   so in findings, with what was checked by hand.

   This agent is run in two calls. The first asks for no shape (no
   `--json-schema`): a review skill that forks is otherwise given the tool that
   reports in that shape, puts its report there, and returns "ended without a
   final reply" to the agent. The second resumes the session (`--resume`) for
   findings and summary, with the same denied tools. The CLI holds a resumed
   call's `--max-budget-usd` against that call alone, though the
   `total_cost_usd` it reports includes the session's earlier spend, so the
   second call is given the budget less the first's cost. With nothing left it
   is not made, and the ticket stops. If the second call is not made or fails,
   what the first said is shown with the error, as it may be the only account of
   what was fixed or filed. (Seen with Claude Code 2.1.358.)

   A fork may be given the agent's whole prompt as background, and with it can
   fix, commit or file by itself. The wording tells it to file nothing; no code
   stops it.
4. The script runs the checks again.
5. The script compares the files actually changed with every open pull request.
   On an overlap it rebases onto that branch, runs the checks again and stacks
   there. Then it pushes and opens the pull request.

The description is the project's `.github/pull_request_template.md`, filled in by
a further read-only agent before publishing, or else the factory's own template,
filled in by the script. The script adds the notice and `Closes #N` above either.

Other tickets are skipped and listed with the reason.

## The plan comment

GitHub is the only record of a ticket's plan and progress; only worktrees stay
local. Each issue has one comment, posted once and then edited through
`gh api`. It has a part a person reads and may edit (state, dependencies,
expected files, approach), then the progress, then a hidden JSON block (text
hash, priority, approvals, milestone, whether planned without one, and
progress). Anyone who can read the issue can read all of it.

- It is read only from a comment the running account posted
  (`viewerDidAuthor`), as anyone can copy its layout. It is left out of the
  comments agents are given, so it is never a reply or a question. The planner
  gets the current plan separately, to revise, told if a person edited it.
- It is read again just before each write, under its lock, so a plan run keeps
  the progress and a progress write keeps the readable part, byte for byte.
- One that can't be parsed skips its ticket and says why. Nothing older is used
  instead, and one whose hidden block is broken is never written over.
- The mockup guard is applied on reading: a missing or drawn mockup is never
  `ready`, whatever the comment has been edited to say.
- An edited approach is part of what a build started from, so it is built again.
  The edit stays noted after a plan has written over it.
- A comment whose readable part changed while the planner ran is not written over.
- A comment is kept under GitHub's 65,536 characters by cutting the longest
  reports. A failure is recorded as its first line, or for a command only its
  name and exit code. The whole of it is kept in the worktree's git folder, for
  the next agent on that machine.
- An issue whose list entry has 100 comments is read again by itself, as a list
  holds no more.

Records an earlier version left in `.factory/**/state.json` and
`.factory/approvals.json` are copied into comments by the next `plan`, and the
files are then renamed to `*.carried`. An unfinished one is copied only where its
worktree is.

## Failure and resuming

Before it starts, `build` makes a commit with `git commit-tree`, signed if
`commit.gpgsign` is set, so that a locked signing key stops the run before any
agent is paid for. Nothing points at that commit. A key can still lock partway
through, so a ticket that stops is reported with its reason, what the last build,
repair or review agent said (also kept in the plan comment), its worktree and branch,
and the command to run again.

A ticket gets one repair attempt. If it still fails, its group stops, so nothing
is stacked on a broken branch. Other groups carry on. Progress is recorded in each
ticket's plan comment, and running `build` again carries on from there. A step that already
happened (branch, push, pull request) is found and not repeated.

With no worktree on this machine, but a recorded branch that is on the remote,
the worktree is made from that branch, with the recorded base. Its steps count
only if the branch holds the commit they were done on, so work that was never
pushed is done again. With no such branch, the ticket starts from the base.

An unfinished ticket's record also holds the last step it finished (built,
checked, reviewed, described, pushed), the commit it was done on and what the
later steps need from it. The next run continues after that step. Built is the
build agent returning with commits or changes and no question. The later steps
count only while the branch is on the recorded commit with nothing uncommitted;
otherwise the work is checked and reviewed again, without being built again.
Uncommitted work is first committed by a short agent, whose wording a project
cannot replace. It goes through the person's signing setup. If it leaves
anything uncommitted, the ticket stops and names it, so that no later agent is
told to commit it. An edited issue, or a new comment from the team, starts again
from the build. So does a conflict when stacking, or a push refused by a hook or
the remote, as running the same step again would only fail again; a remote that
moved or could not be reached does not. The pull request's summary is the
review's where work was committed after the build reported. A rebase by the script keeps the steps, unless a
repair changed the work afterwards. A later push replaces only the commit an
earlier run pushed (`--force-with-lease`), and is a plain push where the branch
already has what the remote holds. A worktree that is not on its ticket's
branch, as during a rebase, is left as it is and the ticket stops. Nothing is
reset, cleaned or removed.

## Limits

- Works in its own git worktrees. The person's checkout is not touched.
- Before its first git command the script drops the variables listed by `git
  rev-parse --local-env-vars`, such as `GIT_DIR`, so that git, the agents, setup
  and checks act on the folder each is run in. `GIT_CONFIG_COUNT` and
  `GIT_CONFIG_PARAMETERS` are kept: a person may set config on purpose, and git
  does not let it choose the repository or worktree.
- Agents run in auto permission mode, never with permissions skipped. Only the
  script pushes. Nothing merges, releases or deploys.
- Each agent has a spending cap, set by a flag.
- Only automated checks run, so each pull request description starts by saying
  that manual verification may still be required. The agents, or the factory's
  template, are given what the review found.

## Shared memory

Agents already connect to Hivemind. The script finds the project name once and
adds it to every prompt: search before starting, save what a later agent would
need. The ticket, its comments and `CLAUDE.md` beat any note, and a note
that affects a decision is quoted. A retried ticket is told what failed last
time. The factory's own state stays on the issues, not in memory.

## Configuration

`factory.config.json` at the root of the checkout the factory is run in holds
everything about the project: where checks run, the setup and check commands,
what counts as a test, environment and per-slot test ports, the base branch and
remote, folders where any two changes overlap, the rules file, the milestone
for features and replacement prompt wording. `tests` and `checks` are required, and an unknown setting is
refused.

The milestone's description is shared by all its tickets: every agent gets it as
the person's notes. The rules file says how work is done, a ticket and the
team's comments beat the notes, and the notes beat Hivemind. The canvas is the
one artifact link in it.

## Prompts

Each prompt in `prompts.mjs` is default wording followed by a part that is always
appended: the safeguards, then the step's data and output fields. The `prompts`
setting names files that replace the wording of `plan`, `mock`, `build`, `repair`
or `review`. The files are read with the configuration, so an unknown step, or a
missing or empty file, stops the run before any agent starts. Memory and milestone notes
are appended after that. The safeguards are only words to the agent; what is
enforced is unchanged: denied tools, the checks, and only the script pushing.
Filling in a pull request template has no replaceable wording.

## Testing

`--dry-run` shows what would run. A test with a fake `claude` and a fake `gh`
covers ordering, skipping tickets that aren't ready, asking each question once, stopping on failure and resuming. The fakes reject what the real
commands reject.

