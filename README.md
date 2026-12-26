# orderflow-serverless

Event-driven serverless order processing on AWS — Step Functions orchestration (Parallel, Map, Retry/Catch, saga compensation), idempotent DynamoDB transactions, S3 + EventBridge triggers and scheduled reporting, deployed with AWS SAM.

> **Quick links for reviewers**
>
> - **Business assumptions:** [Business assumptions and design decisions](#business-assumptions-and-design-decisions) (16 decisions, each with scenario, decision, reasoning, implementation and limitations)
> - **Architecture questions:** [Q1](#q1-standard-vs-express-workflows) · [Q2](#q2-rds-vs-dynamodb-under-rising-lambda-concurrency) · [Q3](#q3-what-runs-in-parallel-and-what-must-be-sequential) · [Q4](#q4-100000-order-files-in-one-hour) · [Q5](#q5-the-last-unit-and-payment-succeeded-but-the-next-step-failed)
> - **Test results:** [docs/test-results.md](docs/test-results.md) (T1–T11 plus three extra scenarios, run against the deployed stack)
> - **Evidence:** [console screenshots](#evidence) in [docs/evidence/](docs/evidence/README.md)
> - **Architecture diagram:** [Architecture](#architecture)

## Contents

1. [Overview](#overview)
2. [Architecture](#architecture)
3. [Workflows](#workflows)
   - [Trigger: S3 → EventBridge → Step Functions](#trigger-s3--eventbridge--step-functions)
   - [Order workflow (statemachines/order-processing.asl.json)](#order-workflow-statemachinesorder-processingasljson)
   - [Scheduled reporting (statemachines/daily-report.asl.json)](#scheduled-reporting-statemachinesdaily-reportasljson)
4. [Database design](#database-design)
   - [Why DynamoDB](#why-dynamodb)
5. [Business assumptions and design decisions](#business-assumptions-and-design-decisions)
   - [1. What is a valid order?](#1-what-is-a-valid-order)
   - [2. Files rejected before registration (invalid files and INVALID# keys)](#2-files-rejected-before-registration-invalid-files-and-invalid-keys)
   - [3. Discount base and the $500 boundary](#3-discount-base-and-the-500-boundary)
   - [4. Express delivery charge](#4-express-delivery-charge)
   - [5. Money in integer cents, single currency](#5-money-in-integer-cents-single-currency)
   - [6. When stock is deducted](#6-when-stock-is-deducted)
   - [7. Price snapshot](#7-price-snapshot)
   - [8. Temporary vs. permanent payment errors](#8-temporary-vs-permanent-payment-errors)
   - [9. Payment succeeded, but a later step failed](#9-payment-succeeded-but-a-later-step-failed)
   - [10. Notification failure](#10-notification-failure)
   - [11. Duplicate orders (DUP# rows)](#11-duplicate-orders-dup-rows)
   - [12. Two customers order the last unit at the same time](#12-two-customers-order-the-last-unit-at-the-same-time)
   - [13. Blocked or unknown customer](#13-blocked-or-unknown-customer)
   - [14. Report period](#14-report-period)
   - [15. Empty-period report](#15-empty-period-report)
   - [16. Workflow end states](#16-workflow-end-states)
   - [Design decisions (summary)](#design-decisions-summary)
6. [Deployment and configuration](#deployment-and-configuration)
   - [Prerequisites](#prerequisites)
   - [Steps](#steps)
   - [Development commands](#development-commands)
7. [Testing](#testing)
   - [Evidence](#evidence)
8. [Architecture questions](#architecture-questions)
   - [Q1. Standard vs. Express workflows](#q1-standard-vs-express-workflows)
   - [Q2. RDS vs. DynamoDB under rising Lambda concurrency](#q2-rds-vs-dynamodb-under-rising-lambda-concurrency)
   - [Q3. What runs in parallel and what must be sequential](#q3-what-runs-in-parallel-and-what-must-be-sequential)
   - [Q4. 100,000 order files in one hour](#q4-100000-order-files-in-one-hour)
   - [Q5. The last unit, and "payment succeeded but the next step failed"](#q5-the-last-unit-and-payment-succeeded-but-the-next-step-failed)
9. [Known limitations](#known-limitations)

## Overview

An order arrives as a JSON file uploaded to S3. The upload starts an AWS Step Functions workflow through an EventBridge rule. The workflow validates the order and makes sure it is not a duplicate. It checks the customer and every product (in parallel) against DynamoDB, prices the order, takes a simulated payment (with retries), and confirms it. The confirmation is one DynamoDB transaction that also decrements the stock. Then it sends a simulated notification. Every outcome is stored in DynamoDB: confirmed, rejected (with a reason), or duplicate. A second workflow, started by EventBridge Scheduler, summarizes each period's orders into a JSON report in S3.

| What                                  | Where                                                                                                                                                                 |
| ------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Infrastructure as code (AWS SAM)      | [`template.yaml`](template.yaml): tables, bucket, 12 Lambda functions, 2 state machines, EventBridge rule (with an SQS dead-letter queue), EventBridge Scheduler, IAM |
| Workflow definitions (ASL, JSONata)   | [`statemachines/order-processing.asl.json`](statemachines/order-processing.asl.json), [`statemachines/daily-report.asl.json`](statemachines/daily-report.asl.json)    |
| Lambda handlers (thin)                | [`src/functions/<name>/handler.ts`](src/functions/)                                                                                                                   |
| Business rules (pure, unit-tested)    | [`src/domain/`](src/domain/)                                                                                                                                          |
| Data model types, DynamoDB helpers    | [`src/lib/types.ts`](src/lib/types.ts), [`src/lib/dynamo.ts`](src/lib/dynamo.ts)                                                                                      |
| Seed data and scripts                 | [`data/seed/`](data/seed/), [`scripts/`](scripts/)                                                                                                                    |
| Sample orders and test data           | [`test-orders/`](test-orders/README.md)                                                                                                                               |
| Live test results and evidence        | [`docs/test-results.md`](docs/test-results.md), [`docs/evidence/`](docs/evidence/README.md)                                                                           |
| Architecture diagram (draw.io source) | [`docs/architecture.drawio`](docs/architecture.drawio) → [`docs/architecture.drawio.png`](docs/architecture.drawio.png)                                               |

Stack: TypeScript on Node.js 24 (arm64), bundled with esbuild · AWS Step Functions (Standard) · AWS Lambda · Amazon DynamoDB (on-demand) · Amazon S3 · Amazon EventBridge (rule and Scheduler) · CloudWatch Logs · AWS X-Ray · AWS SAM · Vitest · GitHub Actions.

## Architecture

![Architecture diagram](docs/architecture.drawio.png)

The diagram is drawn as code in [`docs/architecture.drawio`](docs/architecture.drawio) (open it in [draw.io](https://app.diagrams.net)). The same picture as a Mermaid diagram, which GitHub renders:

```mermaid
flowchart LR
    Client([Client / test runner]) -->|"upload order JSON (PutObject)"| S3

    subgraph Region["AWS region eu-north-1"]
        S3[("S3 data bucket<br/>orders/incoming/*.json<br/>reports/yyyy-mm-dd/*.json")]
        Rule["EventBridge rule<br/>Object Created, key orders/incoming/*.json"]
        SFN["Order Processing<br/>state machine (Standard)"]
        subgraph Lambdas["11 order Lambda functions"]
            direction TB
            L1[load-order] --- L2[validate-order] --- L3[register-order] --- L4[check-item-availability]
            L5[check-customer] --- L6[calculate-total] --- L7[process-payment] --- L8[finalize-order]
            L9[refund-payment] --- L10[send-notification] --- L11[record-rejection]
        end
        subgraph DDB["DynamoDB (on-demand)"]
            Cust[(Customers)]
            Prod[(Products)]
            Ord[("Orders<br/>GSI ByProcessedDate")]
        end
        Sch["EventBridge Scheduler<br/>rate(5 minutes) demo / cron 23:00 prod<br/>deployed DISABLED"]
        RSFN["Daily Report<br/>state machine (Standard)"]
        BR[build-report Lambda]
        Obs["CloudWatch Logs · X-Ray · IAM<br/>(one least-privilege role per function / state machine)"]
    end

    S3 -->|Object Created| Rule
    Rule -->|"StartExecution { bucket, key }"| SFN
    SFN -->|invoke| Lambdas
    Lambdas -->|"GetObject orders/incoming/"| S3
    Lambdas -->|GetItem| Cust
    Lambdas -->|"conditional write / transaction"| Prod
    Lambdas -->|"conditional put / TransactWriteItems"| Ord
    SFN -->|"direct updateItem (Mark Notification Failed)"| Ord
    Sch -->|"StartExecution { windowMinutes, scheduledTime }"| RSFN
    RSFN -->|invoke| BR
    BR -->|"Query GSI ByProcessedDate"| Ord
    RSFN -->|"putObject reports/ (direct S3 integration)"| S3
```

| Component                 | Responsibility (one per function)                                                                                                  |
| ------------------------- | ---------------------------------------------------------------------------------------------------------------------------------- |
| `load-order`              | Read the uploaded file from S3 and parse it; broken, non-object or oversized (> 200 KB) files throw `InvalidOrderFileError`.       |
| `validate-order`          | Schema and business-rule validation (pure function), returns `{ valid, errors, order }`.                                           |
| `register-order`          | Idempotency gate: conditional put of the order header (`PROCESSING`); a known `orderId` adds a `DUP#` row and reports a duplicate. |
| `check-item-availability` | One Map iteration: read the product, check stock, snapshot the current price.                                                      |
| `check-customer`          | Customer exists and is `ACTIVE`.                                                                                                   |
| `calculate-total`         | Subtotal, 10 % discount above $500, +$15 express delivery (pure).                                                                  |
| `process-payment`         | Simulated payment, idempotent per `orderId`; throws `TemporaryPaymentError` / `PermanentPaymentError`.                             |
| `finalize-order`          | One transaction: order `CONFIRMED`, stock decrement (conditional), order lines with the purchase price; `InventoryConflictError`.  |
| `refund-payment`          | Saga compensation: simulated refund, payment `REFUNDED`.                                                                           |
| `send-notification`       | Simulated customer notification; throws `NotificationError`.                                                                       |
| `record-rejection`        | Store a business rejection (`REJECTED` + reason), also for files rejected before registration (`INVALID#…`).                       |
| `build-report`            | Query the period's orders from the `ByProcessedDate` index and summarize them.                                                     |
| EventBridge rule          | Starts the order workflow for `Object Created` events on `orders/incoming/*.json` only.                                            |
| EventBridge Scheduler     | Starts the report workflow every period, passing `windowMinutes` and its planned `scheduledTime`.                                  |
| CloudWatch Logs, X-Ray    | Structured JSON logs for every Lambda (Powertools, with `orderId`), full execution logs for both state machines, tracing.          |
| IAM                       | One role per function and per state machine, with SAM policy templates scoped to the single table / bucket prefix it needs.        |

## Workflows

### Trigger: S3 → EventBridge → Step Functions

The bucket sends every object event to EventBridge. One rule starts the order workflow, and it matches only:

```yaml
source: [aws.s3]
detail-type: [Object Created]
detail:
  bucket: { name: [<our bucket>] }
  object: { key: [{ wildcard: orders/incoming/*.json }] }
```

An input transformer passes just `{ "bucket", "key" }` to the workflow.

**When the start fails.** If EventBridge cannot start the execution (for example because Step Functions throttles `StartExecution`), it retries according to the target's explicit **RetryPolicy**: at most 20 retries within 1 hour (instead of the defaults, 185 retries within 24 hours). An event whose retries run out is not dropped. It goes to an **SQS dead-letter queue** (`OrderEventsDeadLetterQueue`: SSE-SQS encrypted, 14-day retention), where it can be inspected and sent again. A queue policy allows only `events.amazonaws.com`, and only for this rule (`aws:SourceArn`), to send to it. The queue URL is the stack output `OrderEventsDeadLetterQueueUrl`.

**Why this cannot recurse:** the report workflow writes its output to `reports/` in the same bucket. Those uploads are also `Object Created` events, but their keys never match `orders/incoming/*.json`, so a report can never start an order execution. Without the prefix filter, every report would trigger the order workflow, which in turn could be followed by another report. Files under `orders/incoming/` that are not `.json` are ignored too.

### Order workflow (`statemachines/order-processing.asl.json`)

A **Standard** workflow (exactly-once steps, full visual history; see [Q1](#q1-standard-vs-express-workflows)) written in ASL with **JSONata** as the query language. Function ARNs and the table name are injected by SAM through `DefinitionSubstitutions`, so the file contains no account-specific values.

```mermaid
flowchart TD
    S3[/"S3: orders/incoming/*.json"/] --> Load[Load Order]
    Load -->|InvalidOrderFileError| RecInvalid[Record Invalid Order]
    Load --> Validate[Validate Order]
    Validate --> IsValid{Is Order Valid?}
    IsValid -->|no| RecInvalid
    IsValid -->|yes| Register[Register Order]
    Register --> IsDup{Is Duplicate?}
    IsDup -->|yes| Dup([Duplicate Ignored])
    IsDup -->|no| Par

    subgraph Par[Check Customer And Stock - Parallel]
        direction LR
        subgraph MapItems[Check Items - Map, max 10 at a time]
            Item[Check Item Availability]
        end
        Cust[Check Customer]
    end

    Par --> Checks{All Checks Passed?}
    Checks -->|unknown / blocked customer,<br/>unknown product, out of stock| Reject[Reject Order]
    Checks -->|yes| Calc[Calculate Total]
    Calc --> Pay[Process Payment]
    Pay -. "TemporaryPaymentError: retry 2s, 4s, 8s" .-> Pay
    Pay -->|declined / already finalized /<br/>retries exhausted| Reject
    Pay --> Fin[Finalize Order]
    Fin -->|InventoryConflictError| Refund[Refund Payment]
    Refund --> Reject
    Fin --> Notify[Send Notification]
    Notify -. "NotificationError: 2 retries (3 attempts)" .-> Notify
    Notify -->|NotificationError| MarkFail[Mark Notification Failed<br/>direct DynamoDB updateItem]
    Notify --> OK([Order Confirmed])
    MarkFail --> OK
    RecInvalid --> Rej([Order Rejected])
    Reject --> Rej
    Load & Validate & Register & Par & Calc & Pay & Fin & Refund & Notify & MarkFail & RecInvalid & Reject -.->|unexpected error| Failed[[Processing Failed]]
```

| State                                                | Type                                   | What it does                                                                                                                                                                                                                                                                                        |
| ---------------------------------------------------- | -------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Load Order                                           | Task (Lambda)                          | Reads the file from S3 and parses it. A broken, non-object or too-large file throws `InvalidOrderFileError`, which a **Catch** routes to _Record Invalid Order_.                                                                                                                                    |
| Validate Order                                       | Task (Lambda)                          | Pure validation; returns `{ valid, errors, order }`.                                                                                                                                                                                                                                                |
| Is Order Valid?                                      | **Choice**                             | Valid → register; otherwise the errors become the rejection details.                                                                                                                                                                                                                                |
| Register Order                                       | Task (Lambda)                          | Conditional put of the order header (idempotency gate); stores the execution ARN on the order.                                                                                                                                                                                                      |
| Is Duplicate?                                        | **Choice**                             | A known `orderId` ends in _Duplicate Ignored_: no payment, no stock change.                                                                                                                                                                                                                         |
| Check Customer And Stock                             | **Parallel**                           | Two independent branches at the same time: the **Map** _Check Items_ (one _Check Item Availability_ per order line, at most 10 concurrently, each snapshotting the current price) and _Check Customer_.                                                                                             |
| All Checks Passed?                                   | **Choice**                             | All good → pricing. Otherwise the first matching reason wins: `UNKNOWN_CUSTOMER`, `CUSTOMER_BLOCKED`, `UNKNOWN_PRODUCT`, `OUT_OF_STOCK`.                                                                                                                                                            |
| Calculate Total                                      | Task (Lambda)                          | Subtotal, 10% discount above $500, +$15 express.                                                                                                                                                                                                                                                    |
| Process Payment                                      | Task (Lambda)                          | **Retry** on `TemporaryPaymentError` (2 s, ×2 backoff, 3 retries). **Catch** on `PermanentPaymentError`, `PaymentAlreadyFinalizedError` or exhausted retries → `PAYMENT_FAILED`.                                                                                                                    |
| Finalize Order                                       | Task (Lambda)                          | One DynamoDB transaction: stock decrement, order lines, `CONFIRMED`. **Retry** `TransactionConflictError` (1 s, ×2, 3 retries, jitter). **Catch** `InventoryConflictError` / `TransactionConflictError` → _Refund Payment_ (saga compensation) → `OUT_OF_STOCK_AT_COMMIT` / `TRANSACTION_CONFLICT`. |
| Send Notification                                    | Task (Lambda)                          | **Retry** on `NotificationError` (`MaxAttempts: 2`, i.e. 2 retries, 3 attempts in all), then **Catch** → _Mark Notification Failed_. The order stays confirmed and payment is never repeated.                                                                                                       |
| Mark Notification Failed                             | Task (**direct DynamoDB** integration) | `notificationStatus = FAILED`, without a Lambda.                                                                                                                                                                                                                                                    |
| Record Invalid Order / Reject Order                  | Task (Lambda)                          | Store the rejection as a final state with its reason.                                                                                                                                                                                                                                               |
| Order Confirmed / Order Rejected / Duplicate Ignored | **Succeed**                            | Business outcomes. A rejection is a correct result, not a system error.                                                                                                                                                                                                                             |
| Processing Failed                                    | **Fail**                               | Any unexpected error (every task has a `States.ALL` catch). Shown red in the console.                                                                                                                                                                                                               |

Every Lambda task also retries the transient Lambda service errors (`Lambda.ServiceException`, `Lambda.TooManyRequestsException`, ...). The workflow logs every step, with its input and output, to a dedicated CloudWatch log group (14-day retention) and is traced with X-Ray.

In JSONata mode a field whose expression returns nothing (for example `$order.simulation` on an order without a `simulation` block) fails the state with `States.QueryEvaluationError` instead of being left out. Payloads that carry optional values are therefore built as a single JSONata object expression, which drops undefined keys. `tests/state-machine.test.ts` walks every path through the workflow with stubbed task results and fails on any expression that returns nothing.

### Scheduled reporting (`statemachines/daily-report.asl.json`)

An **EventBridge Scheduler** schedule starts a second **Standard** workflow, which summarizes every order that reached a final state in the last `windowMinutes` and writes the summary to S3 as JSON.

```mermaid
flowchart LR
    Sch[/"EventBridge Scheduler<br/>input { windowMinutes, scheduledTime }"/] --> Build[Build Report]
    Build --> Has{Has Orders?}
    Has -->|yes| Put["Put Report<br/>direct S3 putObject"]
    Has -->|"no: add note"| Put
    Put --> Done([Report Written])
    Build & Put -.->|unexpected error| Failed[[Report Failed]]
```

| State          | Type                             | What it does                                                                                                                                                                                                                                                                                                                                                                                                                                                                      |
| -------------- | -------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Build Report   | Task (Lambda)                    | Queries the sparse `ByProcessedDate` index for each UTC day the window touches and counts the results. The window ends at `scheduledTime`, the planned run time EventBridge Scheduler puts into the input (`<aws.scheduler.scheduled-time>`); consecutive planned times are exactly one period apart, so the windows neither overlap nor leave gaps. A manual run without it uses the execution's start time. Either way a retried invocation reports on exactly the same period. |
| Has Orders?    | **Choice**                       | Both branches write a report. An empty period gets the note `"No orders processed in this period"`: an empty report is still evidence that the system ran.                                                                                                                                                                                                                                                                                                                        |
| Put Report     | Task (**direct S3** integration) | `arn:aws:states:::aws-sdk:s3:putObject`: Step Functions writes `reports/<yyyy-mm-dd>/report-<timestamp>.json` (`ContentType: application/json`) itself, without a Lambda. Retries transient S3 errors.                                                                                                                                                                                                                                                                            |
| Report Written | **Succeed**                      | Output: bucket, report key, `hasOrders`, `totalProcessed`.                                                                                                                                                                                                                                                                                                                                                                                                                        |
| Report Failed  | **Fail**                         | Any unexpected error (both tasks catch `States.ALL`).                                                                                                                                                                                                                                                                                                                                                                                                                             |

**Period: demo vs. production.** The schedule and the window are template parameters, kept equal so consecutive reports neither overlap nor leave gaps:

| Setting               | `ReportScheduleExpression` | `ReportWindowMinutes` | Meaning                                                         |
| --------------------- | -------------------------- | --------------------- | --------------------------------------------------------------- |
| Demo (default)        | `rate(5 minutes)`          | `5`                   | A report every 5 minutes, covering the last 5 minutes.          |
| Production (intended) | `cron(0 23 * * ? *)`       | `1440`                | Every day at 23:00 Europe/Istanbul, covering the last 24 hours. |

Production deploys with `sam deploy --parameter-overrides ReportScheduleExpression="cron(0 23 * * ? *)" ReportWindowMinutes=1440`. The schedule runs in the `Europe/Istanbul` time zone. Report keys and the index use UTC dates.

**Report fields** (amounts in integer cents):

| Field                      | Meaning                                                                                |
| -------------------------- | -------------------------------------------------------------------------------------- |
| `periodStart`, `periodEnd` | The window (ISO 8601, UTC).                                                            |
| `generatedAt`              | When the report was built.                                                             |
| `totalProcessed`           | Orders that reached a final state: `confirmed + rejected`.                             |
| `confirmed`, `rejected`    | Counts per outcome; `rejectionsByReason` breaks rejections down (`OUT_OF_STOCK`, ...). |
| `duplicatesIgnored`        | Resubmitted order IDs (counted separately, not part of `totalProcessed` or revenue).   |
| `totalRevenue`             | Sum of `totalAmount` over **confirmed** orders only.                                   |
| `currency`, `amountsIn`    | Always `USD` and `cents`.                                                              |
| `note`                     | Only on an empty period.                                                               |

Sample (an example of the format, not a real run; the real report from the test run is [screenshot 19](docs/evidence/19-report-object.png)):

```json
{
  "periodStart": "2026-12-13T14:05:00.123Z",
  "periodEnd": "2026-12-14T14:05:00.123Z",
  "generatedAt": "2026-12-14T14:05:01.456Z",
  "totalProcessed": 3,
  "confirmed": 2,
  "rejected": 1,
  "rejectionsByReason": { "OUT_OF_STOCK": 1 },
  "duplicatesIgnored": 1,
  "totalRevenue": 84000,
  "currency": "USD",
  "amountsIn": "cents"
}
```

**Why a report never starts the order workflow:** reports are written under `reports/`, and the order rule only matches keys under `orders/incoming/` ending in `.json` (see the trigger section above). The state machine's role may only call `s3:PutObject` on `<bucket>/reports/*`, so it cannot write anywhere else either.

**Turning the schedule on and off.** The schedule is deployed **DISABLED** (`ReportScheduleState` parameter) and enabled only for a test or the demo:

```sh
npm run schedule -- status   # read-only: state, expression, time zone, input
npm run schedule -- on       # start producing a report every period
npm run schedule -- off      # turn it off again afterwards
```

`on`/`off` read the schedule and write it back with only `State` changed (an EventBridge Scheduler update replaces the whole schedule, so every other field is copied). The next `sam deploy` resets the state to the `ReportScheduleState` parameter, i.e. back to DISABLED, which is the safe default. A single report can also be produced without the schedule by starting the state machine by hand with input `{ "windowMinutes": 1440 }`.

## Database design

Three DynamoDB tables in on-demand mode. All money values are stored as **integer US cents** (e.g. `$120.00` → `12000`) to avoid floating-point rounding.

| Table     | Partition key | Sort key | Holds                                                                                                                                                                                                                                                         |
| --------- | ------------- | -------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Customers | `customerId`  | –        | `name`, `email`, `status` (`ACTIVE` \| `BLOCKED`)                                                                                                                                                                                                             |
| Products  | `productId`   | –        | `name`, `unitPrice` (cents), `availableQuantity`, `updatedAt`                                                                                                                                                                                                 |
| Orders    | `orderId`     | `SK`     | `META`: the order header (customer, status, rejection reason, subtotal/discount/delivery/total, payment, notification status, source S3 key, timestamps). `ITEM#<productId>`: one item per order line with `quantity`, `unitPriceAtPurchase` and `lineTotal`. |

- An order and its lines share a partition, so one `Query` on `orderId` returns the whole order, and the confirmation can write all of them in a single transaction.
- `unitPriceAtPurchase` is a snapshot: changing a product's price later does not change past orders.
- Two more row types live in **Orders**: a file rejected before registration is stored under `INVALID#<file key>` (with the `orderId` it carried, if any, in `submittedOrderId`), so a broken file can never overwrite a real order; and every ignored duplicate submission adds a `DUP#<receivedAt>#<execution>` event row next to the untouched `META` item, so reports can count duplicates.
- The **`ByProcessedDate`** global secondary index (partition `processedDate` = `YYYY-MM-DD`, sort `processedAt`) is **sparse**: only finished order headers carry these attributes, so the report workflow queries just the orders processed in its time window.
- **Order status** on `META`: `PROCESSING` (registered) → `PAYMENT_PENDING` (payment attempted) → `PAID` (charged) → `CONFIRMED`, or `REJECTED` from any step (on the refund path `REFUNDED` first, then `REJECTED`). Only `CONFIRMED` and `REJECTED` are final; `payment.status` (`PENDING`, `SUCCEEDED`, `FAILED`, `REFUNDED`) tracks the money separately.

```mermaid
erDiagram
    CUSTOMERS ||--o{ ORDER_META : places
    ORDER_META ||--|{ ORDER_ITEM : contains
    PRODUCTS ||--o{ ORDER_ITEM : "priced in"

    CUSTOMERS {
        string customerId PK
        string name
        string email
        string status "ACTIVE | BLOCKED"
    }
    PRODUCTS {
        string productId PK
        string name
        int unitPrice "cents"
        int availableQuantity
        string updatedAt
    }
    ORDER_META {
        string orderId PK
        string SK "META"
        string customerId
        string status
        string rejectionReason
        int totalAmount "cents"
        string processedDate "GSI ByProcessedDate PK"
        string processedAt "GSI ByProcessedDate SK"
    }
    ORDER_ITEM {
        string orderId PK
        string SK "ITEM#productId"
        int quantity
        int unitPriceAtPurchase "cents"
        int lineTotal "cents"
    }
```

`ORDER_META` and `ORDER_ITEM` are two item types in the same **Orders** table. Seed data ([`data/seed/`](data/seed/)): customers `CUST-101`, `CUST-102` (ACTIVE) and `CUST-666` (BLOCKED); products `P100` $120 × 50, `P200` $300 × 20, `P300` $45 × 1 (for the last-unit race), `P400` $600 × 10 (for the discount).

### Why DynamoDB

The assignment allows RDS or DynamoDB. DynamoDB was chosen because the hard parts of this workflow map directly onto its primitives:

- **Idempotency and races are single conditional requests:** `attribute_not_exists(orderId)` registers an order exactly once, `payment.status = PENDING` makes the payment write idempotent, and `availableQuantity >= :qty` inside `TransactWriteItems` makes "confirm the order and take the stock" one all-or-nothing step that can never oversell.
- **No connections to manage:** every call is an HTTPS request, so any number of concurrent Lambda functions can use it without a connection pool, RDS Proxy or VPC (see [Q2](#q2-rds-vs-dynamodb-under-rising-lambda-concurrency)).
- **Pay per request, nothing running when idle,** created and deleted with the stack.

The price is that reporting needs a planned access pattern (the sparse `ByProcessedDate` index) instead of an ad-hoc SQL `GROUP BY`.

## Business assumptions and design decisions

The assignment leaves several business rules open. Each decision below is written as: **Scenario / uncertainty · Decision · Reasoning · Implementation · Limitations / consequences.**

### 1. What is a valid order?

- **Scenario:** The assignment says invalid orders are rejected but does not define "invalid".
- **Decision:** An order is valid when all of these hold:
  - `orderId` matches `ORD-<digits>`.
  - `customerId` is a non-empty string.
  - `items` has **1–49 lines**, and each line has a `productId` and an integer `quantity` of 1–100.
  - No `productId` appears twice (rejected, not merged).
  - `paymentMethod` is one of `CREDIT_CARD`, `DEBIT_CARD`, `WALLET`.
  - `deliveryType` is `STANDARD` or `EXPRESS`.

  A file that is not valid JSON, not a JSON object, or larger than 200 KB is invalid too. A product that does not exist in the database is not a validation error: it is a business rejection (`UNKNOWN_PRODUCT`), decided against the database.

- **Reasoning:** The 49-line limit comes from DynamoDB itself. _Finalize Order_ confirms an order in **one** `TransactWriteItems` call: 1 action for the order header, plus 2 per line (stock decrement and `ITEM#` row). That makes 2n + 1 actions, and a transaction holds at most 100, so n ≤ 49. Duplicate lines are rejected because silently merging them would hide a client bug.
- **Implementation:** [`src/domain/validate-order.ts`](src/domain/validate-order.ts) and the constants in [`src/domain/order.ts`](src/domain/order.ts); the file size check is in [`load-order`](src/functions/load-order/handler.ts). State _Validate Order_ → Choice _Is Order Valid?_. Test T02 shows every rule firing at once.
- **Limitations:** Larger orders would need to be split, or confirmed in several transactions with compensation. The 1–100 quantity range is an arbitrary sanity bound.

### 2. Files rejected before registration (invalid files and `INVALID#` keys)

- **Scenario:** A broken or invalid file may carry no `orderId`, or it may carry the `orderId` of a real order.
- **Decision:** Every file rejected before _Register Order_ is stored as `REJECTED` / `INVALID` under the key `INVALID#<key after orders/incoming/>`, never under its `orderId`. The id it contained, if any, is kept in `submittedOrderId`.
- **Reasoning:** The rejection must be stored somewhere so that it is visible and counted in the report. Keying it by the file name means an invalid file can never overwrite or block a real order with the same id.
- **Implementation:** [`record-rejection`](src/functions/record-rejection/handler.ts), states _Load Order_ (Catch `InvalidOrderFileError`) and _Record Invalid Order_. Tests T02 and E02; [screenshots 04 and 13](docs/evidence/).
- **Limitations:** Uploading the same broken file name twice overwrites the earlier `INVALID#` row: the last attempt wins.

### 3. Discount base and the $500 boundary

- **Scenario:** "Orders above $500 get 10 % off". Is delivery included? Does exactly $500 qualify?
- **Decision:** The discount is 10 % of the **product subtotal** (without delivery), and it applies only when the subtotal is **strictly greater than $500** (50,000 cents). It is rounded to whole cents with `Math.round`.
- **Reasoning:** "Above" reads as strictly greater. A delivery fee is not merchandise, so it should not push an order over the threshold or be discounted.
- **Implementation:** [`src/domain/calculate-total.ts`](src/domain/calculate-total.ts) (`DISCOUNT_THRESHOLD_CENTS`, `DISCOUNT_PERCENT`), state _Calculate Total_. Unit tests cover 50,000 (no discount) and 50,001 cents. Test T01: 54,000 → −5,400 → 48,600.
- **Limitations:** No other promotions or tiered discounts.

### 4. Express delivery charge

- **Scenario:** The order of discount and express fee is not specified.
- **Decision:** A flat **$15 (1,500 cents)** is added **after** the discount, and it is never discounted itself.
- **Reasoning:** It follows from decision 3: the discount applies to goods only.
- **Implementation:** `EXPRESS_DELIVERY_CENTS` in [`calculate-total.ts`](src/domain/calculate-total.ts). T09: 60,000 − 6,000 + 1,500 = 55,500.
- **Limitations:** The fee is the same for every order (no weight or distance).

### 5. Money in integer cents, single currency

- **Scenario:** Prices such as $45.00 and a 10 % discount invite floating-point rounding errors.
- **Decision:** Every amount is stored and computed as an **integer number of US cents**. There is one currency, USD, and every report says so (`currency: "USD"`, `amountsIn: "cents"`).
- **Reasoning:** Integers add up exactly. The only rounding happens in one place, the discount (`Math.round`).
- **Implementation:** The `Cents` type in [`src/lib/types.ts`](src/lib/types.ts), the seed prices (`12000` = $120), and the report fields.
- **Limitations:** No multi-currency support or tax. Display formatting is left to the consumer.

### 6. When stock is deducted

- **Scenario:** Stock can be taken at the availability check (a reservation), or when the order is confirmed.
- **Decision:** The availability check (Map) is only a **pre-check**. Stock is deducted **after a successful payment**, in the same DynamoDB transaction that confirms the order. That update is conditional on `availableQuantity >= quantity`.
- **Reasoning:**
  - A rejected or unpaid order never touches stock, so there is nothing to release.
  - The conditional transaction is the single source of truth, so stock can never go negative.
- **Implementation:** [`finalize-order`](src/functions/finalize-order/handler.ts), state _Finalize Order_. Test T09: P400 9 → 8. Product stock after the run is in [screenshot 14](docs/evidence/14-dynamodb-products.png).
- **Limitations:** Between the check and the commit another order can take the last unit. The customer is then charged and refunded (decision 12). A production system would reserve stock with a timeout before payment.

### 7. Price snapshot

- **Scenario:** A product's price may change while an order is in flight, or after it has been completed.
- **Decision:** The price is captured when the item is checked. That captured price is used for the total and stored on the order line as `unitPriceAtPurchase`. Later price changes never touch past orders.
- **Reasoning:**
  - The customer pays the price that was shown when the order was checked.
  - Historical orders must stay reproducible for accounting.
- **Implementation:** [`check-item-availability`](src/functions/check-item-availability/handler.ts) returns `unitPriceCents`, which flows to _Calculate Total_ and is written by _Finalize Order_ as `ITEM#…unitPriceAtPurchase`. Test T10: P100 changed 12,000 → 15,000, and ORD-1001 still shows 12,000 and a total of 48,600 ([screenshot 12](docs/evidence/12-dynamodb-orders.png)).
- **Limitations:** A price change between the check and the commit is not applied to the in-flight order. That favours the customer, and it is intentional.

### 8. Temporary vs. permanent payment errors

- **Scenario:** The payment provider is simulated, and the assignment asks for retries on temporary errors and rejection on permanent ones.
- **Decision:** The simulator throws typed errors.
  - `TemporaryPaymentError` (network, timeout, provider busy) is **retried 3 times** with exponential backoff: 2 s, 4 s, 8 s.
  - `PermanentPaymentError` (card declined, insufficient funds) is **not retried** and rejects the order with `PAYMENT_FAILED`. Exhausted retries are treated the same way.
  - A payment is only attempted while `payment.status = PENDING` (conditional write). A retry after a success returns the stored result without charging again. A `FAILED` or `REFUNDED` payment throws `PaymentAlreadyFinalizedError` (not retried), so a declined or refunded order is never charged again.
- **Reasoning:** Retrying a declined card is pointless and could look like fraud to the provider. Retrying a timeout usually succeeds. The conditional write turns at-least-once Lambda retries into an exactly-once charge.
- **Implementation:** [`process-payment`](src/functions/process-payment/handler.ts), [`src/domain/payment-simulation.ts`](src/domain/payment-simulation.ts), [`src/lib/errors.ts`](src/lib/errors.ts). The Retry and Catch are on state _Process Payment_. Test files can force an outcome with `"simulation": { "payment": "TEMPORARY_FAILURE_ONCE" | "PERMANENT_FAILURE" }`. T06: payment attempted twice, charged once ([screenshot 05](docs/evidence/05-t06-payment-retry-events.png)). T07: one attempt, then rejected ([screenshot 06](docs/evidence/06-t07-permanent-failure-graph.png)).
- **Limitations:** Real providers have more error classes (for example 3-D Secure challenges). The simulation hook in the order file is for testing only.

### 9. Payment succeeded, but a later step failed

- **Scenario:** After the money has been taken, the confirmation, the notification or the infrastructure can still fail.
- **Decision:** It depends on what failed.
  - **Stock conflict at commit:** _Finalize Order_ throws `InventoryConflictError`. The saga compensation _Refund Payment_ sets the payment to `REFUNDED`, then the order is `REJECTED` / `OUT_OF_STOCK_AT_COMMIT`.
  - **Transaction conflict at commit:** a concurrent transaction wrote one of the same items at the same moment (cancellation reason `TransactionConflict`, not a failed condition). Nothing was written, so _Finalize Order_ throws `TransactionConflictError` and the state retries it (1 s, ×2 backoff, 3 retries, full jitter). If the conflict persists, the same compensation runs: _Refund Payment_ → `REJECTED` / `TRANSACTION_CONFLICT`.
  - **Notification failure:** the order stays `CONFIRMED` with `notificationStatus = FAILED` (decision 10).
  - **Unexpected system error:** the execution ends in the **Fail** state _Processing Failed_ and nothing is compensated automatically. The order keeps the status it had reached:
    - `PROCESSING`: payment never attempted.
    - `PAYMENT_PENDING`: payment attempted, nothing charged.
    - `PAID`: charged but not confirmed, no stock taken.
    - `REFUNDED`: refunded, but the rejection could not be written.
- **Reasoning:**
  - A stock conflict is an expected business case, so it gets an automatic and safe compensation.
  - A transaction conflict is transient, so it is retried first. Only a conflict that survives the retries is compensated like a stock conflict: by then it is sustained contention, and the customer gets a clear answer and their money back instead of an order stuck in `PAID`.
  - An unknown error may be transient. Refunding automatically could undo an order that a simple redrive would complete.
  - The execution ARN is stored on the order, so the failed step can be found directly.
- **Implementation:** The Catch blocks on _Finalize Order_ and _Send Notification_, [`refund-payment`](src/functions/refund-payment/handler.ts), and a `States.ALL` Catch → _Processing Failed_ on every task. Test E03 (refund path, [screenshot 09](docs/evidence/09-e03-refund-path-graph.png)) and E01.
- **Limitations:** Orders left in an intermediate status need an operator: either a Step Functions _redrive_ of the execution, or manual resolution (see [Known limitations](#known-limitations)).

### 10. Notification failure

- **Scenario:** The order is paid and confirmed, but the customer could not be notified.
- **Decision:** `NotificationError` is retried **twice** (`MaxAttempts: 2`, so 3 attempts in all). After that it is swallowed: the state machine writes `notificationStatus = FAILED` itself, through a direct DynamoDB `updateItem` (no Lambda), and the order ends `CONFIRMED`.
- **Reasoning:**
  - A failed e-mail must not cancel a paid order.
  - Because notification is a separate state that runs after payment, retrying it can never repeat the payment.
- **Implementation:** States _Send Notification_ and _Mark Notification Failed_. Test E01: Send Notification ran 3 times, Process Payment once ([screenshot 08](docs/evidence/08-e01-notification-failed-graph.png)).
- **Limitations:** No automatic resend later. The `FAILED` flag is the hook for a future resend job.

### 11. Duplicate orders (`DUP#` rows)

- **Scenario:** The same order can be submitted twice: by the customer, by a retrying client, or through at-least-once event delivery.
- **Decision:**
  - The idempotency key is **`orderId`**. The first submission registers the order with a conditional put.
  - Any later submission with the same `orderId` is ignored, **even if its content differs**: no payment, no stock change, and the original `META` item is untouched.
  - For the report, each duplicate adds an event row `DUP#<receivedAt>#<execution name>` to the same partition. Two duplicates in the same millisecond still get separate rows.
- **Reasoning:** Ignoring a changed resubmission is the only safe choice without a separate amendment API. The original may already be paid. A second line of defence is the conditional payment write (decision 8).
- **Implementation:** [`register-order`](src/functions/register-order/handler.ts), Choice _Is Duplicate?_ → Succeed _Duplicate Ignored_. Test T08: ORD-1001 unchanged, plus one `DUP#` row ([screenshots 07 and 12](docs/evidence/)).
- **Limitations:**
  - A duplicate of an order whose first execution failed half-way is also ignored. Re-uploading does not resume it.
  - A redelivered S3 event is counted as a duplicate in the report.

### 12. Two customers order the last unit at the same time

- **Scenario:** Both orders pass the stock pre-check because both read `availableQuantity = 1`.
- **Decision:** The conditional transaction in _Finalize Order_ decides the race:
  - Exactly one order commits.
  - The other fails its `availableQuantity >= quantity` condition and is refunded, then rejected with `OUT_OF_STOCK_AT_COMMIT`.
  - If the winner has already committed before the loser's Map check runs, the loser is rejected earlier with `OUT_OF_STOCK`, without being charged.
- **Reasoning:** Only the database can arbitrate a race. Stock never goes below zero.
- **Implementation:** [`finalize-order`](src/functions/finalize-order/handler.ts) maps a `ConditionalCheckFailed` on a stock row to `InventoryConflictError`. If the two transactions overlap so closely that DynamoDB cancels one with `TransactionConflict` instead, that one is retried (`TransactionConflictError`); on the retry it normally fails the stock condition, with the same `OUT_OF_STOCK_AT_COMMIT` outcome. Test E03 ran ORD-1301 and ORD-1302 at once: P300 1 → 0, ORD-1302 `CONFIRMED`, ORD-1301 `REJECTED` / `OUT_OF_STOCK_AT_COMMIT` with payment `REFUNDED` ([screenshots 09 and 10](docs/evidence/)).
- **Limitations:** The loser sees a charge and a refund. A reservation before payment would avoid that.

### 13. Blocked or unknown customer

- **Scenario:** The customer may not exist, or may be blocked.
- **Decision:** Both cases are rejected, with `UNKNOWN_CUSTOMER` and `CUSTOMER_BLOCKED` respectively. Eligibility is read from the **Customers** table (`status`), never hard-coded.
- **Reasoning:** Neither case may be charged. Keeping the reasons separate helps support staff.
- **Implementation:** [`check-customer`](src/functions/check-customer/handler.ts) in the Parallel branch, then Choice _All Checks Passed?_ (customer reasons take precedence over stock reasons). Test T04 ([screenshot 03](docs/evidence/03-t04-rejected-graph.png)).
- **Limitations:** No other customer states (for example a credit limit).

### 14. Report period

- **Scenario:** The assignment asks for a scheduled report but leaves the period open: 5 minutes is practical for a demo, daily for production.
- **Decision:**
  - **Demo:** every 5 minutes, covering the last 5 minutes.
  - **Production:** daily at 23:00 Europe/Istanbul, covering the **last 24 hours** (`windowMinutes = 1440`), not the calendar day.
  - The window is **half-open**, `[start, end)`: an order processed exactly at `end` belongs to the next report. A DynamoDB sort-key condition cannot combine `>=` with `<`, so the query uses `processedAt BETWEEN start AND end − 1 ms` (`queryEnd`).
  - The window always ends at the schedule's **planned** time (`scheduledTime`, which EventBridge Scheduler fills in from `<aws.scheduler.scheduled-time>`). A manual run uses the execution's start time.
  - "Processed" means `CONFIRMED` + `REJECTED`. Duplicates are counted separately and are not part of revenue.
  - There are no cumulative totals: each report covers its own period.
- **Reasoning:** Planned times are exactly one period apart and each window excludes its end, so the windows tile without overlaps or gaps: every order is counted in exactly one report, even one processed in the boundary millisecond. A retried run reports on the same window.
- **Implementation:** The template parameters `ReportScheduleExpression` and `ReportWindowMinutes`, the `ReportSchedule` resource in [`template.yaml`](template.yaml), [`build-report`](src/functions/build-report/handler.ts) and [`src/domain/report.ts`](src/domain/report.ts). T11: the sum of the two scheduled reports equals the run's totals ([test results](docs/test-results.md#t11-scheduled-workflow), [screenshots 16–19](docs/evidence/)).
- **Limitations:** Report dates use UTC, while the schedule uses Istanbul time.

### 15. Empty-period report

- **Scenario:** No order was processed during a period.
- **Decision:** A report is still written, with zeros and `note: "No orders processed in this period"`. A period that contains only duplicates does not count as empty.
- **Reasoning:** An empty report is evidence that the scheduler and the workflow ran. A missing report is ambiguous.
- **Implementation:** Choice _Has Orders?_ in [`daily-report.asl.json`](statemachines/daily-report.asl.json): both branches lead to _Put Report_. The second T11 report is an empty one.
- **Limitations:** In demo mode this writes 288 small objects a day. The bucket's lifecycle rule expires every object after 30 days.

### 16. Workflow end states

- **Scenario:** Should a rejected order count as a failed execution?
- **Decision:**
  - Business rejections end in **Succeed** (_Order Rejected_, _Duplicate Ignored_), just like _Order Confirmed_.
  - Only unexpected errors end in **Fail** (_Processing Failed_, _Report Failed_).
- **Reasoning:** A rejection is the workflow doing its job. With this split, the console's red "Failed" executions and CloudWatch's `ExecutionsFailed` metric mean "needs an engineer", never "a customer's card was declined".
- **Implementation:** The terminal states of both ASL files. The order and its `rejectionReason` in DynamoDB carry the business outcome.
- **Limitations:** A dashboard of rejections has to read DynamoDB or the report, not the execution status.

### Design decisions (summary)

| Decision               | Choice and reason                                                                                                                                                                                       |
| ---------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Language and runtime   | TypeScript on Node.js 24, arm64; bundled per function with esbuild (ESM, AWS SDK included).                                                                                                             |
| Infrastructure as code | AWS SAM: the ASL files, the EventBridge rule and the schedule stay readable as separate artifacts; `sam deploy` / `sam delete` create and remove everything.                                            |
| Database               | DynamoDB on-demand ([why](#why-dynamodb), [Q2](#q2-rds-vs-dynamodb-under-rising-lambda-concurrency)).                                                                                                   |
| Workflow type          | Standard for both workflows ([Q1](#q1-standard-vs-express-workflows)).                                                                                                                                  |
| Bucket layout          | One bucket, prefixes `orders/incoming/` and `reports/`; the rule's prefix and suffix filter prevents recursion (made visible on purpose instead of using a second bucket).                              |
| Where logic lives      | Pure business rules in `src/domain/` (unit-tested); handlers only do I/O. Two steps need no Lambda at all: _Mark Notification Failed_ (DynamoDB) and _Put Report_ (S3) use direct service integrations. |
| Least privilege        | One IAM role per function and state machine, from SAM policy templates (`DynamoDBReadPolicy`, `DynamoDBCrudPolicy`, `S3ReadPolicy`) or inline statements scoped to one prefix.                          |
| Region                 | `eu-north-1` (Stockholm), fixed by the AWS account used for development; nothing in the template depends on it.                                                                                         |

## Deployment and configuration

### Prerequisites

| Tool                                                                                                               | Version used    | Notes                                                                                     |
| ------------------------------------------------------------------------------------------------------------------ | --------------- | ----------------------------------------------------------------------------------------- |
| An AWS account                                                                                                     | –               | Everything fits the free tier for a demo; the stack has no always-on resources.           |
| [AWS CLI v2](https://docs.aws.amazon.com/cli/latest/userguide/getting-started-install.html)                        | 2.43            | Any v2 that supports your login method (`aws login`, IAM Identity Center or access keys). |
| [AWS SAM CLI](https://docs.aws.amazon.com/serverless-application-model/latest/developerguide/install-sam-cli.html) | 1.175           | No Docker needed: functions are bundled with the local esbuild.                           |
| Node.js and npm                                                                                                    | Node 24, npm 11 | See `.nvmrc`.                                                                             |

### Steps

**1. Install and check**

```sh
git clone https://github.com/Batsy18/orderflow-serverless.git
cd orderflow-serverless
npm ci
npm test && npm run validate     # unit tests and sam validate --lint (no AWS access needed)
```

**2. Credentials.** Sign in with any profile and select it through `AWS_PROFILE`. Nothing in the repository names a profile or an account.

```sh
aws login --profile <your-profile>        # or: aws configure sso / aws configure
export AWS_PROFILE=<your-profile>         # PowerShell: $env:AWS_PROFILE = "<your-profile>"
export SAM_CLI_TELEMETRY=0                # optional: turn off SAM CLI telemetry
```

**3. Build.** Always build through npm. `npm run build` runs `sam build`, which bundles every function with the esbuild from `node_modules/.bin`, then `scripts/fix-sourcemaps.ts`. That second step makes the source map paths project-relative (`src/...`): stack traces then show no local paths, and two builds of the same code are byte-identical.

```sh
cp samconfig.example.toml samconfig.toml    # gitignored; holds stack name, region, deploy options
npm run build
```

**4. Deploy.** The first deploy is guided; later ones are just `sam deploy`.

```sh
sam deploy --guided
```

| Prompt                               | Answer                                                          |
| ------------------------------------ | --------------------------------------------------------------- |
| Stack Name                           | `orderflow-dev`                                                 |
| AWS Region                           | `eu-north-1` (or any region with these services)                |
| Parameter Stage                      | `dev`                                                           |
| Parameter ReportScheduleState        | `DISABLED` (turn it on only for a test or demo)                 |
| Parameter ReportScheduleExpression   | `rate(5 minutes)` (production: `cron(0 23 * * ? *)`)            |
| Parameter ReportWindowMinutes        | `5` (production: `1440`; must match the schedule)               |
| Confirm changes before deploy        | `Y`                                                             |
| Allow SAM CLI IAM role creation      | `Y` (the stack creates one role per function and state machine) |
| Disable rollback                     | `N`                                                             |
| Save arguments to configuration file | `Y` (writes `samconfig.toml`)                                   |

The stack outputs are `DataBucketName`, the three table names, both state machine ARNs and `ReportScheduleName`. The scripts read them from CloudFormation (`STACK_NAME`, default `orderflow-dev`), so no names have to be copied by hand.

**5. Seed the sample data**

```sh
npm run seed                 # inserts the sample customers and products (skips existing items)
npm run seed -- --reset      # restores stock and prices to the seed values
```

**6. Process an order.** Upload a sample file and EventBridge starts an execution. Watch it in the Step Functions console under `OrderProcessingStateMachine-…`.

```sh
BUCKET=$(aws cloudformation describe-stacks --stack-name orderflow-dev \
  --query "Stacks[0].Outputs[?OutputKey=='DataBucketName'].OutputValue" --output text)
aws s3 cp test-orders/T01-valid.json "s3://$BUCKET/orders/incoming/"
```

To run every scenario and regenerate [`docs/test-results.md`](docs/test-results.md), use `npm run scenarios -- --clean` (see [Testing](#testing)).

**7. Reports.** Turn the schedule on for a test or demo, and off again afterwards:

```sh
npm run schedule -- on       # a report every 5 minutes under reports/<date>/
npm run schedule -- status
npm run schedule -- off
```

For the production period, deploy with `sam deploy --parameter-overrides ReportScheduleExpression="cron(0 23 * * ? *)" ReportWindowMinutes=1440`.

**8. Other helpers**

```sh
npm run change-price -- P100 15000     # set a product's price, in cents (test T10)
npm run check-reports                  # read-only check of the scheduled reports (test T11)
```

**9. Tear down.** The bucket must be empty before CloudFormation can delete it:

```sh
npm run schedule -- off
aws s3 rm "s3://$BUCKET" --recursive
sam delete --stack-name orderflow-dev
```

Tables, bucket, the two state machine log groups and the schedule are deleted with the stack (`DeletionPolicy: Delete`). Two things stay behind:

- The Lambda log groups `/aws/lambda/orderflow-dev-*`, which Lambda creates on first use. Delete them in CloudWatch.
- The `aws-sam-cli-managed-default` stack, which SAM creates once per region for deployment artifacts. Delete it in CloudFormation if you no longer use SAM.

**Troubleshooting:** if `sam deploy` (CreateChangeSet) fails with `S3 error: Access Denied`, your `aws login` session has gone stale. CloudFormation can no longer read the packaged template from S3 on your behalf, even though your own S3 calls still work. Run `aws login --profile <your-profile>` again and retry.

### Development commands

```sh
npm test              # unit and contract tests (Vitest)
npm run test:coverage # with a coverage summary
npm run lint          # ESLint, type-aware
npm run typecheck     # tsc --noEmit (src, tests, scripts)
npm run format:check  # Prettier (CI runs it)
npm run validate      # sam validate --lint
npm run build         # sam build + project-relative source maps
```

CI ([`.github/workflows/ci.yml`](.github/workflows/ci.yml)) runs lint, the format check, the type check, the tests and `sam validate --lint` on every push to `main` and on pull requests.

## Testing

**Unit and contract tests** (`npm test`, Vitest, no AWS access needed):

- `tests/domain/`: the pure business rules (validation, totals and discount, payment simulation, report summary and window).
- `tests/functions/`: every Lambda handler against a mocked AWS SDK (conditional writes, transactions, idempotency).
- `tests/state-machine.test.ts` and `tests/report-state-machine.test.ts`: contract tests between the ASL files, `template.yaml` and the code. They check that every `${placeholder}` is substituted, that every caught error is one the code throws, and that the policies are least-privilege. They also include a small JSONata interpreter (`tests/helpers/asl-sim.ts`) that walks every path of both workflows and fails on any expression that would return nothing in Step Functions.
- `tests/template.test.ts`: build settings, the schedule (EventBridge Scheduler, DISABLED by default) and parameters.
- `tests/test-orders.test.ts`: every sample order does what `test-orders/README.md` promises.
- `tests/scripts/`: the helper scripts (argument parsing, seeding, schedule toggling, scenario checks, source map rewriting).

**Live scenarios** (T1–T10 and three extra scenarios) run against the deployed stack. **The results, with input, expected and actual outcome for each: [docs/test-results.md](docs/test-results.md)** (13 of 13 passed on 2026-12-14, plus T11).

```sh
npm run scenarios -- --clean        # empties the Orders table, resets the seed data, runs every scenario in order
npm run check-reports               # T11: checks the scheduled reports written during the run (read-only)
npm run scenarios -- --render-only  # rebuild docs/test-results.md from docs/test-results.json, no AWS calls
```

The runner uploads each file from `test-orders/` to `orders/incoming/` and finds the execution EventBridge started for it. It waits for the result, then compares the order record, its lines, the duplicate events and the stock (before and after) with the expected values. It stops at the first failure. Without `--clean` it refuses to run if a scenario's order already exists. For T11:

1. Turn the schedule on before the run (`npm run schedule -- on`).
2. Leave it on until two more scheduled reports have run after the last scenario.
3. Run `npm run check-reports`.
4. Turn the schedule off again (`npm run schedule -- off`).

### Evidence

Console screenshots of that run are in [`docs/evidence/`](docs/evidence/README.md) (account IDs masked).

| Scenario                                 | Screenshot                                                                                                                                                                                                                                                                            |
| ---------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| T01 valid order (Parallel, Map, Succeed) | [01 graph](docs/evidence/01-t01-success-graph.png)                                                                                                                                                                                                                                    |
| T05 multi-item order                     | [02 Map iterations](docs/evidence/02-t05-map-iterations.png)                                                                                                                                                                                                                          |
| T04 blocked customer                     | [03 graph](docs/evidence/03-t04-rejected-graph.png)                                                                                                                                                                                                                                   |
| E02 broken JSON (Catch)                  | [04 graph](docs/evidence/04-e02-invalid-file-graph.png)                                                                                                                                                                                                                               |
| T06 temporary payment failure (Retry)    | [05 events](docs/evidence/05-t06-payment-retry-events.png)                                                                                                                                                                                                                            |
| T07 permanent payment failure            | [06 graph](docs/evidence/06-t07-permanent-failure-graph.png)                                                                                                                                                                                                                          |
| T08 duplicate order                      | [07 graph](docs/evidence/07-t08-duplicate-graph.png)                                                                                                                                                                                                                                  |
| E01 notification failure                 | [08 graph](docs/evidence/08-e01-notification-failed-graph.png)                                                                                                                                                                                                                        |
| E03 last-unit race                       | [09 refund path](docs/evidence/09-e03-refund-path-graph.png), [10 winner](docs/evidence/10-e03-winner-graph.png)                                                                                                                                                                      |
| T06 in the Lambda logs (one `orderId`)   | [11 Logs Insights](docs/evidence/11-logs-insights-orderid.png)                                                                                                                                                                                                                        |
| T01, T08, T10 order data                 | [12 Orders](docs/evidence/12-dynamodb-orders.png), [13 INVALID# rows](docs/evidence/13-dynamodb-invalid.png)                                                                                                                                                                          |
| T09 stock, T10 price restored            | [14 Products](docs/evidence/14-dynamodb-products.png)                                                                                                                                                                                                                                 |
| Uploaded order files                     | [15 S3 orders/incoming/](docs/evidence/15-s3-incoming.png)                                                                                                                                                                                                                            |
| T11 scheduled report                     | [16 executions](docs/evidence/16-report-executions.png), [17 input](docs/evidence/17-report-execution-input.png), [18 S3 reports/](docs/evidence/18-s3-reports.png), [19 report](docs/evidence/19-report-object.png), [20 schedule disabled](docs/evidence/20-scheduler-disabled.png) |

**T01: a valid order through every stage** (Choice, Parallel with the Map, payment, confirmation):

![T01 execution graph](docs/evidence/01-t01-success-graph.png)

**E03: the losing order of the last-unit race**. _Finalize Order_ caught `InventoryConflictError` → _Refund Payment_ → _Reject Order_:

![E03 refund path](docs/evidence/09-e03-refund-path-graph.png)

**T11: a report written by the scheduled workflow:**

![Scheduled report object](docs/evidence/19-report-object.png)

## Architecture questions

The numbers below were measured on the deployed stack with read-only commands on 2026-12-16:

- **State transitions:** counted from the execution histories of the documented test run (`aws stepfunctions get-execution-history`). Each `…StateEntered` event is one transition, and each retry adds one more.
- **Quotas:** read with `aws lambda get-account-settings` and `aws service-quotas list-service-quotas --service-code states`.
- **Prices:** for eu-north-1, from the AWS Price List API (`aws pricing get-products --service-code AmazonStates`, region code `eu-north-1`), and checked against the [Step Functions pricing page](https://aws.amazon.com/step-functions/pricing/).

### Q1. Standard vs. Express workflows

**Measured cost drivers:**

| Execution                    | State transitions           | Duration                                       | Lambda invocations           |
| ---------------------------- | --------------------------- | ---------------------------------------------- | ---------------------------- |
| T01 (2 lines, confirmed)     | 16                          | 6,746 ms (first run after deploy, cold starts) | 10                           |
| T05 (3 lines, confirmed)     | 17 (one more Map iteration) | 2,034 ms                                       | 11                           |
| T04 (rejected at the checks) | 12                          | 582 ms                                         | 6                            |
| T06 (1 payment retry)        | 16 (15 states + 1 retry)    | 4,892 ms                                       | 10                           |
| E01 (2 notification retries) | 18 (16 states + 2 retries)  | 5,654 ms                                       | 11 (+1 direct DynamoDB call) |

**Cost for 100,000 orders per hour** (eu-north-1 prices, 2026-12-16; Lambda, DynamoDB and S3 cost the same either way and are left out):

| Workflow type | Price                                                                                                                | T01-shaped orders                                                           | T05-shaped orders                                                           |
| ------------- | -------------------------------------------------------------------------------------------------------------------- | --------------------------------------------------------------------------- | --------------------------------------------------------------------------- |
| **Standard**  | $0.000025 per state transition (retries count)                                                                       | 1,600,000 transitions → **$40.00 / hour** (≈ $960 / day)                    | 1,700,000 transitions → **$42.50 / hour** (≈ $1,020 / day)                  |
| **Express**   | $1.00 per million requests + $0.00001667 per GB-second, duration rounded up to 100 ms, memory billed in 64 MB chunks | $0.10 + 100,000 × 6.8 s × 0.0625 GB = 42,500 GB-s → $0.71: **$0.81 / hour** | $0.10 + 100,000 × 2.1 s × 0.0625 GB = 13,125 GB-s → $0.22: **$0.32 / hour** |

At this volume, Express would be roughly **50–130 times cheaper** for the orchestration. The Express estimate assumes the smallest 64 MB memory chunk, which fits these few-kilobyte payloads. At a sustained 100,000 orders an hour, the monthly GB-seconds also pass the first price tier, so Express would be cheaper still.

**Why both workflows are still Standard:**

- **Exactly-once step execution.** Standard runs each state exactly once unless a Retry says otherwise. Express (asynchronous) is **at-least-once**, so a whole execution, payment included, can run twice. Our payment and stock writes are idempotent, so that would be survivable. But for a workflow that moves money, exactly-once orchestration is the stronger guarantee.
- **Audit and operations.** Standard keeps the full, visual execution history for 90 days. That history is what proves which step failed and why ([evidence](docs/evidence/)). It enables _redrive_ of a failed execution (decision 9), and the execution ARN stored on each order points straight to it. Express only writes to CloudWatch Logs, and has no redrive.
- **Duration.** Express executions stop after 5 minutes. Our retry backoffs are short, but a real payment provider or a manual approval step could need longer; Standard allows up to 1 year.
- **Volume.** At assignment scale (tens of orders), Standard costs a few cents and the free tier covers 4,000 transitions a month.

**What we would change at 100,000 orders an hour:**

- Keep a **Standard parent** for the steps with side effects: register, payment, finalize, refund.
- Move the stateless, read-only part (load, validate, the Parallel/Map checks and calculate total) into an **Express child workflow**, started synchronously with `states:startExecution.sync:2`. Those 10–11 of our 16–17 transitions would then be billed at Express prices, and the parent would drop to about 7 transitions per order (≈ $17.50 / hour). The checks would then run before the idempotency gate, which is harmless because they only read.
- Alternatively, if every task is idempotent, which ours are (decisions 8, 11 and 12), switch to Express entirely, behind an SQS buffer ([Q4](#q4-100000-order-files-in-one-hour)).

### Q2. RDS vs. DynamoDB under rising Lambda concurrency

- **Connections vs. HTTP.** Every concurrent Lambda execution environment is a separate process. With RDS, each would open its own database connection. 500 concurrent functions means 500 connections, and a small PostgreSQL instance allows only on the order of a hundred. Opening a connection (TLS handshake and authentication) also adds latency to every cold start, and the functions would have to run in a VPC. DynamoDB has no connections: every call is a signed HTTPS request, so going from 10 to 1,000 concurrent functions changes nothing on the database side.
- **RDS Proxy** would be required with RDS. It pools and multiplexes connections in front of the instance, but it is billed per vCPU-hour, needs a VPC and Secrets Manager, and the instance itself still caps throughput. With DynamoDB on-demand, capacity follows the request rate.
- **Guarantees we rely on**, each of them a single DynamoDB request:
  - `attribute_not_exists(orderId)` in _Register Order_: exactly one registration per `orderId`.
  - `payment.status = :pending` in _Process Payment_: at most one charge, even across Lambda retries.
  - `TransactWriteItems` in _Finalize Order_: order `PAID → CONFIRMED`, stock `availableQuantity >= :qty`, and the `ITEM#` rows, all or nothing.
  - `status <> CONFIRMED` in _Record Rejection_: a confirmed order can never be overwritten by a late rejection.

  In PostgreSQL the same guarantees would need `INSERT … ON CONFLICT DO NOTHING`, `UPDATE … WHERE stock >= $1` inside a transaction, and row locks. That works, but every one of those statements holds a connection, which is exactly the scarce resource.

- **Hot-key risk.** A best-selling product is a single item, so it lives in a single partition. A partition serves at most 1,000 write units per second, and a transactional write costs 2 write units per item (prepare and commit). That caps the stock updates of one product at **≈ 500 confirmations per second**, whatever the table's total capacity. Long before that, concurrent transactions on the same item start to conflict (`TransactionCanceledException` with reason `TransactionConflict`). Our _Finalize Order_ retries it with jitter (`TransactionConflictError`, 3 retries) and only then refunds and rejects (`TRANSACTION_CONFLICT`). Further mitigations:
  - Split a hot product's stock over N counter items (`P100#0` … `P100#9`) and decrement a random one.
  - Serialize each product's orders through a queue (SQS FIFO with the `productId` as message group).

  RDS has the same problem in another form: one hot row, row-lock waits.

- **Where RDS would be better:** ad-hoc reporting and joins. Our report needs a purpose-built sparse index. In SQL it would be a `GROUP BY`.

### Q3. What runs in parallel and what must be sequential

| Step (state names)                                    | Runs         | Why                                                                                                                                                                                         |
| ----------------------------------------------------- | ------------ | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| _Load Order_ → _Validate Order_                       | sequential   | Validation needs the parsed file.                                                                                                                                                           |
| _Validate Order_ → _Register Order_                   | sequential   | Only a valid `orderId` may be registered; an invalid file is stored under `INVALID#` instead.                                                                                               |
| _Register Order_ → everything else                    | sequential   | The idempotency gate must come **before any side effect and any check**: a duplicate must not even be priced.                                                                               |
| _Check Customer_ ‖ _Check Items_ (**Parallel**)       | **parallel** | Both only read (Customers vs. Products), are independent of each other, and both results are needed before one decision (_All Checks Passed?_). Running them together saves one round trip. |
| _Check Item Availability_ per line (**Map**, max 10)  | **parallel** | Lines are independent reads; `MaxConcurrency: 10` keeps a 49-line order from bursting 49 Lambda invocations at once.                                                                        |
| _All Checks Passed?_ → _Calculate Total_              | sequential   | The total uses the prices snapshotted by the Map, and there is nothing to price for a rejected order.                                                                                       |
| _Calculate Total_ → _Process Payment_                 | sequential   | Payment needs the amount, and must never happen for an order that failed a check.                                                                                                           |
| _Process Payment_ → _Finalize Order_                  | sequential   | Stock is only deducted for a paid order (decision 6); the transaction's `status = PAID` condition enforces this order even under retries.                                                   |
| _Finalize Order_ → _Send Notification_                | sequential   | The customer is only told about a confirmed order; keeping notification as its own later state guarantees that a notification retry can never repeat the payment.                           |
| _Refund Payment_ → _Reject Order_                     | sequential   | The order is only marked rejected once the money is back.                                                                                                                                   |
| Report: _Build Report_ → _Has Orders?_ → _Put Report_ | sequential   | Data dependency: the report must exist before it is written.                                                                                                                                |

**Could run in parallel but deliberately does not:**

- _Send Notification_ could be fire-and-forget (an EventBridge event or an SNS topic) instead of a step in the workflow.
- Payment could run in parallel with the stock reservation, if stock were reserved before payment (decision 6).

Both would shorten the path, at the cost of more states to compensate.

### Q4. 100,000 order files in one hour

100,000 files an hour is **27.8 files per second** on average. Bulk uploads arrive in bursts, though. Here is what each order needs and what this account allows (measured in eu-north-1):

| Resource                                | Need at 27.8 orders/s                                                                                                   | Limit (this account, eu-north-1)                                                                                                                                    | Verdict                                                                                                                                                                                                                       |
| --------------------------------------- | ----------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Lambda concurrency                      | ≈ 40 concurrent (27.8/s × 1.43 s of Lambda time per order, measured on T05); more with cold starts (T01: 7.8 s → ≈ 220) | **10** concurrent executions (`get-account-settings`; a new account's limit, the documented default is 1,000), and at most 10 × concurrency = **100 invocations/s** | **First bottleneck.** We need ≈ 280 invocations/s (10 per order). Throttles surface as `Lambda.TooManyRequestsException`; our 3 retries with jitter cannot absorb a sustained overload, so orders end in _Processing Failed_. |
| Step Functions `StartExecution`         | 27.8 starts/s                                                                                                           | bucket 800, refill **150/s** (eu-north-1 is not in the higher-quota group of us-east-1/us-west-2/eu-west-1)                                                         | Fine on average; a burst faster than 150/s empties the bucket and EventBridge has to retry.                                                                                                                                   |
| Step Functions state transitions        | 27.8 × 16–18 ≈ **445–500/s**                                                                                            | bucket 800, refill **800/s**                                                                                                                                        | 56–63 % of the quota at steady state; any burst above ≈ 47 orders/s is throttled.                                                                                                                                             |
| DynamoDB Products item of a best-seller | ≤ 27.8 transactional updates/s = ≤ 56 WCU/s, plus 27.8 strongly consistent reads/s                                      | 1,000 WCU / 3,000 RCU per partition (one item = one partition)                                                                                                      | Capacity is fine; **transaction conflicts** between near-simultaneous orders are the real risk (retried with jitter, see Q2).                                                                                                 |
| DynamoDB Orders GSI `ByProcessedDate`   | every write to a finished `META` lands in **one GSI partition per day** (`processedDate`), ≈ 30–60 writes/s             | 1,000 WCU/s per partition                                                                                                                                           | Fine at this rate; the first thing to shard (e.g. `processedDate#<0-9>`) at ~10×, since a throttled GSI also throttles the base table.                                                                                        |
| S3 and EventBridge                      | 27.8 PUTs/s and events/s                                                                                                | 3,500 PUT/s per prefix; EventBridge scales automatically                                                                                                            | Not a bottleneck.                                                                                                                                                                                                             |

Today the chain is **push-based**. Every upload immediately becomes an execution, and the main protection against overload is retries. The rule's target has an explicit RetryPolicy (20 retries within 1 hour) and an SQS dead-letter queue, so an event whose retries run out is kept for 14 days instead of being lost. Someone still has to notice it and send it again, though.

**How SQS improves this.** Change the rule's target from the state machine to an SQS queue, and start executions at a controlled rate:

1. **EventBridge rule → SQS queue** (with its own **DLQ**, for example `maxReceiveCount: 5`; the rule's dead-letter queue is a first step in this direction). The queue absorbs any burst: 100,000 messages are nothing for SQS, and a message waits up to 14 days instead of being dropped.
2. **A controlled consumer** that calls `StartExecution`. Two options:
   - an **EventBridge Pipe** (source SQS, batches of up to 10; target the state machine, asynchronous for Standard);
   - a small Lambda function with an SQS event source mapping whose **maximum concurrency** caps how many starts run at once.

   Either way, the start rate is set to fit the quotas above (for example ≤ 40 orders/s ≈ 700 transitions/s), instead of being whatever the uploaders send.

3. **Backpressure becomes visible and safe.** When downstream is slow, messages wait in the queue instead of failing. `ApproximateAgeOfOldestMessage` and the queue depth become the alarm and scaling signal, and poison messages end up in the DLQ for inspection instead of in _Processing Failed_.
4. **Same semantics.** SQS is at-least-once too, but the idempotency gate already turns a redelivery into a harmless duplicate (decision 11).

Together with quota increases (Lambda concurrency to at least 1,000, state transitions), and with the Express child workflow from Q1 that removes most transitions from the Standard quota, this handles 100,000 files an hour with room for bursts.

### Q5. The last unit, and "payment succeeded but the next step failed"

**Two customers, one unit left.** The Map stock check is only a read. The real guard is the condition `availableQuantity >= :qty` inside _Finalize Order_'s transaction, which DynamoDB evaluates atomically. Test **E03** uploaded ORD-1301 and ORD-1302 for the only P300 at the same time ([results](docs/test-results.md)):

- Both orders passed the stock check, and both were charged.
- ORD-1302's transaction committed first: `CONFIRMED`, P300 went from 1 to 0 ([screenshot 10](docs/evidence/10-e03-winner-graph.png)).
- ORD-1301's transaction failed its condition. _Finalize Order_ turned that into `InventoryConflictError`, the Catch ran _Refund Payment_ (payment **`REFUNDED`**), and _Reject Order_ stored `REJECTED` / `OUT_OF_STOCK_AT_COMMIT` ([screenshot 09](docs/evidence/09-e03-refund-path-graph.png)).
- Stock never went below zero, and only the winner's money was kept.

With slightly different timing, the loser is rejected earlier, at the check (`OUT_OF_STOCK`), and never charged. The test accepts both outcomes.

**Payment succeeded, then a later step failed:**

| What failed                                       | What happens                                                                                                                                                                                       | Evidence                                                                                                    |
| ------------------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ----------------------------------------------------------------------------------------------------------- |
| Stock at commit (business conflict)               | Saga compensation: _Refund Payment_ → _Reject Order_. The payment record shows `REFUNDED`.                                                                                                         | E03 (above)                                                                                                 |
| Transaction conflict at commit (concurrent write) | Retried 3 times with jitter (nothing was written). If it persists: _Refund Payment_ → _Reject Order_ with `TRANSACTION_CONFLICT`.                                                                  | Unit and path tests (`tests/functions/finalize-order.test.ts`, `tests/state-machine.test.ts`).              |
| Notification                                      | 2 retries (3 attempts), then _Mark Notification Failed_; the order stays `CONFIRMED`, the payment is **not** repeated.                                                                             | **E01**: Send Notification ran 3 times, payment `SUCCEEDED` after 1 attempt, `notificationStatus = FAILED`. |
| A transient error inside the payment step itself  | Retried; the conditional `payment.status = PENDING` write makes the retry safe, and a retry after a success returns the stored result instead of charging again.                                   | **T06**: Process Payment scheduled twice, `payment.attempts = 2`, charged once, `CONFIRMED`.                |
| A transient Lambda error in _Finalize Order_      | Retried; the step is idempotent (an already `CONFIRMED` order returns success).                                                                                                                    | Unit tests (`tests/functions/finalize-order.test.ts`).                                                      |
| Anything unexpected                               | _Processing Failed_ (Fail); the order stays `PAID` (charged, not confirmed, no stock taken). It is found through the stored execution ARN and resolved with a Step Functions _redrive_ or by hand. | Decision 9; [Known limitations](#known-limitations).                                                        |

In production we would add two things:

- A stock **reservation** before payment, so that a last-unit loser is never charged.
- An alarm on `ExecutionsFailed`, plus a reconciliation job that refunds orders stuck in `PAID` after a time limit.

## Known limitations

- **Simulated payment and notification.** No real provider is called. The outcome is decided by [`src/domain/payment-simulation.ts`](src/domain/payment-simulation.ts) and by the optional `simulation` block in a test order.
- **Single currency, no tax.** All amounts are USD cents (decision 5).
- **Redelivery counted as a duplicate.** S3 and EventBridge deliver events at least once. A rare redelivery of the same upload is caught by the idempotency gate (no double charge, no double stock decrement), but it is counted in the report's `duplicatesIgnored` like a real customer resubmission.
- **URL-encoded keys.** _Load Order_ uses the object key exactly as it arrives in the S3 event and does not URL-decode it. File names with spaces or special characters, which S3 events may deliver encoded, are therefore not supported. All sample files use plain names such as `T01-valid.json`.
- **Orders left in an intermediate status after _Processing Failed_.** An unexpected error is not a business outcome, so nothing is compensated automatically. A registered order keeps the status it had reached:
  - `PROCESSING`: payment not attempted.
  - `PAYMENT_PENDING`: nothing charged.
  - `PAID`: charged but not confirmed, no stock taken.
  - `REFUNDED`: refunded, rejection not written.

  The execution ARN is stored on the order to find the failed step. A transient failure can be resumed with a Step Functions _redrive_ of that execution; otherwise the order is resolved by hand. Re-uploading the same file does not help: the idempotency gate ignores it as a duplicate.

- **Transaction conflicts covered by tests only.** The `TransactionConflict` retry and compensation path (decision 9) is covered by unit and path tests. The live run never produced one: E03's race surfaced as a failed stock condition, because one transaction had already committed.
- **Dead-lettered events are not resent automatically.** An order event that lands in the rule's dead-letter queue waits there for an operator, and there is no alarm on the queue depth yet.
- **Account limits.** The development account has a Lambda concurrency limit of 10. That is plenty for the demo, but it is far from 100,000 orders an hour (Q4).
- **Lambda log groups have no retention setting** and are not part of the stack: they never expire and survive `sam delete` (only the state machine log groups have 14-day retention).
- **No resend of failed notifications.** `notificationStatus = FAILED` is recorded, but no job retries it later.
- **Deploy sessions.** `aws login` credentials are short-lived. A deploy started from a stale session fails at CreateChangeSet with `S3 error: Access Denied`; log in again (see Troubleshooting).
- **Builds before this version re-uploaded every function.** Earlier source maps contained SAM's random temporary build directory (and with it the local user path). As a result, every build produced different bundles, and every `sam deploy` updated all 12 functions, with the local path appearing in stack traces. `scripts/fix-sourcemaps.ts`, which runs as part of `npm run build`, now makes the paths project-relative. Two consecutive builds were verified to be byte-identical (bundles, maps, and SAM's checksums and zips). The fixed maps were deployed on 2026-12-26, so the deployed functions no longer contain the local path, and an unchanged function is no longer re-uploaded on the next deploy.

Originally built as Assignment 3 for SE 4458 at Yaşar University.
