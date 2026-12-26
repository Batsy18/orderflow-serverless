import type { OrderItem, OrderMeta } from '../../src/lib/types';

// Pure part of the live scenario runner (scripts/run-scenarios.ts): what each scenario expects,
// how an observation is judged, and how the results are written to docs/test-results.md.
// Everything here is unit-tested; the runner only gathers observations from AWS.

export type Stock = Record<string, number>;

/** What the runner saw for one uploaded order file. */
export interface Observation {
  file: string;
  executionName: string;
  /** Step Functions status: SUCCEEDED, FAILED, TIMED_OUT, ABORTED. */
  executionStatus: string;
  /** The order record (META, or the INVALID# record) before the upload, if it existed. */
  metaBefore?: OrderMeta;
  /** The same record after the execution finished. */
  meta?: OrderMeta;
  items: OrderItem[];
  dupRowsBefore: number;
  dupRowsAfter: number;
  stockBefore: Stock;
  stockAfter: Stock;
  /** How many times the Process Payment task was scheduled (from the execution history). */
  paymentTaskAttempts?: number;
}

export interface Check {
  label: string;
  expected: unknown;
  actual: unknown;
}

export interface ScenarioResult {
  id: string;
  title: string;
  files: string[];
  expected: string;
  actual: string;
  pass: boolean;
  executions: string[];
  note: string;
  /** Checks that did not hold, as "label: expected X, got Y". */
  failedChecks: string[];
  /** Raw observations (without execution ARNs), so the table can be re-rendered later. */
  observations?: Observation[];
}

export interface FileScenario {
  id: string;
  title: string;
  file: string;
  /** Partition key of the record the file produces: the orderId, or INVALID#<file>. */
  recordId: string;
  /** Products whose stock is read before and after. */
  products: string[];
  expected: string;
  checks: (o: Observation) => Check[];
  note: (o: Observation) => string;
}

// ---------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------

/** JSON with object keys sorted, so two reads of the same item compare equal. */
export function stableJson(value: unknown): string {
  return JSON.stringify(value, (_key, v: unknown) =>
    v !== null && typeof v === 'object' && !Array.isArray(v)
      ? Object.fromEntries(Object.entries(v).sort(([a], [b]) => a.localeCompare(b)))
      : v,
  );
}

export const stockDelta = (before: Stock, after: Stock): Stock =>
  Object.fromEntries(
    Object.keys(before).map((id) => [id, (after[id] ?? NaN) - (before[id] ?? NaN)]),
  );

/** "P100 -2, P200 -1", or "no change". */
export function formatDelta(delta: Stock): string {
  const changed = Object.entries(delta).filter(([, d]) => d !== 0);
  if (changed.length === 0) return 'no change';
  return changed.map(([id, d]) => `${id} ${d > 0 ? '+' : ''}${d}`).join(', ');
}

const expectDelta = (o: Observation, expected: Stock): Check => ({
  label: 'stock delta',
  expected: formatDelta(expected),
  actual: formatDelta(stockDelta(o.stockBefore, o.stockAfter)),
});

const executionSucceeded = (o: Observation): Check => ({
  label: 'execution',
  expected: 'SUCCEEDED',
  actual: o.executionStatus,
});

/** status + reason checks; reason undefined means "no rejection reason". */
const statusIs = (o: Observation, status: string, reason?: string): Check[] => [
  executionSucceeded(o),
  { label: 'status', expected: status, actual: o.meta?.status },
  { label: 'reason', expected: reason, actual: o.meta?.rejectionReason },
];

const totals = (
  o: Observation,
  t: { subtotal: number; discount: number; deliveryCharge: number; totalAmount: number },
): Check[] => [
  { label: 'subtotal', expected: t.subtotal, actual: o.meta?.subtotal },
  { label: 'discount', expected: t.discount, actual: o.meta?.discount },
  { label: 'deliveryCharge', expected: t.deliveryCharge, actual: o.meta?.deliveryCharge },
  { label: 'totalAmount', expected: t.totalAmount, actual: o.meta?.totalAmount },
];

const payment = (o: Observation, status: string, attempts: number): Check[] => [
  { label: 'payment.status', expected: status, actual: o.meta?.payment?.status },
  { label: 'payment.attempts', expected: attempts, actual: o.meta?.payment?.attempts },
];

