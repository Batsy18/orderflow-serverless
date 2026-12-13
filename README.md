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
