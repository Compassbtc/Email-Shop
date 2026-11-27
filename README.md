# EMAIL SHOP

Public, no-registration email utilities built with Next.js.

## Included
- Responsive public dashboard and four tools
- TXT, CSV, XLS and XLSX file upload (5 MB client-side limit)
- Email extraction from up to 10 manually supplied public URLs per request\n- Keyword + country email discovery using the free Purili web index, followed by public website and one detected contact-page check (up to 10 discovered sites per search)\n- Search extraction results include email, business/page title, website and selected country; export as CSV, XLSX or TXT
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
- The extractor rejects local/private IP targets, nonstandard ports, credentials and redirects, and caps response size and time.
- Deploy behind a platform with outbound network controls. DNS preflight checks alone cannot fully eliminate DNS-rebinding races; for a high-assurance production extractor, route fetches through an egress proxy that blocks private/reserved IP ranges at connection time.
- Add a managed WAF/bot challenge, global abuse monitoring and alerting. Trust forwarded client IP headers only when set by your hosting proxy.
- Admin key is sent as an HTTPS request header and held only in page memory; rotate it periodically. Use a separate protected admin hostname or identity-aware access gateway for a larger team.
- Add unsubscribe processing, suppression lists, complaint/bounce webhooks and consent evidence before expanding sending volume. The sender accepts SMTP credentials from the visitor for each browser session. Credentials are sent over HTTPS to the server for the connection/send request, are not persisted or logged by this app, and are discarded after the request. Users must use an SMTP provider account they are authorized to use.
- Provide privacy/retention/acceptable-use policies and automatic deletion of any stored user data. This starter does not persist uploaded files.
- MX and syntax checks cannot prove an individual mailbox exists or that delivery will succeed.

## Current limits
- File upload: 5 MB per file, processed in browser; file contents are not uploaded to the server except the resulting request data.
- URL extractor: maximum 10 URLs per API request; does not crawl an entire website.\n- Keyword extractor: maximum 3 searches per minute per client, up to 10 indexed website results per search, and at most one detected contact page per result. Search coverage depends on the external free index and is not exhaustive; only publicly accessible HTML/text pages are checked.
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
- DNS security checks use `resolve4`/`resolve6`, because `dns.lookup()` is not implemented in the Workers runtime.
- SMTP credentials are submitted to the server for the active request only and are not saved as browser storage or persistent server settings. Do not deploy until the security and runtime tests have passed.
- Cloudflare deployment is not completed by preparing this source archive. You must connect your Cloudflare account and deploy it.

For Git-based deployment, push this folder to a private GitHub repository, then connect it in Cloudflare Workers Builds. Configure the build command as `npx opennextjs-cloudflare build` and deploy command as `npx opennextjs-cloudflare deploy`. Add the same secrets in the Workers Builds environment settings.
\n\n## Keyword and country email search\n\n- The Email Extractor can search by a business keyword and country without an API key or paid search subscription. It uses the public Purili web index (`https://puri.li/api/search`) to discover candidate pages, then fetches up to 10 public pages and one same-site contact/about page per result when available.\n- Results are deduplicated and include the email, page/business title, website and selected country. The interface exports CSV, Excel (XLSX) and TXT.\n- The external index is not exhaustive and may have limited country/business coverage. A result is only included when an email address is publicly visible in the fetched HTML/text; JavaScript-rendered, image-only, protected, blocked or non-indexed pages may be missed. No email address is guaranteed to be valid or deliverable.\n- Search queries and candidate URLs are sent to Purili; discovered public websites receive normal page requests from the app. Respect website terms, robots policies, privacy rules and applicable anti-spam/data-protection laws. Use extracted addresses only for lawful, appropriate purposes.\n- The feature uses no EMAIL SHOP paid search API key. The public search service is independently operated and may change availability or impose fair-use controls.\n