const itemPrices = (o: Observation, expected: Record<string, number>): Check => ({
  label: 'ITEM# unitPriceAtPurchase',
  expected: Object.entries(expected)
    .map(([id, p]) => `${id}=${p}`)
    .sort()
    .join(' '),
  actual: o.items
    .map((i) => `${i.productId}=${i.unitPriceAtPurchase}`)
    .sort()
    .join(' '),
});

/** One-line summary of what happened, for the "Actual" column. */
export function describeActual(o: Observation): string {
  const m = o.meta;
  if (!m) return `no record (execution ${o.executionStatus})`;
  const newDuplicates = o.dupRowsAfter - o.dupRowsBefore;
  const parts = [m.rejectionReason ? `${m.status} / ${m.rejectionReason}` : m.status];
  // A duplicate leaves the existing order as it was: say so, then show that order.
  if (newDuplicates > 0) {
    parts[0] = `DUPLICATE_IGNORED (+${newDuplicates} DUP# row); existing ${m.orderId} unchanged: ${parts[0]}`;
  }
  if (m.totalAmount !== undefined) parts.push(`total ${m.totalAmount}`);
  if (m.payment && m.payment.attempts > 0) {
    parts.push(`payment ${m.payment.status} (${m.payment.attempts} attempt(s))`);
  }
  if (m.notificationStatus) parts.push(`notification ${m.notificationStatus}`);
  if (o.items.length > 0) parts.push(`${o.items.length} ITEM# row(s)`);
  parts.push(`stock ${formatDelta(stockDelta(o.stockBefore, o.stockAfter))}`);
  return parts.join('; ');
}

const failed = (checks: Check[]) =>
  checks
    .filter((c) => JSON.stringify(c.expected) !== JSON.stringify(c.actual))
    .map(
      (c) => `${c.label}: expected ${JSON.stringify(c.expected)}, got ${JSON.stringify(c.actual)}`,
    );

export function judge(scenario: FileScenario, o: Observation): ScenarioResult {
  const failedChecks = failed(scenario.checks(o));
  return {
    id: scenario.id,
    title: scenario.title,
    files: [scenario.file],
    expected: scenario.expected,
    actual: describeActual(o),
    pass: failedChecks.length === 0,
    executions: [o.executionName],
    note: scenario.note(o),
    failedChecks,
    observations: [withoutArns(o)],
  };
}

/** Drops executionArn (it contains the AWS account ID) before an observation is saved. */
export function withoutArns(o: Observation): Observation {
  const strip = (m?: OrderMeta): OrderMeta | undefined => {
    if (!m) return m;
    const copy = { ...m };
    delete copy.executionArn;
    return copy;
  };
  return { ...o, metaBefore: strip(o.metaBefore), meta: strip(o.meta) };
}

/**
 * Recomputes a result's "Actual" text for --render-only. With saved observations it is derived
 * from them. Results saved before observations were stored (the run of 2026-12-14) only have the
 * old text; for a passing T08 the checks "new DUP# rows = 1" and "META unchanged" held, so the
 * duplicate prefix describeActual now adds is added from that evidence.
 */
export function refreshActual(r: ScenarioResult): ScenarioResult {
  const single = r.observations?.length === 1 ? r.observations[0] : undefined;
  if (single && FILE_SCENARIOS.some((s) => s.id === r.id)) {
    return { ...r, actual: describeActual(single) };
  }
  if (r.id === 'T08' && r.pass && !r.actual.startsWith('DUPLICATE_IGNORED')) {
    return {
      ...r,
      actual: `DUPLICATE_IGNORED (+1 DUP# row); existing ORD-1001 unchanged: ${r.actual}`,
    };
  }
  return r;
}

// ---------------------------------------------------------------------------
// The scenarios, in run order (T08 and T10 need T01 first).
// ---------------------------------------------------------------------------

