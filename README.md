# orderflow-serverless

Event-driven serverless order processing on AWS — Step Functions orchestration (Parallel, Map, Retry/Catch, saga compensation), idempotent DynamoDB transactions, S3 + EventBridge triggers and scheduled reporting, deployed with AWS SAM.

> **Work in progress.** The architecture, deployment guide and test results will be documented here.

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

`ORDER_META` and `ORDER_ITEM` are two item types in the same **Orders** table.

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

**Why this cannot recurse:** the report workflow writes its output to `reports/` in the same bucket. Those uploads are also `Object Created` events, but their keys never match `orders/incoming/*.json`, so a report can never start an order execution. Without the prefix filter, every report would trigger the order workflow, which in turn could be followed by another report. Files under `orders/incoming/` that are not `.json` are ignored too.

### Order workflow (`statemachines/order-processing.asl.json`)

A **Standard** workflow (exactly-once steps, full visual history; see the design decisions) written in ASL with **JSONata** as the query language. Function ARNs and the table name are injected by SAM through `DefinitionSubstitutions`, so the file contains no account-specific values.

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
    Notify -. "NotificationError: retry once" .-> Notify
    Notify -->|NotificationError| MarkFail[Mark Notification Failed<br/>direct DynamoDB updateItem]
    Notify --> OK([Order Confirmed])
    MarkFail --> OK
    RecInvalid --> Rej([Order Rejected])
    Reject --> Rej
    Load & Validate & Register & Par & Calc & Pay & Fin & Refund & Notify & MarkFail & RecInvalid & Reject -.->|unexpected error| Failed[[Processing Failed]]
```

| State                                                | Type                                   | What it does                                                                                                                                                                                            |
| ---------------------------------------------------- | -------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Load Order                                           | Task (Lambda)                          | Reads the file from S3 and parses it. A broken, non-object or too-large file throws `InvalidOrderFileError`, which a **Catch** routes to _Record Invalid Order_.                                        |
| Validate Order                                       | Task (Lambda)                          | Pure validation; returns `{ valid, errors, order }`.                                                                                                                                                    |
| Is Order Valid?                                      | **Choice**                             | Valid → register; otherwise the errors become the rejection details.                                                                                                                                    |
| Register Order                                       | Task (Lambda)                          | Conditional put of the order header (idempotency gate); stores the execution ARN on the order.                                                                                                          |
| Is Duplicate?                                        | **Choice**                             | A known `orderId` ends in _Duplicate Ignored_: no payment, no stock change.                                                                                                                             |
| Check Customer And Stock                             | **Parallel**                           | Two independent branches at the same time: the **Map** _Check Items_ (one _Check Item Availability_ per order line, at most 10 concurrently, each snapshotting the current price) and _Check Customer_. |
| All Checks Passed?                                   | **Choice**                             | All good → pricing. Otherwise the first matching reason wins: `UNKNOWN_CUSTOMER`, `CUSTOMER_BLOCKED`, `UNKNOWN_PRODUCT`, `OUT_OF_STOCK`.                                                                |
| Calculate Total                                      | Task (Lambda)                          | Subtotal, 10% discount above $500, +$15 express.                                                                                                                                                        |
| Process Payment                                      | Task (Lambda)                          | **Retry** on `TemporaryPaymentError` (2 s, ×2 backoff, 3 attempts). **Catch** on `PermanentPaymentError`, `PaymentAlreadyFinalizedError` or exhausted retries → `PAYMENT_FAILED`.                       |
| Finalize Order                                       | Task (Lambda)                          | One DynamoDB transaction: stock decrement, order lines, `CONFIRMED`. **Catch** `InventoryConflictError` → _Refund Payment_ (saga compensation) → `OUT_OF_STOCK_AT_COMMIT`.                              |
| Send Notification                                    | Task (Lambda)                          | **Retry** once on `NotificationError`, then **Catch** → _Mark Notification Failed_. The order stays confirmed and payment is never repeated.                                                            |
| Mark Notification Failed                             | Task (**direct DynamoDB** integration) | `notificationStatus = FAILED`, without a Lambda.                                                                                                                                                        |
| Record Invalid Order / Reject Order                  | Task (Lambda)                          | Store the rejection as a final state with its reason.                                                                                                                                                   |
| Order Confirmed / Order Rejected / Duplicate Ignored | **Succeed**                            | Business outcomes. A rejection is a correct result, not a system error.                                                                                                                                 |
| Processing Failed                                    | **Fail**                               | Any unexpected error (every task has a `States.ALL` catch). Shown red in the console.                                                                                                                   |

Every Lambda task also retries the transient Lambda service errors (`Lambda.ServiceException`, `Lambda.TooManyRequestsException`, ...). The workflow logs every step, with its input and output, to a dedicated CloudWatch log group (14-day retention) and is traced with X-Ray.

In JSONata mode a field whose expression returns nothing (for example `$order.simulation` on an order without a `simulation` block) fails the state with `States.QueryEvaluationError` instead of being left out. Payloads that carry optional values are therefore built as a single JSONata object expression, which drops undefined keys. `tests/state-machine.test.ts` walks every path through the workflow with stubbed task results and fails on any expression that returns nothing.

## Known limitations

- **URL-encoded keys:** _Load Order_ uses the object key exactly as it arrives in the S3 event and does not URL-decode it, so file names with spaces or special characters (which S3 events may deliver encoded) are not supported. All sample files use plain names such as `T01-valid.json`.
- **At-least-once delivery:** S3 and EventBridge deliver events at least once. A rare redelivery of the same upload is caught by the idempotency gate as a duplicate (no double charge, no double stock decrement), but it is counted in the report's `duplicatesIgnored` like a real customer resubmission.
- **Orders left in `PROCESSING`:** _Processing Failed_ means an unexpected error, not a business outcome, so nothing is compensated automatically. A registered order keeps `status = PROCESSING`, and its `payment.status` shows how far it got (`PENDING`: nothing was charged; `SUCCEEDED`: charged but not confirmed, no stock taken). The execution ARN is stored on the order to find the failed step. A transient failure can be resumed with a Step Functions _redrive_ of that execution; otherwise the order is resolved by hand. Re-uploading the same file does not help: the idempotency gate ignores it as a duplicate.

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

After the stack is deployed (profile selected with `AWS_PROFILE`):

```sh
npm run seed                              # insert the sample customers and products (skips existing items)
npm run seed -- --reset                   # restore the sample data (stock and prices)
npm run change-price -- P100 15000        # set a product's price, in cents
```

The SAM CLI collects telemetry by default. To turn it off, set `SAM_CLI_TELEMETRY=0` in your shell before running `sam` commands (PowerShell: `$env:SAM_CLI_TELEMETRY = "0"`).

Originally built as Assignment 3 for SE 4458 at Yaşar University.
