# agent-runner

Runs a full agent for a task — an inbox item, or a task the user handed over
from one of their lists — and reports its work to ai-service, which the Agents
view shows live. The run remembers which list the task came from (`taskStatus`),
and the first prompt says so: an inbox item is sorted out, a handed-over task is
to be done.

```
Inbox UI ──▶ ai-service (/v1/agent-runs, state + event log in context.db)
                 ▲
                 │ claim · events · finish
           agent-runner (this app, on the host) ──▶ Claude Agent SDK session
```

It runs **on the host, not in Docker**: an agent needs the real Claude Code
runtime and login, `~/.claude` sessions, repos, docker, `hermes`, and anything
else the user is signed into.

## How a run goes

1. A run is queued from the Inbox ("Разобрать Inbox агентами"), or automatically
   for every new inbox task when ai-service has `INBOX_AGENT_AUTORUN=true`.
2. The runner claims it and starts a session. Every step (text, tool call, tool
   output, subagent work) is streamed to ai-service as an event.
3. The turn ends in one of:
   - **question** — the agent called `ask_user` because it was not sure;
   - **confirm** — it called `request_confirmation` before an outward or
     irreversible action;
   - **done** — it called `report_result` with a summary, evidence and proposed
     task changes (applied only when the user accepts);
   - **stopped / error**.
4. The user's reply re-queues the run and the runner **resumes the same
   session**, so nothing is held open while the user is away. Any run can also
   be opened by hand: `cd <cwd> && claude --resume <session id>` (the UI copies
   this command).

## The QA reviewer

When a task run finishes as **done**, ai-service (the gateway process) hands
the result to a second model before the user sees it
(`apps/ai-service/src/agent-runs/review.ts`). It gets the task, its list,
project and who started the run, the agent's report, what the user wrote in the
run, its own earlier remarks, and the tail of the agent's narration and tool
calls — about 24k characters, no tools. It answers with a verdict:

- **accept** — the run goes to «ждут вас»; the notes (study the user does for
  themselves, work handed to someone else, an outward action that seems to lack a
  confirmation, an unclear purpose, small doubts) are one line on the card;
- **return** — only for critical findings (the result does not do what was
  asked, a claim the steps do not show, a contradiction with what the user said
  in the run, unfinished work presented as finished, a gross error). The run is
  re-queued and the same session gets a message starting with «Проверяющий
  (другая модель, не пользователь)»; the agent fixes those items and reports
  again. The message is stored as a `user` event with `from: 'reviewer'` and
  never approves anything.

A run is returned at most `AGENT_REVIEW_MAX_RETURNS` (2) times; after that the
critical items are only shown to the user (`flagged`). A failed or unreadable
review leaves the run with the user as if there were none. While a review is
pending the run sits in the «QA» row of the Agents view instead of «ждут вас»;
after 3 minutes the view gives up on it. If the user acts on the run first, the
review is dropped.

| Variable (ai-service) | Default | Meaning |
|---|---|---|
| `AGENT_REVIEW` | on | `0` turns the reviewer off; it is also off without `LLM_BASE_URL` / `LLM_API_KEY` |
| `AGENT_REVIEW_MODEL` | `cx/gpt-6.2-astra` | the reviewing model, through the LLM router |
| `AGENT_REVIEW_MAX_RETURNS` | `2` | returns per run before the findings are only shown |

## Outward actions

The agent has full access, but sending, publishing, deploying and deleting go
through a confirmation. The rule is in the system prompt (`src/prompt.ts`), and
`src/guard.ts` is the backstop: a `PreToolUse` hook that denies the common ways
to do those things (git push, `gh pr merge`, docker up/down, `hermes send`,
recursive `rm` outside temp dirs, write requests to external hosts, MCP tools
that send or modify). The turn that follows an explicit approval runs with the
guard lifted.

In the browser (`mcp__claude-in-chrome__*`) reading, navigating and searching
are free; page scripts and uploads always need a confirmation, and clicks, key
presses and typing are judged by the `action_summary` the agent has to give for
each of them (a click that "sends", "deletes", "pays"… is held back, so is Enter
outside a search).

The guard is a heuristic over tool names, shell text and the agent's own
description of its browser actions, not a sandbox.

## Accesses

