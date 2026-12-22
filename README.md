# BizAgent

A business web app.

## Structure

```
BizAgent/
├── public/      # Frontend (chat site and staff.html dashboard)
├── backend/     # Express app and order logic
├── data/        # Catalog, hours, promotions, orders
├── prompts/     # System prompt
├── server.js    # Vercel entrypoint
└── vercel.json  # Bundles data/ and prompts/ with the function
```

## Run locally

Needs Node.js 20 or newer.

1. `npm install`
2. Copy `.env.example` to `.env` and fill in the values (see below).
3. `npm start` (or `npm run dev` to restart on changes).
4. Open http://localhost:3000. The staff dashboard is at http://localhost:3000/staff.html.

## Environment variables

| Name | Purpose |
|---|---|
| `ANTHROPIC_API_KEY` | Claude API key. Server only. |
| `USE_CLAUDE` | `true` to send chat messages to Claude; otherwise placeholder replies. |
| `CLAUDE_MODEL` | Optional model override. |
| `SHOP_TIMEZONE` | Shop time zone, e.g. `America/New_York`. Set it on Vercel, which runs on UTC. |
| `STAFF_TOKEN` | Long random secret for the staff dashboard. Unset means staff access is off. |
| `PORT` | Local port only (default 3000). |

## Deploy to Vercel

1. Import the Git repository in Vercel. No build command or output directory is needed.
2. Add the environment variables above (except `PORT`) in the project settings.
3. Deploy, then check the home page, send a chat message and open `/staff.html`.

Vercel serves `public/` from its CDN and ignores `express.static`; `server.js` runs the API as a serverless function.

**Demo limits on Vercel:**
- Chat carts are held in memory, so a cart can be lost when a request reaches a different or restarted instance.
- Orders are written to the instance's temp folder. They can disappear at any time, and the staff dashboard may not see orders saved by another instance.
- The rate limit applies per instance.

## Order storage (development only)

`data/orders.json` is temporary order storage for local development. It starts as an empty JSON array (`[]`), and orders are kept as plain objects in that file.

**Revisit before production.** This file is not suitable for real orders:
- Vercel's serverless file system is read-only. Orders fall back to the temp folder, which is not persistent or shared between instances.
- There is no locking, so two orders saved at once could overwrite each other.
- Customer details in it would end up in git if the file were committed with real data.

Before going live, replace it with a proper database or storage service.
