# stellarc-node — bring your own agent

Runs on your machine. It connects to a Stellarc plane, picks up tasks for the
agents you bound to this node, and drives your locally installed ACP agent.
Your binaries and API keys never leave the machine.

```bash
# 1. operator: register a node (the token is shown once)
curl -XPOST $PLANE/orgs/$ORG/v1/nodes -H "authorization: Bearer $OPERATOR" \
  -H 'content-type: application/json' -d '{"name":"my-laptop"}'

# 2. you: ~/.config/stellarc/node.json
{
  "server": "https://stellarc.example",
  "tokenEnv": "STELLARC_NODE_TOKEN",
  "concurrency": 2,
  "harnesses": {
    "hermes": null,
    "claude-code": null,
    "my-agent": { "command": "/opt/my-agent", "args": ["--acp"] }
  }
}

# 3. run it
STELLARC_NODE_TOKEN=stln_... bun apps/stellarc-node/src/main.ts

# 4. operator: create an agent on that node and give it work
curl -XPOST $PLANE/orgs/$ORG/v1/agents ... -d '{"name":"builder","nodeId":"node_…","harness":"hermes"}'
curl -XPOST $PLANE/orgs/$ORG/v1/tasks  ... -d '{"agentId":"agt_…","prompt":"…","subjectRef":"kaneo:KFL-1"}'
curl $PLANE/orgs/$ORG/v1/tasks/task_…    # status + messages + transcript items
curl -XPOST $PLANE/orgs/$ORG/v1/tasks/task_…/messages ... -d '{"text":"One more thing: …"}'
```

`null` means "use the built-in launcher" (`hermes` → `hermes acp`,
`claude-code` → `npx @zed-industries/claude-code-acp`, …).
The built-in harness names are `hermes`, `goose`, `claude-code`, `codex`,
`gemini` and `opencode`. Any other ACP-over-stdio agent works through
`command` + `args`. See `docs/adrs/0011-byo-agent-runtime.md`.

## A copy of the repo and its database for every task

Optional. By default an agent starts in an empty folder. With
[stellarc-workspaces](workspaces/README.md) it starts in its own copy of a repo,
dependencies installed, with its own copy of the database in `DATABASE_URL`. A
copy shares unchanged data with the original; making one took well under a second
in our tests. It needs a btrfs folder. [Set it up](workspaces/README.md#set-it-up),
prepare a project, then say in `node.json` which agent works on which project:

```json
"workspaces": { "projects": { "builder": "shop" } }
```

- A retry of a task, or its next message, continues in the same copy, after ending whatever the earlier attempt left running there. An
  agent that is not listed keeps its empty folder.
- The daemon does not start if `stellarc-workspaces check` finds something that would break
  this, or if other users can read the token in `node.json`, and says what.
- Once an hour it cleans up: a copy unused for a day goes to the trash, and is deleted 14 days later.
- This is no wall: an agent still runs as your user and can reach whatever you can.

## Stop a machine for good

For a machine that is lost, stolen or retired:

```bash
curl -XPOST $PLANE/orgs/$ORG/v1/nodes/node_…/revoke -H "authorization: Bearer $OPERATOR"
# {"id":"node_…","revoked":true}
```

- Once this has answered, nothing the machine's token sends changes anything:
  every request gets `401`, also one that was already on its way or waiting for
  work. It cannot be undone, and the machine's name stays taken.
- The tasks it held go back to the queue (`platform.node_revoked`), or fail if
  that was their last attempt. Results it had already reported stay.
- `404`: no such machine in this organization. `409`: already revoked.
- An agent running there is told to stop at the machine's next heartbeat, within
  a third of the lease. Don't count on it: the plane cannot reach the machine,
  and a stolen one need not obey. The agent uses that machine's own keys, so also
  withdraw those.
- The machine was also given everything in the `mcpServers` of its agents,
  credentials included. Withdraw those too. Moving an agent takes the same values
  to the new machine and nothing can edit them, so create a new agent with new
  ones instead.
- Usage the machine had already reported still counts against your budgets until
  their window ends, even if it made the numbers up.
- To register the same computer again, empty its `workRoot` first (by default
  `~/.local/share/stellarc-node/work`). A moved agent's tasks use the same folders
  there, with whatever the old machine left in them.

Its agents and their queued tasks wait until you give each agent a new machine
that offers the same harness:

```bash
curl -XPOST $PLANE/orgs/$ORG/v1/agents/agt_…/move -H "authorization: Bearer $OPERATOR" \
  -H 'content-type: application/json' -d '{"nodeId":"node_…"}'
```

The new machine starts those tasks from the beginning. It is not given what the
old one wrote, because that could be an attacker's text. `409`: the agent's
machine is not revoked.