What agents can reach beyond the machine itself is granted by the user and set
up by a second kind of run.

- A task agent that needs a service it has no access to calls `request_access`
  and stops. The card in the Inbox offers "Подключить" / "Только чтение" /
  "Не давать".
- Granting (or typing a service into "Доступы агентов") starts a **provisioning
  run**: same runner, different prompt and tools. It finds out how to connect
  (MCP server, CLI, HTTP API, SSH), sets it up, tests it with a read request,
  writes a skill under `~/.claude/skills/<name>/` and reports the access. The
  task run that asked is resumed with the news.
- A key is requested with `request_secret`: the user types it into a password
  field, ai-service holds it only until the runner claims the run, the runner
  writes it to `~/.config/gtd-agents/secrets.env` (0600) and from then on every
  agent gets it as an environment variable. Secret values are masked in
  everything the runner sends back.
- The registry (`agent_accesses` in ai-service) lists what is connected with its
  scope. Write scope makes the guard let writes to that access's hosts / MCP
  server through; read scope keeps them behind a confirmation. "Отозвать"
  removes the secrets, the MCP server and the skill from the host.
- Task agents cannot change MCP servers, skills, Claude settings or the secrets
  file (`accessConfigReason` in `src/guard.ts`); that guard is never lifted.

### Telegram

The user's personal Telegram account needs no provisioning: ai-service already
keeps its client connected, so it registers the `telegram` access itself at
startup and serves it over HTTP (`apps/ai-service/src/agent-runs/telegram-routes.ts`):

| Route | What it does |
|---|---|
| `GET /v1/telegram/chats?q=&limit=` | dialogs, newest first; `q` filters by title or username |
| `GET /v1/telegram/chats/:chat/messages?limit=&before=` | history of one chat (reading marks nothing as read) |
| `GET /v1/telegram/search?q=&chat=&limit=` | Telegram's full-text search, everywhere or in one chat |
| `POST /v1/telegram/send` `{ runId, chat, text, replyTo? }` | send plain text as the user |

`:chat` is the id from the chat list, an `@username`, or `me`.

Sending is checked on the server, not only by the guard. ai-service remembers
the confirmation the user approved for the turn in flight, and the send route
goes through only when `runId` (the agent gets it as `$AGENT_RUN_ID`) names such
a run, `text` is the approved draft and the chat is the one named in the
approved target (by id, `@username` or title). One approval sends one message;
anything else is a 403 that tells the agent to ask again.

The registry row is the switch: "Отозвать" closes every route, read scope keeps
reading and refuses sending, and asking for "Telegram" again (from a task or
from "Доступы агентов") turns it back on at once, without a provisioning run.
The skill ships with the runner (`skills/telegram/SKILL.md`) and is copied to
`~/.claude/skills/telegram/` while the access is active.

### Slack

The user's own account in their Slack workspaces, through the tokens ai-service
already reads Slack with (`apps/ai-service/src/agent-runs/slack-routes.ts`):

| Route | What it does |
|---|---|
| `GET /v1/slack/workspaces` | workspaces with a working token; `send` says where a message can be posted |
| `GET /v1/slack/conversations?team=&q=&limit=` | the user's channels and DMs by name |
| `GET /v1/slack/conversations/:team/:channel` | one conversation, resolved; a user id stands for the DM with that person |
| `GET /v1/slack/conversations/:team/:channel/messages?limit=&thread=` | the latest messages, or one thread |
| `POST /v1/slack/send` `{ runId, team, channel, text, threadTs? }` | post plain text as the user |

Posting is checked on the server the same way as in Telegram: the run's turn
must have started with an approved confirmation, `text` is the approved draft,
and the approved target names the workspace, the conversation's real name and
its id (every route returns that line ready to copy, as `target`). One approval
posts one message.

Two more switches sit in front of that. A workspace takes posts only when its
team id is in `SLACK_SEND_TEAMS` (ai-service; empty means the agents get no
Slack routes at all), and only when its token may post: an OAuth user token
needs the `chat:write` user scope, which is added in the Slack app's settings
and takes effect after the app is reinstalled to the workspace. A workspace
that is listed but cannot post shows `send: false` with the reason, so an agent
knows before it starts that it can only leave a draft.

