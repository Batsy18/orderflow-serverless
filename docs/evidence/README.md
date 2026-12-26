# Evidence screenshots

Screenshots from the AWS console for the live run documented in [../test-results.md](../test-results.md). Save each one in this folder under the file name given.

**Before you save a screenshot, mask the AWS account ID.** It appears in every ARN (state machine, execution, role, log group links), in the account menu at the top right, and in some page headers. Crop or blur it. Bucket and table names may stay visible.

Execution names come from the results table. In the Step Functions console, open the state machine `OrderProcessingStateMachine-…` (or `DailyReportStateMachine-…`), then search for the execution name.

## Order workflow (Step Functions)

| File                                   | Scenario / execution                   | Console view                                                           | What it must show                                                                                          |
| -------------------------------------- | -------------------------------------- | ---------------------------------------------------------------------- | ---------------------------------------------------------------------------------------------------------- |
| `01-t01-success-graph.png`             | T01, `971868b0-…_36aa37e0-…`           | Execution → **Graph view**                                             | Every state green from _Load Order_ to _Order Confirmed_, including the Parallel and Map states            |
| `02-t05-map-iterations.png`            | T05, `a019efb9-…_070e9fa9-…`           | Graph view → click _Check Items_ → **Map iterations** (or the Map run) | 3 iterations of _Check Item Availability_, one per order line                                              |
| `03-t04-rejected-graph.png`            | T04, `bc734090-…_6262dd3c-…`           | Graph view                                                             | _All Checks Passed?_ → _Reject Order_ → _Order Rejected_ (a business rejection ends in Succeed)            |
| `04-e02-invalid-file-graph.png`        | E02, `ac722c30-…_dd8c628f-…`           | Graph view → click _Load Order_                                        | The Catch path: _Load Order_ → _Record Invalid Order_ → _Order Rejected_, with the `InvalidOrderFileError` |
| `05-t06-payment-retry-events.png`      | T06, `5261a617-…_0a25c27d-…`           | Execution → **Events** (table view), filter on "Process Payment"       | `TaskFailed` with `TemporaryPaymentError`, then a second `TaskScheduled` and `TaskSucceeded`: the Retry    |
| `06-t07-permanent-failure-graph.png`   | T07, `ca4d6f61-…_81460a65-…`           | Graph view → click _Process Payment_                                   | Caught `PermanentPaymentError` (no retry) → _Reject Order_                                                 |
| `07-t08-duplicate-graph.png`           | T08, `852274b2-…_8a64d4bf-…`           | Graph view                                                             | _Is Duplicate?_ → _Duplicate Ignored_; no payment state ran                                                |
| `08-e01-notification-failed-graph.png` | E01, `2ee23f92-…_8ec6cb10-…`           | Graph view                                                             | _Send Notification_ failed → _Mark Notification Failed_ (direct DynamoDB) → _Order Confirmed_              |
| `09-e03-refund-path-graph.png`         | E03, ORD-1301: `a0288ebd-…_c53ef196-…` | Graph view                                                             | _Finalize Order_ caught `InventoryConflictError` → _Refund Payment_ → _Reject Order_ (saga compensation)   |
| `10-e03-winner-graph.png`              | E03, ORD-1302: `23979138-…_5610a35a-…` | Graph view                                                             | The other order of the race: confirmed                                                                     |

## Logs and data

| File                           | Console page                                                                                                     | What it must show                                                                                                                               |
| ------------------------------ | ---------------------------------------------------------------------------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------- |
| `11-logs-insights-orderid.png` | CloudWatch → **Logs Insights**; select all `/aws/lambda/orderflow-dev-*` log groups; time range covering the run | The query below for `ORD-1006`: one line per Lambda in order, with two _Payment attempt_ lines (the retry)                                      |
| `12-dynamodb-orders.png`       | DynamoDB → Tables → Orders table → **Explore table items**, query partition `ORD-1001`                           | `META` (CONFIRMED, total 48600), `ITEM#P100` (unitPriceAtPurchase 12000, after the T10 price change), `ITEM#P200`, and the `DUP#…` row from T08 |
| `13-dynamodb-invalid.png`      | Same table, scan with filter `orderId` begins with `INVALID#`                                                    | `INVALID#T02-invalid.json` and `INVALID#E02-broken-json.json` with their rejection details                                                      |
| `14-dynamodb-products.png`     | Products table → Explore table items                                                                             | Stock after the run (P100 43, P200 18, P300 0, P400 8) and P100 back at 12000                                                                   |
| `15-s3-incoming.png`           | S3 → data bucket → `orders/incoming/`                                                                            | The uploaded scenario files                                                                                                                     |

Logs Insights query (change the orderId as needed). `@log` contains the account ID (`<account>:/aws/lambda/…`), so the query parses only the function name out of it and never displays `@log` itself:

```
parse @log "*/aws/lambda/orderflow-dev-*Function-*" as acct, fn, suffix
| filter orderId = "ORD-1006"
| sort @timestamp asc
| display @timestamp, fn, level, message, orderId
```

Set the time range in the console's **local time** zone (the default), or switch it to UTC and use **15:30–16:30 UTC on 2026-12-14** for the documented run (it ran 15:42–15:44 UTC).

The order workflow's own execution log (every state with input and output) is in `/aws/vendedlogs/states/orderflow-dev-order-processing`; search it with `filter @message like "ORD-1006"`.

## Scheduled reporting (T11)

| File                            | Console page                                              | What it must show                                                                                                                            |
| ------------------------------- | --------------------------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------- |
| `16-report-executions.png`      | Step Functions → `DailyReportStateMachine-…` → Executions | The scheduled executions listed in the T11 section of the results, all Succeeded, about 5 minutes apart                                      |
| `17-report-execution-input.png` | One scheduled execution → **Execution input and output**  | Input `{"windowMinutes": 5, "scheduledTime": "…"}`: `scheduledTime` is filled in by EventBridge Scheduler (proof it was not started by hand) |
| `18-s3-reports.png`             | S3 → data bucket → `reports/2026-12-14/`                  | The report objects written by the scheduled runs                                                                                             |
| `19-report-object.png`          | Open the report with orders (window containing the run)   | The JSON: totalProcessed, confirmed, rejected, rejectionsByReason, duplicatesIgnored, totalRevenue, generatedAt                              |
| `20-scheduler-disabled.png`     | **EventBridge → Scheduler → Schedules**                   | `orderflow-dev-report` with status **Disabled** (taken at the very end)                                                                      |

Optional: `21-eventbridge-rule.png` (EventBridge → Rules → the order rule's event pattern with the `orders/incoming/*.json` filter).
