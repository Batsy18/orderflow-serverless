# orderflow-serverless

Event-driven serverless order processing on AWS — Step Functions orchestration (Parallel, Map, Retry/Catch, saga compensation), idempotent DynamoDB transactions, S3 + EventBridge triggers and scheduled reporting, deployed with AWS SAM.

> **Work in progress.** The architecture, deployment guide and test results will be documented here.

## Development setup

Prerequisites: Node.js 24 and the AWS SAM CLI.

```sh
npm ci              # install dependencies
npm test            # unit tests (Vitest)
npm run lint        # ESLint
npm run typecheck   # tsc --noEmit
npm run validate    # sam validate --lint
npm run build       # sam build
```

The SAM CLI collects telemetry by default. To turn it off, set `SAM_CLI_TELEMETRY=0` in your shell before running `sam` commands (PowerShell: `$env:SAM_CLI_TELEMETRY = "0"`).

Originally built as Assignment 3 for SE 4458 at Yaşar University.