The registry row works as for Telegram: "Отозвать" closes every route, read
scope keeps reading and refuses posting, asking for "Slack" again switches it
back on without a provisioning run. The skill ships with the runner
(`skills/slack/SKILL.md`).

### The assistant chat

A Telegram group of the user, their human assistant and the bot, where agents
ask the assistant for data or for an action in a service they cannot reach
(`apps/ai-service/src/agent-runs/assistant-routes.ts`):

| Route | What it does |
|---|---|
| `POST /v1/assistant/setup` `{ title, about }` or `{ chatId, about }` | operator only (`x-runner-token`): create the group from the user's account with the bot in it, or bind an existing one; registers the `assistant` access |
| `POST /v1/assistant/ask` `{ runId, text }` | post a question as the bot |
| `GET /v1/assistant/messages?limit=` | recent messages of the group |

Asking needs no confirmation — that is the point of the group. It stays narrow
because the chat is fixed on the server, the message goes out as the bot, only
a task run that is running may post, and a run gets five messages. The agent
does not wait: it asks, reports the task as `waiting` and ends. The answer is
read with `GET` by a later run and also reaches captured context through the
user's own account. The bot ignores whatever is written in that group.

### Sessions on the user's other computers

The user's own Claude Code sessions on another computer — each one in effect an
agent for some line of work, with its history and its logins. An inbox agent
that cannot do something itself finds the session that already deals with the
matter, reads it, and hands it a goal (`apps/ai-service/src/agent-runs/session-routes.ts`):

| Route | What it does |
|---|---|
| `GET /v1/sessions?q=&machine=&live=&limit=` | session cards, newest first; `q` filters by words and adds the user's prompts |
| `GET /v1/sessions/:machine/:id` | one card in full (`:id` may be the first 8 characters) |
| `GET /v1/sessions/:machine/:id/messages?limit=` | the latest messages, read from the computer at that moment |
| `POST /v1/sessions/delegate` `{ runId, machine, sessionId, goal }` | hand a goal to a session |
| `GET /v1/sessions/delegations/:id` | its state and, when it ended, the session's answer |

A **dispatcher** on that computer (`src/session-dispatch.ts`, launchd agent
`uk.kurdy.gtd-session-dispatch`) does the carrying. It builds a card per session
from the files Claude Code keeps itself — title, folder, the user's first and
latest prompts, tools used, whether the session is open — without calling a
model, and keeps the server's copy current through one request that the server
holds open until there is work (`POST /v1/sessions/sync`). Transcripts stay on
the computer; the server stores only the cards, with things that look like keys
and passwords masked before they leave.

A goal reaches the session in one of two ways:

- **an open session** gets it as a message from another session (Claude Code's
  `SendMessage`, passed on by a short headless run, since there is no command
  for it) as soon as it is idle — the user sees it arrive in their window;
- **a closed session of the Claude desktop app** is first opened there
  (`claude --resume <id> --desktop`) and then written to as an open one. Only
  inside the app does it have its own tools — computer use, the built-in
  browser, the app's connectors; resumed in the background it would wake up
  without them;
- **any other closed session** is resumed in the background (`claude -p --resume`).

Either way the answer is read from the transcript, and the run that handed the
goal over is resumed with it (six goals per run, not counting the ones that
never reached a session; 90 minutes each).

What this does **not** do: the session works under its own permission settings,
and the runner's guard is not in it. The dispatcher appends rules to every goal
(stay within it, return a result, end any message to a person with a line saying
an agent sent it for the user — `AGENT_DISPATCH_SIGNATURE`), and the `sessions`
skill tells the inbox agent to delegate an outward action in two steps — draft
first, send only the text the user approved in the Inbox — but both are
instructions, not checks.

The `sessions` access registers itself when the first dispatcher reports in;
"Отозвать" closes the agent routes and stops goals from being handed out, read
scope keeps finding and reading and refuses delegation.

Install or update, from the server host (the other computer needs SSH access,
`bun` and a logged-in Claude Code):

```bash
bash apps/agent-runner/install-dispatcher.sh user@computer
```