export const FILE_SCENARIOS: FileScenario[] = [
  {
    id: 'T01',
    title: 'Valid order',
    file: 'T01-valid.json',
    recordId: 'ORD-1001',
    products: ['P100', 'P200'],
    expected:
      'CONFIRMED; subtotal 54000, discount 5400, total 48600; 2 ITEM# rows; stock P100 -2, P200 -1',
    checks: (o) => [
      ...statusIs(o, 'CONFIRMED'),
      ...totals(o, { subtotal: 54000, discount: 5400, deliveryCharge: 0, totalAmount: 48600 }),
      ...payment(o, 'SUCCEEDED', 1),
      { label: 'notificationStatus', expected: 'SENT', actual: o.meta?.notificationStatus },
      itemPrices(o, { P100: 12000, P200: 30000 }),
      expectDelta(o, { P100: -2, P200: -1 }),
    ],
    note: () => 'Order and its 2 lines are stored; the stock is taken in the same transaction.',
  },
  {
    id: 'T02',
    title: 'Invalid order',
    file: 'T02-invalid.json',
    recordId: 'INVALID#T02-invalid.json',
    products: ['P100', 'P200'],
    expected: 'REJECTED / INVALID, stored under INVALID#T02-invalid.json; no stock change',
    checks: (o) => [
      ...statusIs(o, 'REJECTED', 'INVALID'),
      { label: 'submittedOrderId', expected: 'ORD-1002', actual: o.meta?.submittedOrderId },
      expectDelta(o, { P100: 0, P200: 0 }),
    ],
    note: (o) => `Validation errors: ${(o.meta?.rejectionDetails ?? []).join('; ')}`,
  },
  {
    id: 'T03',
    title: 'Insufficient stock',
    file: 'T03-insufficient-stock.json',
    recordId: 'ORD-1003',
    products: ['P300'],
    expected: 'REJECTED / OUT_OF_STOCK; payment never attempted; no stock change',
    checks: (o) => [
      ...statusIs(o, 'REJECTED', 'OUT_OF_STOCK'),
      ...payment(o, 'PENDING', 0),
      expectDelta(o, { P300: 0 }),
    ],
    note: () => 'P300 x2 requested, 1 in stock: rejected at the Map stock check, before payment.',
  },
  {
    id: 'T04',
    title: 'Blocked customer',
    file: 'T04-blocked-customer.json',
    recordId: 'ORD-1004',
    products: ['P100'],
    expected: 'REJECTED / CUSTOMER_BLOCKED; payment never attempted; no stock change',
    checks: (o) => [
      ...statusIs(o, 'REJECTED', 'CUSTOMER_BLOCKED'),
      ...payment(o, 'PENDING', 0),
      expectDelta(o, { P100: 0 }),
    ],
    note: () => 'CUST-666 is BLOCKED: rejected by the customer branch of the Parallel state.',
  },
  {
    id: 'T05',
    title: 'Multi-item order',
    file: 'T05-multi-item.json',
    recordId: 'ORD-1005',
    products: ['P100', 'P200', 'P400'],
    expected:
      'CONFIRMED; subtotal 126000, discount 12600, delivery 1500, total 114900; 3 ITEM# rows; stock P100 -3, P200 -1, P400 -1',
    checks: (o) => [
      ...statusIs(o, 'CONFIRMED'),
      ...totals(o, {
        subtotal: 126000,
        discount: 12600,
        deliveryCharge: 1500,
        totalAmount: 114900,
      }),
      itemPrices(o, { P100: 12000, P200: 30000, P400: 60000 }),
      {
        label: 'line totals',
        expected: 'P100=36000 P200=30000 P400=60000',
        actual: o.items
          .map((i) => `${i.productId}=${i.lineTotal}`)
          .sort()
          .join(' '),
      },
      expectDelta(o, { P100: -3, P200: -1, P400: -1 }),
    ],
    note: () => 'The Map state ran one Check Item Availability iteration per line (3).',
  },
  {
    id: 'T06',
    title: 'Temporary payment failure',
    file: 'T06-temporary-payment-failure.json',
    recordId: 'ORD-1006',
    products: ['P100'],
    expected:
      'CONFIRMED after one retry: Process Payment scheduled 2 times, payment.attempts 2; total 12000; stock P100 -1',
    checks: (o) => [
      ...statusIs(o, 'CONFIRMED'),
      { label: 'totalAmount', expected: 12000, actual: o.meta?.totalAmount },
      ...payment(o, 'SUCCEEDED', 2),
      { label: 'Process Payment task attempts', expected: 2, actual: o.paymentTaskAttempts },
      expectDelta(o, { P100: -1 }),
    ],
    note: (o) =>
      `Execution history: Process Payment was scheduled ${o.paymentTaskAttempts ?? '?'} times ` +
      '(TemporaryPaymentError, then success after the 2 s retry interval).',
  },
  {
    id: 'T07',
    title: 'Permanent payment failure',
    file: 'T07-permanent-payment-failure.json',
    recordId: 'ORD-1007',
    products: ['P200'],
    expected:
      'REJECTED / PAYMENT_FAILED; payment FAILED after 1 attempt (no retry); no stock change',
    checks: (o) => [
      ...statusIs(o, 'REJECTED', 'PAYMENT_FAILED'),
      ...payment(o, 'FAILED', 1),
      { label: 'Process Payment task attempts', expected: 1, actual: o.paymentTaskAttempts },
      expectDelta(o, { P200: 0 }),
    ],
    note: () => 'PermanentPaymentError is not retried; the Catch records PAYMENT_FAILED.',
  },
  {
    id: 'T08',
    title: 'Duplicate order (after T01)',
    file: 'T08-duplicate.json',
    recordId: 'ORD-1001',
    products: ['P100'],
    expected:
      'DUPLICATE_IGNORED: ORD-1001 unchanged (status, total, payment); one new DUP# row; no second payment; no stock change',
    checks: (o) => [
      executionSucceeded(o),
      { label: 'ORD-1001 existed before', expected: true, actual: o.metaBefore !== undefined },
      {
        label: 'ORD-1001 META unchanged',
        expected: stableJson(o.metaBefore ?? null),
        actual: stableJson(o.meta ?? null),
      },
      { label: 'new DUP# rows', expected: 1, actual: o.dupRowsAfter - o.dupRowsBefore },
      expectDelta(o, { P100: 0 }),
    ],
    note: (o) =>
      `Same orderId as T01 with different content (P100 x5). META still ${o.meta?.status ?? '?'}, ` +
      `total ${o.meta?.totalAmount ?? '?'}, payment.attempts ${o.meta?.payment?.attempts ?? '?'}.`,
  },
  {
    id: 'T09',
    title: 'Successful order updates stock',
    file: 'T09-stock-update.json',
    recordId: 'ORD-1009',
    products: ['P400'],
    expected: 'CONFIRMED; total 55500 (60000 - 6000 + 1500 express); stock P400 -1',
    checks: (o) => [
      ...statusIs(o, 'CONFIRMED'),
      ...totals(o, { subtotal: 60000, discount: 6000, deliveryCharge: 1500, totalAmount: 55500 }),
      expectDelta(o, { P400: -1 }),
    ],
    note: (o) => `P400 stock ${o.stockBefore.P400 ?? '?'} -> ${o.stockAfter.P400 ?? '?'}.`,
  },
  {
    id: 'E01',
    title: 'Notification failure (extra)',
    file: 'E01-notification-failure.json',
    recordId: 'ORD-1101',
    products: ['P100'],
    expected:
      'CONFIRMED with notificationStatus FAILED; payment not repeated (1 attempt); stock P100 -1',
    checks: (o) => [
      ...statusIs(o, 'CONFIRMED'),
      { label: 'notificationStatus', expected: 'FAILED', actual: o.meta?.notificationStatus },
      ...payment(o, 'SUCCEEDED', 1),
      expectDelta(o, { P100: -1 }),
    ],
    note: () =>
      'Send Notification was tried 3 times (MaxAttempts 2 = 2 retries) and failed each time; Mark Notification Failed (direct DynamoDB) ran; Process Payment ran once.',
  },
  {
    id: 'E02',
    title: 'Broken JSON file (extra)',
    file: 'E02-broken-json.json',
    recordId: 'INVALID#E02-broken-json.json',
    products: ['P100'],
    expected:
      'REJECTED / INVALID via the Load Order catch, stored under INVALID#E02-broken-json.json',
    checks: (o) => [...statusIs(o, 'REJECTED', 'INVALID'), expectDelta(o, { P100: 0 })],
    note: (o) => `Load Order error: ${(o.meta?.rejectionDetails ?? []).join('; ')}`,
  },
];

