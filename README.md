# EMAIL SHOP

Public, no-registration email utilities built with Next.js.

## Included
- Responsive public dashboard and four tools
- TXT, CSV, XLS and XLSX file upload (5 MB client-side limit)
- Email extraction from up to 10 manually supplied public URLs per search
- Keyword + country email discovery using the structured FreeSerp web index, with DuckDuckGo HTML as a fallback, followed by public website and detected contact-page checks (up to 100 discovered website targets per search, processed in batches of 5)
- Search extraction results include email, business/page title, website and selected country; export as CSV, XLSX or TXT
- Background email syntax and DNS MX verification through Cloudflare Queues, with persistent Redis checkpoints, live progress, pause/resume/cancel and automatic queue retries
- Deduplication, domain grouping and CSV export
- Background SMTP campaigns (up to 10,000 unique opted-in recipients), encrypted temporary credentials, progress, pause/resume/cancel, automatic queue retries and downloadable per-recipient delivery logs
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

## Background verification queue setup

The verifier now uses a separate Cloudflare Queue and the existing Upstash Redis instance. Before deploying the Worker, create the queues once (using the Wrangler account linked to this project):

```bash
npx wrangler queues create email-shop-verification
npx wrangler queues create email-shop-verification-dlq
```

Then deploy the Worker so the producer/consumer bindings in `wrangler.jsonc` are applied:

```bash
npm run deploy
```

Keep `UPSTASH_REDIS_REST_URL` and `UPSTASH_REDIS_REST_TOKEN` configured as Worker secrets/vars. Verification jobs and checkpoints are retained for seven days. Cloudflare Queue retries transient batch failures; failed jobs can be resumed from the saved checkpoint. The website can be closed while queued work continues.

## Background email sender

The sender uses a Cloudflare Queue consumer and Upstash Redis campaign state. Campaign submission is independent of the browser: closing the page or switching off the phone does not stop queued delivery. The UI polls campaign progress and supports pause, resume and cancel. Recipient results are stored as individual status keys; temporary SMTP settings are encrypted with AES-GCM before they are stored in Redis. The encryption key is a Cloudflare Worker secret and must never be committed to Git.

Before deploying this feature, create the sender queues and configure the Worker secret:

```bash
npx wrangler queues create email-shop-sender
npx wrangler queues create email-shop-sender-dlq
openssl rand -base64 32
npx wrangler secret put SENDER_ENCRYPTION_KEY
```

When prompted for `SENDER_ENCRYPTION_KEY`, paste the output of `openssl rand -base64 32`. Also ensure the existing Worker secrets `UPSTASH_REDIS_REST_URL`, `UPSTASH_REDIS_REST_TOKEN`, `SMTP_SERVICE_TOKEN`, and the `SMTP_SERVICE_URL` variable are configured. Deploy the Worker after creating both queues. Do not add the encryption key or SMTP credentials to GitHub, frontend variables, or Lovable client-side settings.

Each campaign is limited to 10,000 unique addresses and each address is sent as a separate message. Queue retries handle temporary provider failures; after retries are exhausted, the recipient is marked failed in the dead-letter consumer. SMTP delivery is at-least-once: in the rare event that the SMTP server accepts a message but the worker crashes before saving the success checkpoint, a retry could send a duplicate. Campaign status and recipient checkpoints are retained for up to seven days. Completion and cancellation clear the encrypted SMTP payload earlier. Campaign batches are scheduled using the Worker variable `SENDER_MAX_PER_HOUR` (default `10000`, maximum `10000`). Set it to the lower of your SMTP provider's approved hourly quota and 10,000. The delay is applied in groups of 100 recipients. Provider throttles and delivery time still affect actual throughput; 10,000/hour is a target, not a guarantee. If you change this value, redeploy the Worker.

Use only recipient lists with documented permission/consent. Keep unsubscribe instructions in every applicable campaign and honor opt-outs, bounces and complaints. Configure provider-side suppression and unsubscribe processing before high-volume use. Do not use this system to bypass provider quotas or anti-abuse controls.

