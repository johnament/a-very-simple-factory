# A very simple factory

Works through a GitHub milestone with Claude agents: plans the tickets, draws
missing mockups, and builds what is ready into pull requests.

## Needs

Node 24, `git`, `gh` with the `gh stack` extension, and `claude`. Hivemind is
used if `hivemind` is installed.

## Install

```bash
ln -s "$PWD/factory.mjs" ~/.local/bin/factory
```

## Use

Run it inside the checkout of the project it should work on.

```bash
factory plan  <milestone>   # sort the tickets; post open questions on the issues
factory mock  <milestone>   # draw or revise the missing mockups on the canvas
factory plan  <milestone>   # pick up your replies and approvals
factory build <milestone>   # build what is ready and open pull requests
```

| Flag | Default | |
|---|---|---|
| `--parallel` | 3 | groups built at once |
| `--budget` | 10 | most one agent may spend, in US dollars |
| `--model` | Claude's own | |
| `--dry-run` | | `plan` runs the agent but posts nothing; `mock` and `build` list what they would do |

Nothing merges, releases or deploys. No pull request has been clicked through in
a browser, and each one says so.

## Set up a project

Add `.factory/` to `.gitignore`; plans and state are kept there. Add
`factory.config.json` at the root:

| Setting | Default | |
|---|---|---|
| `tests` | required | pattern that at least one changed file must match |
| `checks` | required | commands that must pass before a pull request |
| `setup` | `[]` | commands run in a new worktree |
| `app` | `.` | folder that setup and checks run in |
| `testName` | `test` | what agents call the test to write |
| `env` | `{}` | environment for setup, checks and agents |
| `ports` | `{}` | variable name and first port; each parallel lane adds 100 |
| `exclusive` | `[]` | folders where any two changes count as overlapping |
| `base`, `remote` | `main`, `origin` | |
| `rules` | `CLAUDE.md` | the project's working rules |
| `followUpMilestone` | `Follow-up` | where features found in review are filed |

Commands are lists of arguments:

```json
{ "tests": "\\.test\\.js$", "checks": [["npm", "test"]] }
```

## The milestone

Its description is given to every agent as notes on all its tickets. A
`claude.ai` artifact link in it is the mockup canvas; more than one is refused.

## Questions and approvals

- Open questions are posted on the issue, which is labelled `needs-answer`.
  Reply there. Only owners, members and collaborators are read.
- A ticket waiting for a mockup is labelled `needs-mockup`. Approve its board
  with a comment on the canvas.

## Worth knowing

- Headless agents get the canvas tools only with `CLAUDE_CODE_ARTIFACT=1`, which
  the factory sets. It is undocumented and could change.
- Never pass `--tools` to an agent that needs the canvas: it removes those tools.
- A group stops at its first failure. Running `build` again carries on.

## Develop

```bash
node --test "*.test.mjs"
```

The tests use a fake `claude` and a fake `gh`. A fake must reject what the real
one rejects.

`docs/` holds the design.
