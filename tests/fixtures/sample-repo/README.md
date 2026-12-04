# sample-repo

A tiny Node app used as the factory's tuning fixture.

- `npm start` runs the server.
- `npm test` runs the unit tests.
- `npm run deploy:staging` triggers a staging deploy (needs `STAGING_DEPLOY_HOOK`).
- `docker compose up db` starts a local Postgres for development.

Copy `.env.example` to `.env` and fill in the values.
