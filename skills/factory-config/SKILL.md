---
name: factory-config
description: Use when setting up a repository for the factory (factory plan, mock, build), when factory.config.json is missing, refused or needs changing, or when factory builds fail in setup or checks.
---

# factory.config.json

The factory plans and builds a milestone's issues, or the person's own issues
that have no milestone. The file sits at the root of the project the factory works on. It decides what
must pass before an agent's work becomes a pull request, so take every value
from the repository. Do not guess from the language or framework.

## Read first

- CI workflows: the closest thing to a list of what must pass, and how to set up.
- The manifest and task files (`package.json`, `Makefile`, `pyproject.toml`, ...).
- The rules file (`CLAUDE.md`, `AGENTS.md`, `CONTRIBUTING.md` or `README.md`).
- Where tests live and how they are named.
- `git remote -v` and the default branch.

## Settings

Only `tests` and `checks` are required. Leave out any setting whose default is
right. Unknown settings are refused, and JSON allows no comments.

| Setting | Default | Meaning |
|---|---|---|
| `tests` | required | JavaScript regular expression. At least one added or modified file, as a path from the repository root, must match; deleting or only renaming does not count. Escape backslashes for JSON |
| `checks` | required | Commands that must all pass before a pull request |
| `setup` | `[]` | Commands that make a new worktree ready, such as installing dependencies |
| `app` | `.` | Folder that setup and checks run in |
| `testName` | `test` | What agents are told to write first, such as "Playwright spec" |
| `rules` | `CLAUDE.md` | The rules file agents follow. Set it if there is no `CLAUDE.md` |
| `env` | `{}` | Environment for setup, checks and agents |
| `ports` | `{}` | Variable name and first port. Each lane slot adds 100. A slot is one group being built, and runs at once in the checkout never share one |
| `exclusive` | `[]` | Folders where any two changes count as overlapping, such as database migrations |
| `base`, `remote` | `main`, `origin` | Where branches start and go |
| `followUpMilestone` | `Follow-up` | Where features found in review are filed |
| `triageMilestone` | `Triage` | Where bugs found in review wait to be triaged; made if missing |
| `prompts` | `{}` | Step (`plan`, `mock`, `build`, `repair`, `review`) and a committed file, from the repository root, whose text replaces the factory's wording |
| `keep` | `[]` | Plugins and MCP servers agents need, by their name in `claude plugin list` or `claude mcp list` |

Leave `prompts` out unless the person asks for their own wording. Custom prompts
can have unintended side effects and results may vary; say so. The factory still
appends its safeguards and each step's data, so don't repeat them in the file,
and never write wording that argues with them. An unknown step, or a missing or
empty file, is refused.

Agents are started without the person's plugins and MCP servers, except
Hivemind; the canvas tools, the built-in skills and the project's instructions
stay. Set `keep` only if the setup, checks or rules file show that a build needs
one, such as a server the rules file tells agents to use, and say why. A plugin's
server is kept by keeping the plugin.

There is no setting for the pull request description: the factory has an agent
fill in `.github/pull_request_template.md` if the repository has one.

## Commands

Each command is a list of arguments, run without a shell: `["npm", "test"]`.
For `&&`, pipes or `$VAR`, use `["sh", "-c", "..."]`.

- They run in a new git worktree, which has only committed files: no installed
  dependencies and no `.env`. `setup` must provide what the checks need.
- `setup` runs again on a retry, so it must be safe to repeat.
- Neither may leave files that git would report. Uncommitted or untracked files
  stop the build, so ignore build output in `.gitignore`.
- They run unattended: no watch mode and no prompts.
- Groups run in parallel, and so can several `build` runs. Give anything that
  listens on a port an entry in `ports`, and make the project read that variable.
- If tests make git commits, signing may prompt. Prefix that check with
  `"env", "GIT_CONFIG_GLOBAL=/dev/null"`; `env` would change the agents' git too.

The file is committed, so put no secrets in `env`.

## Example

```json
{
  "app": "web",
  "tests": "^web/e2e/.*\\.spec\\.ts$",
  "testName": "Playwright spec",
  "setup": [["npm", "ci"]],
  "checks": [["npm", "run", "lint"], ["npm", "test"]],
  "ports": { "WEB_PORT": 5000 },
  "exclusive": ["web/migrations"]
}
```

## Finish

1. Write `factory.config.json`.
2. Prove it in a fresh worktree, because your own checkout hides missing setup:
   `git worktree add --detach <temporary folder> <remote>/<base>`. In its `app`
   folder, with `env` and each of `ports` set, run every `setup` command, then
   every check. `git status --porcelain` must then print nothing. Remove the
   worktree.
3. Check `tests` against a real test file path and a source file path: the first
   must match and the second must not.
4. Report each value and where it came from, what failed, and what you could not
   run. Never drop or weaken a check to make it pass. Say so instead.

New worktrees start from `<remote>/<base>`, so changes to the rules file,
`.gitignore` or the project's scripts count only once they are merged there.
