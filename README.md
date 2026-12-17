# BizAgent

A business web app.

## Structure

```
BizAgent/
├── public/      # Frontend (index.html, styles.css, app.js)
├── backend/     # Server-side code
├── data/        # Data files
├── prompts/     # Prompt templates
└── README.md
```

## Order storage (development only)

`data/orders.json` is temporary order storage for local development. It starts as an empty JSON array (`[]`), and orders are kept as plain objects in that file.

**Revisit before production.** This file is not suitable for real orders:
- Vercel's serverless file system is read-only and resets between requests, so orders written there would be lost.
- There is no locking, so two orders saved at once could overwrite each other.
- Customer details in it would end up in git if the file were committed with real data.

Before going live, replace it with a proper database or storage service.