It copies three dependency-free files to `~/.local/share/gtd-agents/dispatcher`
there and starts them in the user's login session — from a plain SSH shell
Claude Code cannot reach the keychain and is not signed in. Logs:
`~/Library/Logs/gtd-session-dispatch/dispatch.log` on that computer. Settings:
`AGENT_DISPATCH_MACHINE` (name on the server), `AGENT_DISPATCH_DAYS` (30:
sessions untouched for longer are not offered), `AGENT_DISPATCH_PERMISSION_MODE`
(`auto`: mode a closed session is resumed in), `AGENT_DISPATCH_SIGNATURE`.

## Run

```bash
bash apps/agent-runner/install-launchd.sh   # launchd agent, reads docker/.env
# or in the foreground:
AI_SERVICE_URL=http://localhost:3030 AI_SERVICE_TOKEN=… bun run src/run.ts
```

| Variable | Default | Meaning |
|---|---|---|
| `AI_SERVICE_URL` | `http://localhost:3030` | ai-service base URL |
| `AI_SERVICE_TOKEN` | required | ai-service `HTTP_AUTH_TOKEN` |
| `MINDWTR_CLOUD_URL`, `MINDWTR_AUTH_TOKEN` | — | passed to the agent so it can look up tasks |
| `AGENT_RUNNER_CONCURRENCY` | `2` | parallel runs |
| `AGENT_RUNNER_MODEL` | Claude Code default | model for the agents |
| `AGENT_RUNNER_MAX_BUDGET_USD` | `3` | spend cap per turn, `0` = none |
| `AGENT_RUNNER_TURN_TIMEOUT_MIN` | `30` | a longer turn is parked as stopped |
| `AGENT_RUNNER_CHROME` | `true` | give agents the user's Chrome (Claude in Chrome extension; Chrome must be running) |
| `AGENT_RUNNER_TOKEN` | from `docker/.env` | runner-only token; the installer generates it |
| `AGENT_SECRETS_FILE` | `~/.config/gtd-agents/secrets.env` | where agents' long-lived secrets live |
| `AGENT_RUNNER_CWD` | `$HOME` | working directory of fresh sessions |
| `AGENT_RUNNER_NAME` | hostname | shown as the claiming runner |

ai-service side: `INBOX_AGENT_AUTORUN` (default `false`) and the daily limit.
The agents run under the Claude subscription, so the limit is a share of the
weekly quota: `AGENT_RUNS_DAILY_QUOTA_PCT` (default `10`). The runner reads the
numbers behind `/usage` before and after each turn (`src/quota.ts`, an
experimental SDK call, no tokens spent) and reports the growth; whatever the
user spends in their own sessions during a turn is counted too.
`AGENT_RUNS_DAILY_BUDGET_USD` (default `100`, the API-price estimate, not real
spend) is the backstop for when the quota cannot be read. Once either is
reached, new runs wait until tomorrow while replies to runs already started
still go through. `0` turns a limit off.

Logs: `~/Library/Logs/gtd-agent-runner/runner.log`.

## Screenshots in replies

The reply field in the Agents view takes images: paste from the clipboard, drop
a file, or use the image button (up to 6 per message, 8 MB each; large ones are
downscaled in the browser). ai-service keeps them in `agent_run_attachments`;
the runner downloads each one to `~/.cache/gtd-agents/attachments/<run>/`
(mode 0600) and names the paths in the message, so the agent opens them with
Read like any image file. Override the folder with `attachmentsDir` in the
runner config.

## Index of conversations

The runner also keeps a local index of the user's conversations with Claude
Code (`src/chat-index.ts`): what they typed and the answer each turn ended
with, in `~/.local/share/gtd-agents/chat-index.db` (SQLite, never sent
anywhere). Tool traffic, reasoning, text between tool calls, subagent chats and
headless runs are left out. It is filled from the transcripts Claude Code keeps
in `~/.claude/projects` (and from `~/claude-projects-sync`, the copy pulled from
another computer) every 5 minutes; rows stay after Claude Code deletes a
transcript.

```
bun run src/chat-index.ts              # a pass by hand
bun run src/chat-index.ts word word    # rows containing every word
```

Settings: `CHAT_INDEX=0` turns the passes off, `CHAT_INDEX_EVERY_MIN`,
`CHAT_INDEX_DB`, `CHAT_INDEX_ROOTS` (colon-separated folders).

## Morning review of sessions