// ---------------------------------------------------------------------------
// T10 and E03 (no single file)
// ---------------------------------------------------------------------------

export interface T10Observation {
  priceBefore: number;
  priceDuringTest: number;
  priceRestored: number;
  item?: OrderItem;
  meta?: OrderMeta;
}

export function judgeT10(o: T10Observation): ScenarioResult {
  const checks: Check[] = [
    { label: 'P100 price during the test', expected: 15000, actual: o.priceDuringTest },
    {
      label: 'ORD-1001 ITEM#P100 unitPriceAtPurchase',
      expected: 12000,
      actual: o.item?.unitPriceAtPurchase,
    },
    { label: 'ORD-1001 totalAmount', expected: 48600, actual: o.meta?.totalAmount },
    { label: 'P100 price restored', expected: 12000, actual: o.priceRestored },
  ];
  const failedChecks = failed(checks);
  return {
    id: 'T10',
    title: 'Price change after completion',
    files: ['(no file: change-price P100 15000, then restore 12000)'],
    expected: 'ORD-1001 keeps unitPriceAtPurchase 12000 on ITEM#P100 and totalAmount 48600',
    actual:
      `P100 ${o.priceBefore} -> ${o.priceDuringTest}; ORD-1001 ITEM#P100 ` +
      `${o.item?.unitPriceAtPurchase ?? '?'}, total ${o.meta?.totalAmount ?? '?'}; ` +
      `price restored to ${o.priceRestored}`,
    pass: failedChecks.length === 0,
    executions: [],
    note: 'The confirmed order keeps the price captured at purchase time (Varsayımlar #9).',
    failedChecks,
  };
}

