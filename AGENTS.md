# Instructions for AI agents helping install SSS DocGen

- Install: follow [`docs/client/install-guide.md`](docs/client/install-guide.md). One command, `bash infra/install.sh`. It ends GREEN or RED with the step number; every step is create-or-skip, so fix the cause and re-run the same command.
- On RED or any error: run the read-only checks in [`docs/install.md` → Diagnose](docs/install.md#diagnose), then match the message in [Common errors](docs/install.md#common-errors).
- Read-only first. Ask the person before any write: deploy, import, environment variable change, role assignment, delete.
- Never print secret values (client secrets, signing keys, tokens). Query names and ids only.
- A sandbox next to production in the same subscription uses `ENVN=tst` or `dev`, never `prd`.
- Still stuck: send the step number, the RED block and the Diagnose output, without secrets, to your DocGen contact.