## Security notes
- The extractor rejects local/private IP targets, nonstandard ports, credentials and redirects, and caps response size and time. Cloudflare Workers supports the DNS `resolve4`/`resolve6` APIs used for preflight checks; DNS checks are not a substitute for connection-time egress controls.
- Deploy behind a platform with outbound network controls. DNS preflight checks alone cannot fully eliminate DNS-rebinding races; for a high-assurance production extractor, route fetches through an egress proxy that blocks private/reserved IP ranges at connection time.
- Add a managed WAF/bot challenge, global abuse monitoring and alerting. Trust forwarded client IP headers only when set by your hosting proxy.
- Admin key is sent as an HTTPS request header and held only in page memory; rotate it periodically. Use a separate protected admin hostname or identity-aware access gateway for a larger team.
- Add unsubscribe processing, suppression lists, complaint/bounce webhooks and consent evidence before expanding sending volume. For a queued campaign, SMTP settings are AES-GCM encrypted with a Cloudflare Worker secret before temporary storage in Upstash Redis. The encrypted payload is cleared when the campaign completes or is cancelled; unfinished campaign records expire after seven days. Users must use an SMTP provider account they are authorized to use.
- Provide privacy/retention/acceptable-use policies and automatic deletion of any stored user data. This starter does not persist uploaded files.
- MX and syntax checks cannot prove an individual mailbox exists or that delivery will succeed.

## Current limits
- File upload: 5 MB per file, processed in browser; file contents are not uploaded to the server except the resulting request data.
- URL extractor: maximum 10 URLs per API request; does not crawl an entire website.
- Keyword extractor: maximum 3 searches per minute per client, up to 100 discovered website targets per search, processed in batches of 5 (including manually supplied URLs), and up to one detected same-site contact/about page per result. Search uses the FreeSerp structured web index first and DuckDuckGo HTML as a fallback. Coverage depends on external search providers and is not exhaustive; only publicly accessible HTML/text pages are checked.
- Verifier: up to 100,000 unique addresses per background job, processed in 100-address queue batches. DNS and syntax checks are indicative only and cannot confirm individual mailbox existence.
- Sender: maximum 10,000 unique recipients per background campaign; batches are paced by `SENDER_MAX_PER_HOUR` (default 10,000/hour) and must be set no higher than the SMTP provider quota. Actual throughput can be lower. Only lawful, opted-in messages.
- Admin analytics: latest 500 event records and aggregate counters in Upstash Redis. The admin panel is not a full user-management system because public visitors do not have accounts.

## SMTP sender notes
- Users can send without an account by supplying their own SMTP host, port 465 or 587, username, password/app password, and sender address.
- The app tests SMTP authentication before sending. It sends one message per recipient so recipients do not see one another's addresses.
- HTML is sanitized server-side before delivery; scripts, forms, and unsafe URL schemes are removed. An optional plain-text fallback is supported.
- SMTP hostnames are DNS-checked and private/reserved IPs are rejected to reduce server-side request forgery risk. Only ports 465 and 587 are allowed.
- SMTP credentials are held in page memory for connection testing. For a queued campaign, credentials are encrypted before temporary storage in Upstash Redis and cleared on completion/cancellation or after the seven-day expiry. They are not written to browser storage or Git.
- The sender has a platform API abuse throttle and a 10,000-recipient campaign cap. The connected SMTP provider controls its own hourly, daily, per-message and account sending quotas; provider rejections are retried and eventually recorded as failed deliveries. Use only for recipients who explicitly opted in and provide a working unsubscribe method appropriate to your use case.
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

- The Email Extractor accepts a business keyword or a direct domain, with an optional country. Select **All Countries** to search without a country filter; this does not guarantee results from every country because coverage depends on the search provider.
- Keyword discovery calls the FreeSerp structured web-search endpoint first (no API key or signup is currently required by that provider). If it returns no usable results, EMAIL SHOP tries DuckDuckGo's public HTML/Lite search as a fallback.
- EMAIL SHOP deduplicates candidate domains, checks up to 100 discovered public website targets (search results plus manually supplied URLs), scans each page for visible email addresses, and checks up to one detected same-site contact/about page per result when available.
- Results include the email, page/business title, website and selected country. The interface exports CSV, Excel (XLSX) and TXT.
- Search-provider coverage is not exhaustive and availability, fair-use controls, response formats and terms can change. A result is included only when an email address is publicly visible in fetched HTML/text; JavaScript-rendered, image-only, protected, blocked or non-indexed pages may be missed. No address is guaranteed to be valid or deliverable.
- Search queries are sent to the search provider, and candidate URLs receive page requests from EMAIL SHOP. Respect website terms, robots policies, privacy rules and applicable anti-spam/data-protection laws. Use extracted addresses only for lawful, appropriate purposes.
- The feature does not require an EMAIL SHOP paid search API key. Third-party free search availability is not guaranteed; the extractor reports provider failures instead of treating an unreadable search response as zero email addresses.


## Large keyword searches

- Keyword searches discover up to 100 website candidates and process them in sequential batches of 5 separate Worker requests to avoid per-invocation subrequest limits.
- One detected same-site contact/about page may be checked per website.
- The browser displays batch progress and merges/deduplicates emails across batches. Saved progress can be resumed manually in the browser; leaving or refreshing the page stops the active run.
- Search coverage depends on third-party free search providers and is not guaranteed to return 100 candidates for every query.