export const E03_FILES = ['E03-race-a.json', 'E03-race-b.json'] as const;
export const E03_ORDERS = ['ORD-1301', 'ORD-1302'] as const;

export function judgeE03(a: Observation, b: Observation): ScenarioResult {
  const both = [a, b];
  const confirmed = both.filter((o) => o.meta?.status === 'CONFIRMED');
  const loser = both.find((o) => o.meta?.status !== 'CONFIRMED');
  const reason = loser?.meta?.rejectionReason;
  const atCommit = reason === 'OUT_OF_STOCK_AT_COMMIT';
  const checks: Check[] = [
    {
      label: 'executions',
      expected: 'SUCCEEDED SUCCEEDED',
      actual: `${a.executionStatus} ${b.executionStatus}`,
    },
    { label: 'confirmed orders', expected: 1, actual: confirmed.length },
    { label: 'other order status', expected: 'REJECTED', actual: loser?.meta?.status },
    {
      label: 'other order reason',
      expected: atCommit ? 'OUT_OF_STOCK_AT_COMMIT' : 'OUT_OF_STOCK',
      actual: reason,
    },
    { label: 'P300 stock after', expected: 0, actual: a.stockAfter.P300 },
    {
      label: 'P300 stock delta',
      expected: -1,
      actual: (a.stockAfter.P300 ?? NaN) - (a.stockBefore.P300 ?? NaN),
    },
  ];
  if (atCommit) {
    checks.push({
      label: 'loser payment refunded',
      expected: 'REFUNDED',
      actual: loser?.meta?.payment?.status,
    });
  }
  const failedChecks = failed(checks);
  const path = atCommit
    ? 'both passed the stock check; the losing transaction failed its condition, the payment was refunded (saga compensation)'
    : 'the losing order was already rejected at the stock check (no payment taken)';
  return {
    id: 'E03',
    title: 'Two customers, last item, same time (extra)',
    files: [...E03_FILES],
    expected:
      'exactly one CONFIRMED; the other REJECTED (OUT_OF_STOCK, or OUT_OF_STOCK_AT_COMMIT with a refund); P300 ends at 0, never below',
    actual: `${a.meta?.orderId ?? '?'}: ${describeActual(a)} | ${b.meta?.orderId ?? '?'}: ${describeActual(b)}`,
    pass: failedChecks.length === 0,
    executions: [a.executionName, b.executionName],
    note: `Path taken: ${path}.`,
    failedChecks,
  };
}

