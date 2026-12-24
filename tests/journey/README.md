# The journey

One run through the whole product, from an empty database to a person who has
left: Stellarc Auth, the server and the Gateway as separate processes with their
real start commands, `NODE_ENV=production` and their own database logins, over
HTTPS, with Chromium as the browser. It covers what no area's own check can see:
that the pieces work together.

```
echo "127.0.0.1 app.stellarc.test auth.stellarc.test gateway.stellarc.test tool.stellarc.test" | sudo tee -a /etc/hosts
bun x playwright install chromium
PG_BIN=/usr/lib/postgresql/16/bin bun run journey
```

It needs PostgreSQL's server programs, `openssl`, and the free ports 1438, 1439,
3000, 5439 and 14443. Without Playwright's Chromium it takes `/usr/bin/chromium`.
Run it as an ordinary user: PostgreSQL refuses to run as root. Everything it
makes is in one temporary directory, deleted at the end, and every password and
key is new for each run. A run that was killed outright cleans up nothing, and the
next one says that a port is in use:

```
fuser -k 1438/tcp 1439/tcp 3000/tcp 5439/tcp 14443/tcp
rm -rf "${TMPDIR:-/tmp}"/stellarc-journey-*
```

A failure names the step. Steps 7 and 8 take about a minute: a service may reuse
an answer from Stellarc Auth for 60 seconds, and each must refuse within 70,
counted from before the change.

## Shortcuts

What a person can't do yet, the script does another way or leaves out. Every such
place is in `SHORTCUTS` in `run.ts`, and the list is printed after every run. The
run fails if the script no longer takes a listed one, or if a step is neither
walked nor on the list. It can't tell that a feature now exists. A step's PASS line
says how many shortcuts it took.

The list must only get shorter. When you build something on it, replace the
shortcut with the real thing in the same pull request, and delete its line.
