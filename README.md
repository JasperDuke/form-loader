# RAM Data Extraction Portal

The portal sends document links to the destinations configured for each named panel. The web application runs on port 3019, the API on 3020, and MongoDB stores accounts, panel configurations and submission history. Files live on the API upload volume.

## Local setup

1. Copy `apps/api/.env.example` to `apps/api/.env` and `apps/web/.env.example` to `apps/web/.env.local`. Preserve existing settings when upgrading.
2. Set `PUBLIC_API_URL` to the API's externally reachable HTTPS origin for remote agents. Set `NEXT_PUBLIC_API_URL` to the API origin reachable from each user's browser.
3. With MongoDB running, run `npm ci` followed by `npm run dev`. Alternatively, run `docker compose up --build`. Compose reads the API environment file and uses its own MongoDB service. Set the Compose variable `NEXT_PUBLIC_API_URL` when serving the web container outside localhost.
4. Sign in with the default administrator account, `system@atenxion.ai`. Set `BOOTSTRAP_ADMIN_PASSWORD` before first startup to choose the initial password. Existing database accounts retain their saved password. After sign-in, the portal opens the panel directory. You can change your password anytime in **My account**.

## Invitations and panels

Configure `PORTAL_URL`, `SMTP_HOST`, `SMTP_PORT`, `SMTP_FROM`, and the relay credentials in `SMTP_USER` and `SMTP_PASSWORD`. Use `SMTP_SECURE=true` for implicit TLS, typically port 465. Restart the API after changing its environment.

Use **Team members** to invite a user or resend a pending invitation. The emailed password has no expiry. Users can keep using it or change it in **My account**. Resending a pending invitation replaces the emailed password. Signing in accepts the invitation. Delivery failures appear in the directory.

Use **Create panel** to name a panel, then open **Destinations** to set its Atenxion URL, token, and Temporal URL. Each panel can have several destinations. Extra payload fields are scoped to that panel. The server reserves the standard trigger fields. Each file and destination pair gets a persisted event ID. Queued jobs keep their configuration when an administrator changes a panel.

With **Agent IDs** configured, each destination lists running workflows in Temporal's default namespace at every poll. It matches the agent ObjectId in `chat-temporal-agent-{agentId}-{suffix}` against that destination's list. Each matching execution uses one slot, including main workflows, subworkflows, and work started by other submissions. With a concurrency limit of one, the next file is sent when a successful poll finds zero matches. If Temporal cannot return the complete list, dispatch pauses until a poll succeeds. Submissions check independently and can observe the same available slot.

With the Agent IDs field empty, the concurrency limit applies to active files in that submission at that destination. In both cases, History follows the individual file’s main workflow result.

## Upgrading an existing installation

Start the API against the existing MongoDB database and upload volume. Before accepting requests it promotes or creates the default administrator, retains the existing configuration as the Default panel, and assigns ownerless files and jobs to that account. Existing public links continue to resolve. The old shared sign-in token is replaced by individual sessions.

Both trigger URL arrays contain absolute URLs. The default admin keeps `/files/<timestamped-name>`. Other accounts use `/files/<six-digit-folder>/<timestamped-name>`. The authenticated download endpoint returns the original filename. The agent link is public to anyone who possesses it. Members have access to their own submission history. Administrators can view all submissions.

## Verification

With a local `mongod` executable on PATH, run `npm test -w api`. Alternatively, set `TEST_MONGOD_BIN` to the executable path. The suite starts a disposable database, API, SMTP sink, and agent endpoints on loopback. To include the browser flows, run `npm run build`, set `TEST_BROWSER_BIN` to a local Chrome or Edge executable, and run the suite again.