// ---------------------------------------------------------------------------
// Execution history: how many times a Task state scheduled its work
// ---------------------------------------------------------------------------

export interface HistoryEvent {
  type?: string;
  stateEnteredEventDetails?: { name?: string };
}

export function countTaskAttempts(events: readonly HistoryEvent[], stateName: string): number {
  let current: string | undefined;
  let count = 0;
  for (const e of events) {
    if (e.type === 'TaskStateEntered') current = e.stateEnteredEventDetails?.name;
    else if (e.type === 'TaskStateExited') current = undefined;
    else if (e.type === 'TaskScheduled' && current === stateName) count += 1;
  }
  return count;
}

// ---------------------------------------------------------------------------
// T11 (filled in by scripts/check-reports.ts)
// ---------------------------------------------------------------------------

export interface ReportTotals {
  totalProcessed: number;
  confirmed: number;
  rejected: number;
  duplicatesIgnored: number;
  totalRevenue: number;
}

export interface ScheduledReport {
  executionName: string;
  startDate: string;
  scheduledTime: string;
  status: string;
  reportKey?: string;
  periodStart?: string;
  periodEnd?: string;
  totals?: ReportTotals;
  /** From CloudTrail, when available: who called StartExecution. */
  startedBy?: string;
}

export interface T11Result {
  checkedAt: string;
  reports: ScheduledReport[];
  sum: ReportTotals;
  runTotals: ReportTotals;
  /** Gaps or overlaps between consecutive windows, and whether they cover the run. */
  coverageProblems: string[];
  pass: boolean;
  cloudTrailNote: string;
}

export const sumTotals = (list: readonly ReportTotals[]): ReportTotals =>
  list.reduce(
    (s, t) => ({
      totalProcessed: s.totalProcessed + t.totalProcessed,
      confirmed: s.confirmed + t.confirmed,
      rejected: s.rejected + t.rejected,
      duplicatesIgnored: s.duplicatesIgnored + t.duplicatesIgnored,
      totalRevenue: s.totalRevenue + t.totalRevenue,
    }),
    { totalProcessed: 0, confirmed: 0, rejected: 0, duplicatesIgnored: 0, totalRevenue: 0 },
  );

/** Consecutive windows must touch exactly and together cover [from, to]. */
export function coverageProblems(
  windows: readonly { periodStart: string; periodEnd: string }[],
  from: string,
  to: string,
): string[] {
  const problems: string[] = [];
  const sorted = [...windows].sort((x, y) => Date.parse(x.periodStart) - Date.parse(y.periodStart));
  if (sorted.length === 0) return ['no scheduled report windows'];
  for (let i = 1; i < sorted.length; i++) {
    const prev = sorted[i - 1] as { periodEnd: string };
    const cur = sorted[i] as { periodStart: string };
    if (Date.parse(prev.periodEnd) !== Date.parse(cur.periodStart)) {
      problems.push(
        `window ${i - 1} ends ${prev.periodEnd}, window ${i} starts ${cur.periodStart}`,
      );
    }
  }
  const first = sorted[0] as { periodStart: string };
  const last = sorted.at(-1) as { periodEnd: string };
  if (Date.parse(first.periodStart) > Date.parse(from)) {
    problems.push(`first window starts ${first.periodStart}, after the run started (${from})`);
  }
  if (Date.parse(last.periodEnd) < Date.parse(to)) {
    problems.push(
      `last window ends ${last.periodEnd}, before the last order was processed (${to})`,
    );
  }
  return problems;
}

// ---------------------------------------------------------------------------
// docs/test-results.md
// ---------------------------------------------------------------------------

export interface RunResults {
  stack: string;
  region: string;
  cleaned: boolean;
  runStartedAt: string;
  runFinishedAt: string;
  /** Last processedAt of any order record written by the run. */
  lastProcessedAt?: string;
  results: ScenarioResult[];
  stoppedEarly: boolean;
  t11?: T11Result;
}

const cell = (text: string) => text.replace(/\|/g, '\\|').replace(/\n/g, ' ');

