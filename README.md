# EMAIL SHOP

Public, no-registration email utilities built with Next.js.

## Included
- Responsive public dashboard and four tools
- TXT, CSV, XLS and XLSX file upload (5 MB client-side limit)
- Email extraction from up to 10 manually supplied public URLs per search
- Keyword + country email discovery using the structured FreeSerp web index, with DuckDuckGo HTML as a fallback, followed by public website and detected contact-page checks (up to 100 discovered website targets per search, processed in batches of 5)
- Search extraction results include email, business/page title, website and selected country; export as CSV, XLSX or TXT
- Email syntax and DNS MX checks in batches
- Deduplication, domain grouping and CSV export
- User-supplied SMTP sending (ports 465/587), HTML and plain-text composition, preview, connection test, and per-recipient delivery results (provider-controlled sending quota)
- Admin console at `/admin` with activity snapshots and tool on/off controls
- API rate limiting, request caps and private-network URL checks for extraction

## Local setup
Requires Node.js 20+.
```bash
npm install
cp .env.example .env.local
npm run dev
```
Visit http://localhost:3000 and http://localhost:3000/admin.

## Required production services
Configure all of these before public launch:
- `ADMIN_KEY`: at least 32 random characters
- `UPSTASH_REDIS_REST_URL` and `UPSTASH_REDIS_REST_TOKEN`: persistent rate limits, activity counters and admin settings

Production API routes fail closed if Redis is not configured. Do not put secrets in `NEXT_PUBLIC_*` variables.

## Security notes
- The extractor rejects local/private IP targets, nonstandard ports, credentials and redirects, and caps response size and time. Cloudflare Workers supports the DNS `resolve4`/`resolve6` APIs used for preflight checks; DNS checks are not a substitute for connection-time egress controls.
- Deploy behind a platform with outbound network controls. DNS preflight checks alone cannot fully eliminate DNS-rebinding races; for a high-assurance production extractor, route fetches through an egress proxy that blocks private/reserved IP ranges at connection time.
- Add a managed WAF/bot challenge, global abuse monitoring and alerting. Trust forwarded client IP headers only when set by your hosting proxy.
- Admin key is sent as an HTTPS request header and held only in page memory; rotate it periodically. Use a separate protected admin hostname or identity-aware access gateway for a larger team.
- Add unsubscribe processing, suppression lists, complaint/bounce webhooks and consent evidence before expanding sending volume. The sender accepts SMTP credentials from the visitor for each browser session. Credentials are sent over HTTPS to the server for the connection/send request, are not persisted or logged by this app, and are discarded after the request. Users must use an SMTP provider account they are authorized to use.
- Provide privacy/retention/acceptable-use policies and automatic deletion of any stored user data. This starter does not persist uploaded files.
- MX and syntax checks cannot prove an individual mailbox exists or that delivery will succeed.

## Current limits
- File upload: 5 MB per file, processed in browser; file contents are not uploaded to the server except the resulting request data.
- URL extractor: maximum 10 URLs per API request; does not crawl an entire website.
- Keyword extractor: maximum 3 searches per minute per client, up to 100 discovered website targets per search, processed in batches of 5 (including manually supplied URLs), and up to one detected same-site contact/about page per result. Search uses the FreeSerp structured web index first and DuckDuckGo HTML as a fallback. Coverage depends on external search providers and is not exhaustive; only publicly accessible HTML/text pages are checked.
- Verifier: maximum 100 addresses per API request.
- Sender: no fixed recipient-count quota in EMAIL SHOP; SMTP provider quotas and the platform API abuse throttle apply. Only lawful, opted-in messages.
- Admin analytics: latest 500 event records and aggregate counters in Upstash Redis. The admin panel is not a full user-management system because public visitors do not have accounts.

## SMTP sender notes
- Users can send without an account by supplying their own SMTP host, port 465 or 587, username, password/app password, and sender address.
- The app tests SMTP authentication before sending. It sends one message per recipient so recipients do not see one another's addresses.
- HTML is sanitized server-side before delivery; scripts, forms, and unsafe URL schemes are removed. An optional plain-text fallback is supported.
- SMTP hostnames are DNS-checked and private/reserved IPs are rejected to reduce server-side request forgery risk. Only ports 465 and 587 are allowed.
- SMTP credentials are held in page memory and included only in the HTTPS test/send request. Do not use public/shared devices; clear the page when finished. The app does not write credentials to Redis, files, or browser storage.
- The sender has a platform API abuse throttle, but no fixed recipient-count cap. The connected SMTP provider controls its own hourly, daily, per-message and account sending quotas; provider rejections are reported as failed deliveries. Use only for recipients who explicitly opted in and provide a working unsubscribe method appropriate to your use case.
- This implementation has not been security-audited. A production launch still needs a managed WAF/bot protection, robust consent/complaint/suppression workflows, monitoring, and provider-specific SMTP testing.


## Deploying to Cloudflare Workers

This project includes Cloudflare OpenNext configuration. From the project folder:

1. Install Node.js 20 or later and run `npm install`.
2. Run `npx wrangler login` and authorize your Cloudflare account.
3. Create an Upstash Redis database and set `UPSTASH_REDIS_REST_URL`, `UPSTASH_REDIS_REST_TOKEN`, and a strong `ADMIN_KEY` as Worker secrets.
4. Set these secrets with `npx wrangler secret put ADMIN_KEY`, `npx wrangler secret put UPSTASH_REDIS_REST_URL`, and `npx wrangler secret put UPSTASH_REDIS_REST_TOKEN`.
5. Run `npm run preview` to build and test locally in the Workers runtime.
6. Run `npm run deploy` to publish. Cloudflare will provide an `email-shop.<your-subdomain>.workers.dev` address.

