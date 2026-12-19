# EventSnap Functions

Cloud Functions v2 (Node 20) backend: invitation registration, owner admin
callables, retention/quota scheduled jobs. Full contract, security model,
secrets and deployment checklist: [`../docs/backend.md`](../docs/backend.md).

```bash
npm --prefix functions install  # only needed to deploy / run bootstrap
npm --prefix functions test     # node --test, no credentials needed
```

Deploying requires the Firebase Blaze plan; nothing here activates it.
