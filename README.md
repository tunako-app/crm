<p>
  <picture>
    <source media="(prefers-color-scheme: dark)" srcset=".github/assets/logo-dark.svg">
    <img alt="Tunako CRM" src=".github/assets/logo.svg" height="48">
  </picture>
</p>

**Client accounts, contacts and the sales pipeline.** Tunako CRM is one of the sixteen apps of [Tunako](https://tunako-app.github.io/landing/), a suite of business apps with one account, one look, and links between the apps instead of copies, made by the team behind [Invoicerr](https://invoicerr.app).

> [!NOTE]
> Tunako CRM runs against the platform stack and implements the phase 3 contract (`openapi/crm.yaml`). It is not released yet.

## What works now

- Accounts, contacts, leads and opportunities, with custom fields (no limit), tags, saved views, duplicate warnings and CSV import and export.
- Several pipelines with configurable stages and probabilities, a Kanban board and a list, close reasons, the weighted forecast, the dashboard and the reports.
- A follow-up on every opportunity, kept as a Tasks task (and so in the Mail calendar); a timeline that reads mail and meetings through Mail with the caller's rights and never copies them.
- Rights through OpenFGA (the owning team, then explicit shares), roles per ID group, hand-over of a portfolio, a journal.
- Invoicerr connector: customer, billing panel, unpaid banner, draft quote from an opportunity, internal validation, signature through Sign, deposit invoice.
- On-demand lookup in the public company register (never automatic).
- Events through the outbox (`opportunity.won | lost`, `lifecycle.reported`, `.deleted`), consumers for People, ID, Mail, Tasks, Sign and Drive.

Not built (V2 in the spec): merging records, account hierarchy, consent per contact, targets, renewals, dormant opportunities as a Home block, imports from other CRMs, erasure and anonymisation, AI summaries. Mentions in notes do not notify through Chat yet.

## Run it locally

The shared stack (PostgreSQL, NATS, OpenFGA) comes from the platform repository, checked out next to this one.

```bash
npm install --install-links
npm run build
npm test                 # needs the stack; throwaway database, stream and OpenFGA store per file
PORT=5106 node dist/main.js
```

`npm run dev:web` serves the SPA on Vite with `/api` proxied to :5106.

## Environment

| Variable | Meaning |
| --- | --- |
| `DATABASE_URL`, `NATS_URL`, `OPENFGA_URL`, `OIDC_ISSUER`, `TUNAKO_APPS`, `APP_URL_<APP>` | As for every Tunako app (see the platform kit). |
| `CRM_SECRET_KEY` | Encrypts the Invoicerr and register API keys until Vault exists. Without it a key cannot be saved (422). |
| `CRM_SERVICE_TOKEN` | Token of a CRM service account: makes Drive folders and runs background work. |
| `CRM_JOBS=off` | Stops the nightly refresh of the unpaid banner. |

## Image

Pushing a tag `v*` (for example `git tag v2026.12.1 && git push origin v2026.12.1`) runs `.github/workflows/release.yml`,
which publishes `ghcr.io/tunako-app/crm:<version>` and `:latest` for `linux/amd64` and `linux/arm64`, with a provenance
attestation. The image listens on port 5106.

## How it fits in the suite

- One account for every app, through [Tunako ID](https://github.com/tunako-app/id).
- One look, from the [Tunako brand](https://github.com/tunako-app/brand): the same type, colours and components in every app.
- Links instead of copies: what CRM shares with another app is a link to the original, not a duplicate.

## The mark

<img src=".github/assets/mark.svg" width="64" height="64" alt="">

The last stage of the pipeline, the deal won, rises. Every Tunako app cuts the same rounded plane along the same two faults, and the piece that says what the app does takes its family colour, here the Talk family. The logos come from the [brand repository](https://github.com/tunako-app/brand).

## The sixteen apps

| | App | What it is |
| --- | --- | --- |
| <img src="https://raw.githubusercontent.com/tunako-app/chat/main/.github/assets/icon.svg" width="20" height="20" alt=""> | [Tunako Chat](https://github.com/tunako-app/chat) | Team chat and video calls. |
| <img src="https://raw.githubusercontent.com/tunako-app/mail/main/.github/assets/icon.svg" width="20" height="20" alt=""> | [Tunako Mail](https://github.com/tunako-app/mail) | Mail, calendars, contacts and booking pages. |
| <img src="https://raw.githubusercontent.com/tunako-app/crm/main/.github/assets/icon.svg" width="20" height="20" alt=""> | [Tunako CRM](https://github.com/tunako-app/crm) | Client accounts, contacts and the sales pipeline. |
| <img src="https://raw.githubusercontent.com/tunako-app/ai/main/.github/assets/icon.svg" width="20" height="20" alt=""> | [Tunako AI](https://github.com/tunako-app/ai) | One AI chat for the whole company. |
| <img src="https://raw.githubusercontent.com/tunako-app/docs/main/.github/assets/icon.svg" width="20" height="20" alt=""> | [Tunako Docs](https://github.com/tunako-app/docs) | Documents, spreadsheets and presentations. |
| <img src="https://raw.githubusercontent.com/tunako-app/notes/main/.github/assets/icon.svg" width="20" height="20" alt=""> | [Tunako Notes](https://github.com/tunako-app/notes) | Collaborative pages, wiki and notes. |
| <img src="https://raw.githubusercontent.com/tunako-app/drive/main/.github/assets/icon.svg" width="20" height="20" alt=""> | [Tunako Drive](https://github.com/tunako-app/drive) | File storage, sharing and archiving. |
| <img src="https://raw.githubusercontent.com/tunako-app/tasks/main/.github/assets/icon.svg" width="20" height="20" alt=""> | [Tunako Tasks](https://github.com/tunako-app/tasks) | Tasks and projects. |
| <img src="https://raw.githubusercontent.com/tunako-app/forms/main/.github/assets/icon.svg" width="20" height="20" alt=""> | [Tunako Forms](https://github.com/tunako-app/forms) | Internal and public forms and surveys. |
| <img src="https://raw.githubusercontent.com/tunako-app/home/main/.github/assets/icon.svg" width="20" height="20" alt=""> | [Tunako Home](https://github.com/tunako-app/home) | The start page that links every app. |
| <img src="https://raw.githubusercontent.com/tunako-app/expenses/main/.github/assets/icon.svg" width="20" height="20" alt=""> | [Tunako Expenses](https://github.com/tunako-app/expenses) | Expense reports. |
| <img src="https://raw.githubusercontent.com/tunako-app/people/main/.github/assets/icon.svg" width="20" height="20" alt=""> | [Tunako People](https://github.com/tunako-app/people) | Simple HR. |
| <img src="https://raw.githubusercontent.com/tunako-app/vault/main/.github/assets/icon.svg" width="20" height="20" alt=""> | [Tunako Vault](https://github.com/tunako-app/vault) | A password manager for teams. |
| <img src="https://raw.githubusercontent.com/tunako-app/id/main/.github/assets/icon.svg" width="20" height="20" alt=""> | [Tunako ID](https://github.com/tunako-app/id) | One account for every app. |
| <img src="https://raw.githubusercontent.com/tunako-app/devices/main/.github/assets/icon.svg" width="20" height="20" alt=""> | [Tunako Devices](https://github.com/tunako-app/devices) | Company computers, set up and signed in with Tunako ID. |
| <img src="https://raw.githubusercontent.com/tunako-app/sign/main/.github/assets/icon.svg" width="20" height="20" alt=""> | [Tunako Sign](https://github.com/tunako-app/sign) | Electronic signature of documents. |

## Licence

No licence has been chosen for this repository yet. The Tunako name and logos are not licensed for reuse.