### Cloudflare compatibility notes

- The app uses the OpenNext adapter to run the existing Next.js app on Workers.
- SMTP uses Nodemailer with the Workers Node.js compatibility runtime. SMTP providers must permit connections from Cloudflare Workers; use port 465 (implicit TLS) or 587 (STARTTLS). Port 25 is not available for outbound SMTP.
- DNS security checks use `resolve4`/`resolve6` via Cloudflare Workers' Node.js DNS-over-HTTPS compatibility. The unsupported `dns.lookup()` API is not used.
- SMTP credentials are submitted to the server for the active request only and are not saved as browser storage or persistent server settings. Do not deploy until the security and runtime tests have passed.
- Cloudflare deployment is not completed by preparing this source archive. You must connect your Cloudflare account and deploy it.

For Git-based deployment, push this folder to a private GitHub repository, then connect it in Cloudflare Workers Builds. Configure the build command as `npx opennextjs-cloudflare build` and deploy command as `npx opennextjs-cloudflare deploy`. Add the same secrets in the Workers Builds environment settings.


## Keyword and country email search

- The Email Extractor accepts a business keyword or a direct domain, with an optional country.
- Keyword discovery calls the FreeSerp structured web-search endpoint first (no API key or signup is currently required by that provider). If it returns no usable results, EMAIL SHOP tries DuckDuckGo's public HTML/Lite search as a fallback.
- EMAIL SHOP deduplicates candidate domains, checks up to 100 discovered public website targets (search results plus manually supplied URLs), scans each page for visible email addresses, and checks up to one detected same-site contact/about page per result when available.
- Results include the email, page/business title, website and selected country. The interface exports CSV, Excel (XLSX) and TXT.
- Search-provider coverage is not exhaustive and availability, fair-use controls, response formats and terms can change. A result is included only when an email address is publicly visible in fetched HTML/text; JavaScript-rendered, image-only, protected, blocked or non-indexed pages may be missed. No address is guaranteed to be valid or deliverable.
- Search queries are sent to the search provider, and candidate URLs receive page requests from EMAIL SHOP. Respect website terms, robots policies, privacy rules and applicable anti-spam/data-protection laws. Use extracted addresses only for lawful, appropriate purposes.
- The feature does not require an EMAIL SHOP paid search API key. Third-party free search availability is not guaranteed; the extractor reports provider failures instead of treating an unreadable search response as zero email addresses.


## Large keyword searches

- Keyword searches discover up to 100 website candidates and process them in sequential batches of 5 separate Worker requests to avoid per-invocation subrequest limits.
- One detected same-site contact/about page may be checked per website.
- The browser displays batch progress and merges/deduplicates emails across batches. Leaving or refreshing the page stops the client-orchestrated run.
- Search coverage depends on third-party free search providers and is not guaranteed to return 100 candidates for every query.


## Authorized background keyword search

- Enter a keyword or business type, then list one or more approved domains (up to 50), separated by commas or new lines. A domain is accepted only when the user confirms ownership or explicit permission to inspect it; this is a user attestation, not independent ownership verification.
- Choose a country to narrow discovery, or select **All Countries** to omit the country filter. All Countries does not guarantee coverage in every country; results depend on the external search index.
- Keyword and optional country discovery runs inside the Cloudflare Queue consumer after the job starts. Search results are filtered to the approved domains before page processing. Up to 1,000 matching page URLs are processed per job in batches of 5. Discovery requests retrieve up to 100 candidates per approved domain, subject to the overall 1,000-page job cap.
- The background API independently validates the approved-domain allowlist and rejects any page URL outside it. Progress, deduplicated results and errors are checkpointed in Upstash Redis for seven days.
- Pause, resume, cancel and status actions are available from the Extractor. A paused job can be resumed from its last saved URL index.
- Cloudflare Queues retries failed messages up to five times and sends exhausted messages to `email-shop-extraction-dlq`; the dead-letter consumer automatically requeues a failed batch up to three additional times, resuming from saved progress. Manual Pause and Cancel are never overridden. If all automatic recovery attempts fail, the job is marked failed and can be resumed manually.
- The custom Worker entry point at `custom-worker.ts` wraps the generated OpenNext fetch handler and adds the queue consumer. The primary queue and dead-letter consumer are configured in `wrangler.jsonc`.
- Only publicly reachable HTML/text pages are read. The worker checks `robots.txt` and refuses disallowed paths or robots policies it cannot read, and rejects redirects, nonstandard ports, credentials in URLs, private/local destinations, and pages over 450 KB. Website terms, privacy requirements and applicable laws must still be followed.
- Both keyword discovery and page processing continue on Cloudflare while the user is away. The job cap is 1,000 discovered page URLs, queued in batches of 5; this is a maximum, not a guarantee that 1,000 usable pages exist. Search-provider coverage is not exhaustive; All Countries removes the country filter but cannot guarantee coverage in every country.
- Background processing is not considered production-ready until a Cloudflare Workers build/preview has passed and the queue consumers are shown as connected in the Cloudflare dashboard.
