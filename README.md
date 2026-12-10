# RAM Data Extraction Portal

The portal sends document links to the destinations configured for each named panel. The web application runs on port 3019, the API on 3020, and MongoDB stores accounts, panel configurations and submission history. Files live on the API upload volume.

## Local setup

1. Copy `apps/api/.env.example` to `apps/api/.env` and `apps/web/.env.example` to `apps/web/.env.local`. Preserve existing settings when upgrading.
2. Set `PUBLIC_API_URL` to the API's externally reachable HTTPS origin for remote agents. Set `NEXT_PUBLIC_API_URL` to the API origin reachable from each user's browser.
3. With MongoDB running, run `npm ci` followed by `npm run dev`. Alternatively, run `docker compose up --build`. Compose reads the API environment file and uses its own MongoDB service. Set the Compose variable `NEXT_PUBLIC_API_URL` when serving the web container outside localhost.

When hosting the web app under a path such as `/form-builder`, set `NEXT_PUBLIC_BASE_PATH=/form-builder` before building the web app. Docker Compose forwards this variable as a build argument. The reverse proxy should forward requests with the prefix intact.
4. Sign in with the default administrator account, `system@atenxion.ai`. Set `BOOTSTRAP_ADMIN_PASSWORD` before first startup to choose the initial password. Existing database accounts retain their saved password. After sign-in, the portal opens the panel directory. You can change your password anytime in **My account**.

## Invitations and panels

Set `NEXT_PUBLIC_TEMPORAL_UI_URL` in `apps/web/.env.local` to enable **Trace** links. Use the browser-facing Temporal Web UI base URL, including any proxy path. Restart the web app after setting it. The API polls using the panel's Temporal URL.

Configure `PORTAL_URL`, `SMTP_HOST`, `SMTP_PORT`, `SMTP_FROM`, and the relay credentials in `SMTP_USER` and `SMTP_PASSWORD`. Use `SMTP_SECURE=true` for implicit TLS, typically port 465. Restart the API after changing its environment.

Use **Team members** to invite a user or resend a pending invitation. The emailed password has no expiry. Users can keep using it or change it in **My account**. Resending a pending invitation replaces the emailed password. Signing in accepts the invitation. Delivery failures appear in the directory.

Use **Create panel** to name a panel, then open **Destinations** to set its Atenxion URL, token, and Temporal URL. Each panel can have several destinations. Extra payload fields are scoped to that panel. The server reserves the standard trigger fields. Each file and destination pair gets a persisted event ID. Queued jobs keep their configuration when an administrator changes a panel.

Under **Agent names or IDs**, enter one main agent or subagent per row. For a workflow ID such as `chat-temporal-agent-BDO with LLM Extraction_Prod-802b299f1c4a4cfc9da61bd8b8faced2`, enter `BDO with LLM Extraction_Prod`. Names match exactly, including case, internal spaces, hyphens, and underscores. Existing 24-character agent IDs continue to match legacy workflows. When an agent switches to the name format, add its name to the destination for new submissions.

Each destination counts matching running executions in Temporal's default namespace at every poll. Each matching execution uses one slot, including workflows started by other submissions. With a concurrency limit of one, the next file is sent when a successful poll finds zero matches. If Temporal cannot return the complete list, dispatch pauses until a poll succeeds. Submissions check independently and can observe the same available slot. With the list empty, the concurrency limit applies to active files in that submission at that destination. History shows **Waiting for agents** after a file’s main workflow succeeds. With agents configured, the file becomes **Completed** only when a subsequent, successful running-workflow check finds zero matches. Other submissions using those same agents can extend the wait. With the list empty, main workflow success completes the file. A failed main workflow is reported as failed.

## Upgrading an existing installation

Start the API against the existing MongoDB database and upload volume. Before accepting requests it promotes or creates the default administrator, retains the existing configuration as the Default panel, and assigns ownerless files and jobs to that account. Existing public links continue to resolve. The old shared sign-in token is replaced by individual sessions.

Both trigger URL arrays contain absolute URLs. The default admin keeps `/files/<timestamped-name>`. Other accounts use `/files/<six-digit-folder>/<timestamped-name>`. The authenticated download endpoint returns the original filename. The agent link is public to anyone who possesses it. Members have access to their own submission history. Administrators can view all submissions.

## Verification

With a local `mongod` executable on PATH, run `npm test -w api`. Alternatively, set `TEST_MONGOD_BIN` to the executable path. The suite starts a disposable database, API, SMTP sink, and agent endpoints on loopback. To include the browser flows, run `npm run build`, set `TEST_BROWSER_BIN` to a local Chrome or Edge executable, and run the suite again.
