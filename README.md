# Hiking Tracker live report relay

[繁體中文架站說明](README.zh-Hant.md)

The relay lets guardians see each member's last position and the day's track while a plan is under way. The wire
protocol is in [`PROTOCOL.md`](https://github.com/lwindg/hiking-tracker-live-relay/blob/main/PROTOCOL.md).

This folder is published as the public repo
[lwindg/hiking-tracker-live-relay](https://github.com/lwindg/hiking-tracker-live-relay) by
`scripts/publish-live-relay.sh` in the app's repo; edit it there, not in the public copy.

It is a dumb mailbox. Phones encrypt every report with the plan's key before sending it, so the relay only ever
holds random ids, sealed bytes and times. It cannot tell who is reporting, where they are or which mountain the trip
is on. Mailboxes are deleted 7 days after the plan's last day.

The person who creates a plan enters the relay address and an invite code once, under **Settings → Relay**. The app
stores the address in the plans it shares, so members and guardians set up nothing.

## Setting up a relay

Needs a free Cloudflare account and a GitHub or GitLab account. No credit card. On the free plan the relay stops
answering when a daily limit is reached; it never bills.

[![Deploy to Cloudflare](https://deploy.workers.cloudflare.com/button)](https://deploy.workers.cloudflare.com/?url=https://github.com/lwindg/hiking-tracker-live-relay/tree/main/worker)

1. Press the button and sign in. Cloudflare copies `worker/` into your account, creates the D1 database named in
   `wrangler.jsonc` with its tables, and deploys.
2. Open the deployed Worker and copy its URL, for example `https://ht-live-relay.<you>.workers.dev`. Its `/v1/health`
   page answers `{"protocol":"ht-live",…}`.
3. Make an invite code: see "Create" under [Plan links](#plan-links). The app cannot use this
   relay without one.
4. In the app, open **Settings → Relay → Relay and invite code**, enter both, and press **Test and save**. The app
   uploads one sealed test plan, reads it back and deletes it before using the address.

From the command line instead:

```sh
cd worker
npm install
npx wrangler d1 create ht-live-relay        # put the printed database_id into wrangler.jsonc
npm run deploy                              # creates or updates the tables, then deploys
```

To update a relay later, get the new files and run `npm run deploy` again.

Free plan headroom (Cloudflare documentation, October 2026): 100,000 requests and 100,000 D1 row writes per day.
One report is one request and one or two row writes; a member reporting every 15 minutes for 12 hours uses about
50 of each. A daily cron trigger deletes expired mailboxes.

## Checking a relay

The conformance suite runs the same cases the app's tests use:

```sh
node conformance/run.mjs https://ht-live-relay.<you>.workers.dev --invite <code> --revoked-invite <revoked code>
```

It creates a few mailboxes with fresh random ids, which expire within a day. The relay opens mailboxes only
with an invite code (see "Invite codes" below), so give it one. Cases that need a moving clock run only in the app's
own tests.

For local work, `npm run dev` in `worker/` serves the Worker on port 8787 with a local D1.

## Mountain weather

The Worker also serves the app's trip plan weather: `GET /weather/v1/mountain/{pointId}` returns one point of the
Central Weather Administration's one-week mountain forecast (open data `F-B0053-033`). The app
asks the relay its user has set, so a Worker needs the key below to offer this forecast; without it the app uses its
other sources. To turn it on for your own Worker:

1. Register at <https://opendata.cwa.gov.tw/> (a free general member account) and copy the authorization key.
2. In `worker/`: `npx wrangler secret put CWA_KEY` and paste the key, then
   `npx wrangler d1 migrations apply ht-live-relay --remote`.

Without the key the route answers 501. The Worker downloads the file at most once an hour (an unchanged file costs a
304), slices it into one row per point in D1 and answers phones from there. A request carries only the point id. The
data is CWA's and must be credited as "提供機關：交通部中央氣象署" wherever it is shown.

`GET /weather/v1/township/{code}` returns one township of CWA's one-week township forecast. `code` is the 8-digit
township code (the MOI `TOWNCODE`, which CWA calls `Geocode`); its first five digits name the county, whose file
(`F-D0047-003`, `-007`, … `-087`, one per county) is checked and sliced the same way, with its own row in
`weather_source`. An unknown county answers 404 without asking CWA. No new migration is needed.

`GET /weather/v1/rain-map` names CWA's four 12-hour quantitative precipitation maps for the next 48 hours (open data
`F-C0035-015`, `-017`, `-023`, `-024`): each entry is the dataset, when CWA sent it and the public image URL. The images
need no key, so phones download them from CWA directly and they never pass through the Worker. It uses the same key,
the same hourly check and five-minute retry, and its own D1 table (migration `0003_rain_map.sql`).

For local work, `node conformance/fake-cwa.mjs` stands in for CWA on port 8799; start the Worker with
`npx wrangler dev --local --var CWA_KEY:test-key --var CWA_BASE:http://localhost:8799`, then run
`node conformance/run.mjs http://localhost:8787 --cases weather-cases.json`. `node --test test/weather.test.mjs
test/rain-map.test.mjs` in `worker/` runs the unit tests.

## Invite codes

A new mailbox comes into being only with a valid invite code: the leader's app opens it with `POST /v1/m/<id>` when
reports are turned on and whenever the plan is shared, and the leader's own reports carry the code too. Members and
people at home need no code: reports to an open mailbox and every read never look at one, and the code is never put
in the plan file. Revoking a code stops it opening new mailboxes and making links; open mailboxes and links keep
working until they expire. Codes are managed with the commands under "Plan links" below.

## Plan links

A plan's owner can share a link instead of a file. The app seals the plan with a key that lives only after the `#` of
the link, so the relay keeps a random id, sealed bytes, a version and an expiry; `GET /p/<id>` serves a static page
with an "Open in the app" button and never looks the id up. The endpoints, limits and sealing are in the app repo's
contract `specs/plan-share-links-2026-12-10/contracts/plan-link-v1.md`. Reading needs nothing; **creating a link
needs an invite code** you hand out, so a public relay is not a free file host.

Run these in `worker/`, after `npm install` and `npx wrangler login`. The relay stores only the SHA-256 of each code:

```sh
# Create: give the printed code to the person; keep the label to know whose it is.
code=$(openssl rand -base64 18 | tr '+/' '-_' | tr -d '=')
hash=$(printf %s "$code" | shasum -a 256 | cut -d' ' -f1)
npx wrangler d1 execute ht-live-relay --remote --command \
  "INSERT INTO invites (code_hash, label, created_at) VALUES ('$hash', 'Alice', unixepoch())"
echo "$code"

# List, with how many live links each code holds.
npx wrangler d1 execute ht-live-relay --remote --command \
  "SELECT i.label, i.created_at, i.revoked_at, COUNT(p.share_id) AS links FROM invites i
   LEFT JOIN plan_links p ON p.invite_hash = i.code_hash AND p.expires_at > unixepoch() GROUP BY i.code_hash"

# Revoke: no new links or updates; links already made stay readable until they expire.
npx wrangler d1 execute ht-live-relay --remote --command \
  "UPDATE invites SET revoked_at = unixepoch() WHERE label = 'Alice'"
```

Each code may hold 20 live links and create 10 a day; each link may be updated 30 times and read 1,000 times a day.
Links expire 7 days after the plan's last day, like mailboxes. To check a relay, create a code for the test and one
you revoke at once, then run
`node conformance/run.mjs <relay> --cases plan-link-cases.json --invite <code> --revoked-invite <revoked code>`.

## Pairing inboxes

A plan's creator can pair once with a person on their people list, so later plans reach that person's app without a
new link. The relay keeps one sealed inbox per pairing under a random id (`/v1/r/<id>`), with sealed deliveries that
point at plan links; `GET /r/<id>` serves the same kind of static page as plan links. The endpoints, limits and
sealing are in the app repo's contract `specs/plan-recipient-pairing-2026-12-14/contracts/pairing-v1.md`. Creating
an inbox and delivering to it need an invite code; reading needs nothing.

Apply migration `0005_pairing.sql` with the command above. Each code may hold 200 live inboxes (not expired, not
closed by the person) by default; a creator who pairs with many people, such as a professional guide, can get a
larger limit on their code:

```sh
# Raise one code's inbox limit; NULL goes back to the default of 200.
npx wrangler d1 execute ht-live-relay --remote --command \
  "UPDATE invites SET inbox_limit = 500 WHERE label = 'Alice'"

# List, with how many live inboxes each code holds and its limit.
npx wrangler d1 execute ht-live-relay --remote --command \
  "SELECT i.label, COALESCE(i.inbox_limit, 200) AS inbox_limit, COUNT(r.inbox_id) AS inboxes FROM invites i
   LEFT JOIN pair_inboxes r ON r.invite_hash = i.code_hash AND r.expires_at > unixepoch() AND r.closed_at IS NULL
   GROUP BY i.code_hash"
```

Each inbox takes 30 deliveries, 1,000 reads and 1,000 status checks a day, and expires 180 days after its last
delivery. To check a relay, run `node conformance/run.mjs <relay> --cases pairing-cases.json --invite <code>`.

## Privacy and limits

- Stored: mailbox id, member slot id, device id (all random), sealed envelopes, receive times, the mailbox expiry.
- Never stored: names, phone numbers, plan contents, or any readable position. Plan links hold the plan sealed with a
  key the relay never receives, and invite codes are kept only as hashes.
- Pairing inboxes hold a sealed header (names and the last three digits of a phone, readable only with the key) and
  sealed pointers to plan links, plus when the person accepted or left and when each delivery was first read. The
  creator can see those times; nobody else sees anything but sealed bytes.
- Weather: the stored CWA forecast per point, the rain map URLs, and the time of the last check. Weather requests are
  not logged.
- Anyone holding a plan file can read that plan's reports, and could also write fake ones. Share plan files only
  with members and guardians.
- Limits per request and per day are listed in [`PROTOCOL.md`](PROTOCOL.md), §5.

## License

MIT, see [`LICENSE`](LICENSE).

### In-app invite administration

Set a random lowercase hexadecimal 256-bit value as the Worker secret `RELAY_ADMIN_TOKEN` in the deployment's
secret settings. To generate a new value locally, use `openssl rand -hex 32`. Use an independent value for each
deployment and keep it in the operator's credential store. The App's station management prompt accepts that value
temporarily. Replacing the Worker secret invalidates the previous operator value. Ordinary invite codes continue
to grant only the existing invite actions and their own quota summary.

Apply the Worker migrations before enabling the management entry. Migration `0007_invite_management_ids` assigns
existing and future invite records a stable administrative handle. Revocation in the App sets the same
`revoked_at` field as the operator's SQL procedure above. It preserves existing payloads for their own expiry.

### Managed position-report mailboxes

Migration `0008_managed_mailboxes` adds the bounded opening ledger for the report mailbox v2 routes.
The newer App selects those routes for new mailboxes on stations advertising `managedMailbox` at `GET /v1/data`.
It keeps the owner token private to the owner plan and the selected station. Existing mailbox formats continue using
the v1 routes with the existing expiry and invite rules. Migrating the Worker does not grant management rights over
mailboxes already stored in the legacy format.

Migration `0009_plan_relay_retirement` keeps the minimum address, token hash and deadline needed to refuse delayed
writes after plan-wide cleanup. The existing scheduled sweep removes that metadata at its deadline. See the
app repo's contract `specs/relay-data-management-2026-12-20/contracts/relay-data-v1.md` for operation and upgrade details.