Once a day (the first pass after `SESSION_REVIEW_HOUR`, default 7, local time)
the runner reviews every conversation the user worked in since its last review
(`src/session-review.ts`): a short headless Claude run with no tools reads the
start and the end of the conversation from the index and says what came out of
it, what is left, what the next step is and which open task it belongs to.

The reviews go to ai-service (`/v1/session-reviews`). A session that surely
belongs to a task becomes a line in that task's description (replaced on the
next review). Sessions with a loose end and no task are listed in the agents
screen ("Сессии с хвостами"), where each can be turned into an inbox task or
marked as dealt with; it comes back if the conversation continues.

```
bun run src/session-review.ts --dry    # what would be sent, nothing marked
```

Settings: `SESSION_REVIEW=0`, `SESSION_REVIEW_HOUR`, `SESSION_REVIEW_MODEL`
(default `sonnet`), `SESSION_REVIEW_DAYS` (default 3), `SESSION_REVIEW_MAX`
(default 30). The conversation text is sent to the model with secrets masked.

## The steward ("Дежурный")

A pass inside the runner (`src/steward.ts`, off unless `STEWARD=1`) that keeps
the agents going while nobody watches. It decides what to start and never does
task work: a run it starts is an ordinary run, with the same confirmations and
guard as one the user started. Every `STEWARD_EVERY_MIN` minutes it:

1. reads the system over ai-service — `/health`, `/v1/agent-runs`,
   `/v1/slack/workspaces`, the detector queue (`/v1/backfill/proposals`),
   source arrivals (`/v1/status/dashboard`), the open `next` and `inbox` tasks
   (`GET /v1/steward/tasks`, which also says whether a task ever had a run) and
   the weekly quota (`src/quota.ts`); no model;
2. resumes a run in `error` or `stopped` whose error is the per-turn budget, the
   turn timeout or a lost runner (`POST /v1/agent-runs/:id/reply {kind:"resume"}`),
   at most 3 times a run a day; a lost run gets 10 minutes to come back by
   itself first. Runs waiting on the user are never touched;
3. lists issues: a health component down, a source silent for longer than
   `STEWARD_SILENCE_HOURS`, a Slack workspace that cannot post, the daily hold or
   quota nearly used, a detector queue over 300, a run in `error` for another
   reason, a run that used its 3 resumes;
4. when a slot is free, the day's cap is not reached, new runs are not on hold
   and the candidate tasks (never had a run, not skipped in the last 3 days)
   changed since the last call or 6 hours passed, asks a model once, without
   tools, which of them an agent can finish end-to-end with the accesses it has
   (rules in `STEWARD_RULES`). It starts those through `POST /v1/agent-runs {taskId}`
   — the same call as the agent button on a task — and remembers the skipped ones
   with the reason. If the model's weekly window is at 95 % it uses
   `STEWARD_MODEL_FALLBACK`; if the whole week is, it makes no call;
5. writes `state.json` and a line per action to `journal.md`, and sends its report
   to `POST /v1/steward/report`; the Agents view shows it as «Дежурный».

The journal is what the next pass remembers: its tail goes into the prompt.

```
bun run src/steward.ts --dry    # one pass: what it would do, nothing changed
```

| Variable | Default | Meaning |
|---|---|---|
| `STEWARD` | off | `1` turns the passes on |
| `STEWARD_EVERY_MIN` | `30` | minutes between passes |
| `STEWARD_MAX_RUNS_PER_DAY` | `5` | runs it may start a day (resumes not counted) |
| `STEWARD_MODEL` | `AGENT_RUNNER_MODEL`, else Claude Code's default | model that picks tasks |
| `STEWARD_MODEL_FALLBACK` | `opus` | used when that model's weekly window is at 95 % |
| `STEWARD_SILENCE_HOURS` | `screen=18,chat=48,telegram=48` | how long a source may stay silent |
| `STEWARD_STATE_FILE` | `~/.local/share/gtd-agents/steward/state.json` | counters, skips, first-seen times |
| `STEWARD_JOURNAL` | `~/.local/share/gtd-agents/steward/journal.md` | one line per action |

The installer copies the `STEWARD*` settings into the launchd plist from its own
environment or, failing that, from `docker/.env`.