export function renderResults(run: RunResults): string {
  const passed = run.results.filter((r) => r.pass).length;
  const lines = [
    '# Test results (live stack)',
    '',
    'Generated by `npm run scenarios` (and `npm run check-reports` for T11). Do not edit by hand.',
    '',
    `- Stack \`${run.stack}\` in \`${run.region}\`; Orders table cleaned and seed data reset before the run: ${run.cleaned ? 'yes' : 'no'}`,
    `- Run: ${run.runStartedAt} to ${run.runFinishedAt} (UTC)`,
    `- Result: **${passed} of ${run.results.length} scenarios passed**${run.stoppedEarly ? ' (the run stopped at the first failure)' : ''}`,
    '- Order of the run: T01, T02, T03, T04, T05, T06, T07, T08 (needs T01), T09, E01, E02, T10 (needs T01), E03. Stock is measured before and after every scenario, so expectations are deltas.',
    '- Amounts are integer cents. Executions are listed by name; find them in the Step Functions console under the order-processing state machine.',
    '',
    '| # | Scenario | Input | Expected | Actual | Result | Execution |',
    '|---|---|---|---|---|---|---|',
    ...run.results.map(
      (r) =>
        `| ${r.id} | ${cell(r.title)} | ${cell(r.files.map((f) => (f.startsWith('(') ? f : `\`${f}\``)).join(', '))} | ${cell(r.expected)} | ${cell(r.actual)} | ${r.pass ? 'PASS' : '**FAIL**'} | ${cell(r.executions.map((e) => `\`${e}\``).join(', ') || '-')} |`,
    ),
    '',
    '## Notes',
    '',
    ...run.results.map((r) => {
      const fails = r.failedChecks.length
        ? ` **Failed checks:** ${r.failedChecks.join('; ')}.`
        : '';
      return `- **${r.id}** ${r.note}${fails}`;
    }),
    '',
  ];
  if (run.t11) lines.push(...renderT11(run.t11));
  else
    lines.push(
      '## T11 Scheduled workflow',
      '',
      'Not checked yet: run `npm run check-reports`.',
      '',
    );
  return lines.join('\n');
}

function renderT11(t: T11Result): string[] {
  const row = (label: string, k: keyof ReportTotals) =>
    `| ${label} | ${t.sum[k]} | ${t.runTotals[k]} | ${t.sum[k] === t.runTotals[k] ? 'equal' : '**different**'} |`;
  return [
    '## T11 Scheduled workflow',
    '',
    `Result: **${t.pass ? 'PASS' : 'FAIL'}** (checked ${t.checkedAt}).`,
    '',
    'EventBridge Scheduler started these report executions (`rate(5 minutes)`, window 5 minutes). Their input carries `scheduledTime`, which only EventBridge Scheduler fills in (`<aws.scheduler.scheduled-time>`); a manual start has no such field. Each window ends at its scheduled time, so consecutive windows touch exactly.',
    '',
    '| Execution | Started (UTC) | scheduledTime | Window | Status | Report key | Processed | Revenue | Started by |',
    '|---|---|---|---|---|---|---|---|---|',
    ...t.reports.map(
      (r) =>
        `| \`${r.executionName}\` | ${r.startDate} | ${r.scheduledTime} | ${r.periodStart ?? '?'} to ${r.periodEnd ?? '?'} | ${r.status} | \`${r.reportKey ?? '-'}\` | ${r.totals?.totalProcessed ?? '-'} | ${r.totals?.totalRevenue ?? '-'} | ${r.startedBy ?? '-'} |`,
    ),
    '',
    'Sum of the scheduled reports vs. the totals of the run (read from the Orders table, which was emptied before the run):',
    '',
    '| Field | Sum of reports | Run | |',
    '|---|---|---|---|',
    row('totalProcessed', 'totalProcessed'),
    row('confirmed', 'confirmed'),
    row('rejected', 'rejected'),
    row('duplicatesIgnored', 'duplicatesIgnored'),
    row('totalRevenue', 'totalRevenue'),
    '',
    t.coverageProblems.length === 0
      ? 'The windows are contiguous (each starts where the previous ended) and cover the whole run.'
      : `Coverage problems: ${t.coverageProblems.join('; ')}.`,
    '',
    `CloudTrail: ${t.cloudTrailNote}`,
    '',
  ];
}
