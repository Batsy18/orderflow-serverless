import { readFileSync } from 'node:fs';
import jsonata from 'jsonata';
import { describe, expect, it } from 'vitest';
import { calculateTotal } from '../src/domain/calculate-total';
import { validateOrder } from '../src/domain/validate-order';
import * as errors from '../src/lib/errors';
import { allStates, loadAsl, placeholdersOf } from './helpers/asl';
import { runPath, type Scenario, type TaskOutcome } from './helpers/asl-sim';
import { loadTemplate } from './helpers/template';

// Contract test between statemachines/order-processing.asl.json, template.yaml and the code:
// it catches typos (an error name nobody throws, a placeholder SAM never fills, a missing
// IAM permission) before a deployment does.

const { text: aslText, asl } = loadAsl('order-processing.asl.json');
const template = loadTemplate();
const machineProps = template.Resources.OrderProcessingStateMachine?.Properties as {
  DefinitionSubstitutions: Record<string, unknown>;
  Policies: Record<string, { FunctionName?: unknown; TableName?: unknown }>[];
};

const states = allStates(asl);
const top = asl.States;

const thrownErrorNames: string[] = Object.values(errors).map((E) => new E('').name);

describe('order-processing ASL contract', () => {
  it('uses JSONata as the query language', () => {
    expect(asl.QueryLanguage).toBe('JSONata');
  });

  it('every ${placeholder} is a DefinitionSubstitution and every substitution is used', () => {
    expect(placeholdersOf(aslText)).toEqual(
      Object.keys(machineProps.DefinitionSubstitutions).sort(),
    );
  });

  it('every substitution points at a resource that exists in template.yaml', () => {
    for (const [key, value] of Object.entries(machineProps.DefinitionSubstitutions)) {
      const v = value as { 'Fn::GetAtt'?: string[]; Ref?: string };
      const resource = v['Fn::GetAtt']?.[0] ?? v.Ref;
      expect(resource, key).toBeDefined();
      expect(template.Resources[resource as string], `${key} -> ${resource}`).toBeDefined();
    }
  });

  it('may invoke every function it references (one LambdaInvokePolicy each)', () => {
    const invokable = machineProps.Policies.flatMap((p) =>
      p.LambdaInvokePolicy ? [(p.LambdaInvokePolicy.FunctionName as { Ref: string }).Ref] : [],
    );
    const referenced = Object.keys(machineProps.DefinitionSubstitutions)
      .filter((k) => k.endsWith('FunctionArn'))
      .map((k) => k.replace(/Arn$/, ''));
    expect(invokable.sort()).toEqual(referenced.sort());
  });

  it('only catches/retries errors the code throws, or States.* / Lambda.* errors', () => {
    const names = states.flatMap(({ state }) =>
      [...(state.Retry ?? []), ...(state.Catch ?? [])].flatMap((r) => r.ErrorEquals),
    );
    for (const name of names) {
      const known =
        name.startsWith('States.') || name.startsWith('Lambda.') || thrownErrorNames.includes(name);
      expect(known, name).toBe(true);
    }
    // ...and every error class the code throws is handled somewhere.
    for (const name of thrownErrorNames) expect(names, name).toContain(name);
  });

  it('every Next/Default/Catch target exists in the same scope', () => {
    for (const { name, state, scope } of states) {
      const targets = [
        state.Next,
        state.Default,
        ...(state.Choices ?? []).map((c) => c.Next),
        ...(state.Catch ?? []).map((c) => c.Next),
      ].filter((t): t is string => t !== undefined);
      for (const target of targets)
        expect(scope.States[target], `${name} -> ${target}`).toBeDefined();
    }
  });

  it('every top-level Task retries Lambda errors (if it calls Lambda) and catches States.ALL', () => {
    for (const [name, state] of Object.entries(top).filter(([, s]) => s.Type === 'Task')) {
      if (state.Resource === 'arn:aws:states:::lambda:invoke') {
        const retried = (state.Retry ?? []).flatMap((r) => r.ErrorEquals);
        expect(retried, name).toContain('Lambda.TooManyRequestsException');
      }
      const lastCatch = state.Catch?.at(-1);
      expect(lastCatch?.ErrorEquals, name).toEqual(['States.ALL']);
      expect(lastCatch?.Next, name).toBe('Processing Failed');
    }
  });

  it('has the required building blocks and end states', () => {
    const types = (t: string) => states.filter(({ state }) => state.Type === t).map((s) => s.name);
    expect(types('Choice')).toEqual(['Is Order Valid?', 'Is Duplicate?', 'All Checks Passed?']);
    expect(types('Parallel')).toEqual(['Check Customer And Stock']);
    expect(types('Map')).toEqual(['Check Items']);
    expect(types('Succeed').sort()).toEqual([
      'Duplicate Ignored',
      'Order Confirmed',
      'Order Rejected',
    ]);
    expect(types('Fail')).toEqual(['Processing Failed']);
    expect(
      top['Check Customer And Stock']?.Branches?.[0]?.States['Check Items']?.MaxConcurrency,
    ).toBe(10);
  });

  it('retries TemporaryPaymentError with 2s / x2 / 3 attempts and uses a direct DynamoDB integration', () => {
    expect(top['Process Payment']?.Retry?.[0]).toEqual({
      ErrorEquals: ['TemporaryPaymentError'],
      IntervalSeconds: 2,
      MaxAttempts: 3,
      BackoffRate: 2,
    });
    expect(top['Mark Notification Failed']?.Resource).toBe('arn:aws:states:::dynamodb:updateItem');
    expect(top['Finalize Order']?.Catch?.[0]).toMatchObject({
      ErrorEquals: ['InventoryConflictError'],
      Next: 'Refund Payment',
    });
    expect(top['Refund Payment']?.Next).toBe('Reject Order');
  });

  it('retries TransactionConflictError on Finalize Order with jitter, then refunds and rejects', () => {
    const finalize = top['Finalize Order'];
    expect(finalize?.Retry).toContainEqual({
      ErrorEquals: ['TransactionConflictError'],
      IntervalSeconds: 1,
      MaxAttempts: 3,
      BackoffRate: 2,
      JitterStrategy: 'FULL',
    });
    expect(finalize?.Catch?.[1]).toMatchObject({
      ErrorEquals: ['TransactionConflictError'],
      Assign: { rejectionReason: 'TRANSACTION_CONFLICT' },
      Next: 'Refund Payment',
    });
    // Retried errors must not be caught by States.ALL first: the specific Catch comes before it.
    expect(finalize?.Catch?.at(-1)?.ErrorEquals).toEqual(['States.ALL']);
  });
});

// ---------------------------------------------------------------------------
// JSONata expressions, evaluated with the real jsonata engine. The classic trap: a path over a
// one-element array yields a single object, not an array - so single-line orders are tested.
// ---------------------------------------------------------------------------

const expr = (value: unknown) => {
  const text = String(value);
  expect(text.startsWith('{%') && text.endsWith('%}'), text).toBe(true);
  return text.slice(2, -2).trim();
};

/** Step Functions variables are JSONata bindings ($order, $itemChecks, ..., $states). */
const evaluate = (value: unknown, bindings: Record<string, unknown>) =>
  jsonata(expr(value)).evaluate(
    {},
    { parse: (s: string) => JSON.parse(s) as unknown, ...bindings },
  );

const ok = (productId: string, quantity = 1) => ({
  productId,
  quantity,
  found: true,
  sufficient: true,
  availableQuantity: 50,
  unitPriceCents: 12000,
  productName: `Product ${productId}`,
});
const active = { customerId: 'CUST-101', found: true, eligible: true, status: 'ACTIVE' };
const choices = top['All Checks Passed?']?.Choices ?? [];
const choice = (reason: string) => choices.find((c) => c.Assign?.rejectionReason === reason);

describe('order-processing JSONata expressions', () => {
  it('All Checks Passed? accepts single- and multi-line orders where everything is OK', async () => {
    await expect(
      evaluate(choices[0]?.Condition, { customerCheck: active, itemChecks: [ok('P100')] }),
    ).resolves.toBe(true);
    await expect(
      evaluate(choices[0]?.Condition, {
        customerCheck: active,
        itemChecks: [ok('P100'), ok('P200')],
      }),
    ).resolves.toBe(true);
  });

  it('All Checks Passed? fails for a blocked customer or any bad line', async () => {
    const blocked = { ...active, eligible: false, status: 'BLOCKED' };
    const short = { ...ok('P300', 2), sufficient: false, availableQuantity: 1 };
    await expect(
      evaluate(choices[0]?.Condition, { customerCheck: blocked, itemChecks: [ok('P100')] }),
    ).resolves.toBe(false);
    await expect(
      evaluate(choices[0]?.Condition, { customerCheck: active, itemChecks: [ok('P100'), short] }),
    ).resolves.toBe(false);
  });

  it('builds the OUT_OF_STOCK and UNKNOWN_PRODUCT details as arrays, even for one line', async () => {
    const short = { ...ok('P300', 2), sufficient: false, availableQuantity: 1 };
    const outOfStock = choice('OUT_OF_STOCK');
    await expect(evaluate(outOfStock?.Condition, { itemChecks: [short] })).resolves.toBe(true);
    await expect(
      evaluate(outOfStock?.Assign?.rejectionDetails, { itemChecks: [short] }),
    ).resolves.toEqual(['P300: requested 2, available 1']);

    const missing = { productId: 'P999', quantity: 1, found: false, sufficient: false };
    const unknown = choice('UNKNOWN_PRODUCT');
    await expect(
      evaluate(unknown?.Assign?.rejectionDetails, { itemChecks: [ok('P100'), missing] }),
    ).resolves.toEqual(['unknown product P999']);
  });

  it('passes the line arrays to Calculate Total and Finalize Order as arrays, even for one line', async () => {
    const payload = (state: string) => top[state]?.Arguments?.Payload as Record<string, unknown>;
    await expect(
      evaluate(payload('Calculate Total').items, { itemChecks: [ok('P100', 2)] }),
    ).resolves.toEqual([{ unitPriceCents: 12000, quantity: 2 }]);
    await expect(
      evaluate(payload('Finalize Order').items, { itemChecks: [ok('P100', 2)] }),
    ).resolves.toEqual([
      { productId: 'P100', productName: 'Product P100', quantity: 2, unitPriceCents: 12000 },
    ]);
  });

  it('formats validation errors and Lambda error causes as arrays of strings', async () => {
    const invalid = top['Is Order Valid?']?.Choices?.[1]?.Assign?.invalidDetails;
    await expect(
      evaluate(invalid, {
        validation: {
          valid: false,
          errors: [{ field: 'customerId', message: 'customerId is required' }],
        },
      }),
    ).resolves.toEqual(['customerId: customerId is required']);

    const cause = JSON.stringify({
      errorType: 'InvalidOrderFileError',
      errorMessage: 'x.json is not valid JSON',
    });
    const loadCatch = top['Load Order']?.Catch?.[0]?.Assign?.invalidDetails;
    await expect(
      evaluate(loadCatch, {
        states: { errorOutput: { Error: 'InvalidOrderFileError', Cause: cause } },
      }),
    ).resolves.toEqual(['x.json is not valid JSON']);
  });
});

// ---------------------------------------------------------------------------
// Whole paths, walked with stubbed task results (tests/helpers/asl-sim.ts). Every Arguments,
// Assign, Output, Choice condition and Fail field on the path is evaluated; one that returns
// nothing fails the test, as it would fail the real execution (States.QueryEvaluationError).
// The stubs are deliberately lean: optional fields (simulation, existingStatus, a missing
// orderId, a broken file) are left out wherever the real system can leave them out.
// ---------------------------------------------------------------------------

/** Lambda results are JSON: keys with undefined values disappear, as they do here. */
const json = <T>(value: T): T => JSON.parse(JSON.stringify(value)) as T;
const result = (payload: unknown): TaskOutcome => ({ result: { Payload: json(payload) } });
const lambdaError = (name: string, message: string): TaskOutcome => ({
  error: { Error: name, Cause: JSON.stringify({ errorType: name, errorMessage: message }) },
});
const testOrder = (file: string): unknown =>
  JSON.parse(readFileSync(new URL(`../test-orders/${file}`, import.meta.url), 'utf8'));

/** A scenario where every step succeeds; `overrides` replaces single task outcomes. */
function scenarioFor(raw: unknown, overrides: Record<string, TaskOutcome> = {}): Scenario {
  const key = 'orders/incoming/test.json';
  const validation = validateOrder(raw);
  const order = validation.order;
  const itemChecks = (order?.items ?? []).map((l) => ok(l.productId, l.quantity));
  const totals = calculateTotal(itemChecks, order?.deliveryType ?? 'STANDARD');
  const orderId = order?.orderId ?? 'unknown';
  return {
    input: { bucket: 'data-bucket', key },
    tasks: {
      'Load Order': result({ bucket: 'data-bucket', sourceKey: key, order: raw }),
      'Validate Order': result(validation),
      'Register Order': result({ isDuplicate: false, orderId, receivedAt: 'now' }),
      'Check Customer And Stock': { result: [json(itemChecks), active] },
      'Calculate Total': result(totals),
      'Process Payment': result({
        orderId,
        paymentStatus: 'SUCCEEDED',
        transactionId: 'txn-1',
        amount: totals.total,
        attempts: 1,
        alreadyPaid: false,
      }),
      'Finalize Order': result({ orderId, status: 'CONFIRMED' }),
      'Send Notification': result({ orderId, notificationStatus: 'SENT', notifiedAt: 'now' }),
      'Mark Notification Failed': { result: {} },
      'Refund Payment': result({ orderId, paymentStatus: 'REFUNDED' }),
      'Record Invalid Order': result({ orderId: `INVALID#test.json`, status: 'REJECTED' }),
      'Reject Order': result({ orderId, status: 'REJECTED' }),
      ...overrides,
    },
  };
}
const parallel = (itemChecks: unknown[], customer: unknown): TaskOutcome => ({
  result: [json(itemChecks), json(customer)],
});

const happyPath = [
  'Load Order',
  'Validate Order',
  'Is Order Valid?',
  'Register Order',
  'Is Duplicate?',
  'Check Customer And Stock',
  'All Checks Passed?',
  'Calculate Total',
  'Process Payment',
  'Finalize Order',
  'Send Notification',
  'Order Confirmed',
];
const upToChecks = happyPath.slice(0, 7);

describe('order-processing paths (every expression must return a value)', () => {
  const visited = new Set<string>();
  const run = async (scenario: Scenario) => {
    const outcome = await runPath(asl, scenario);
    outcome.path.forEach((s) => visited.add(s));
    return outcome;
  };

  it('T01: an order without a simulation block is confirmed', async () => {
    const { path, args, output } = await run(scenarioFor(testOrder('T01-valid.json')));
    expect(path).toEqual(happyPath);
    expect(args['Process Payment']).not.toHaveProperty('simulation');
    expect(args['Send Notification']).not.toHaveProperty('simulation');
    expect(output).toEqual({
      orderId: 'ORD-1001',
      status: 'CONFIRMED',
      totalAmount: 36000, // the stubs price every product at 12000: 3 units, STANDARD
      transactionId: 'txn-1',
      notificationStatus: 'SENT',
    });
  });

  it('T06: the simulation block is passed to the payment step when present', async () => {
    const { args } = await run(scenarioFor(testOrder('T06-temporary-payment-failure.json')));
    expect(args['Process Payment']).toMatchObject({
      simulation: { payment: 'TEMPORARY_FAILURE_ONCE' },
    });
  });

  it('E01: a failed notification is recorded and the order stays confirmed', async () => {
    const { path, args, output } = await run(
      scenarioFor(testOrder('E01-notification-failure.json'), {
        'Send Notification': lambdaError('NotificationError', 'notification service unavailable'),
      }),
    );
    expect(path.slice(-3)).toEqual([
      'Send Notification',
      'Mark Notification Failed',
      'Order Confirmed',
    ]);
    expect(args['Mark Notification Failed']).toMatchObject({
      ExpressionAttributeValues: { ':error': { S: 'notification service unavailable' } },
    });
    expect(output).toMatchObject({ status: 'CONFIRMED', notificationStatus: 'FAILED' });
  });

  it('E02: a broken file (no order at all) is recorded as invalid', async () => {
    const { path, args } = await run(
      scenarioFor(null, {
        'Load Order': lambdaError('InvalidOrderFileError', 'test.json is not valid JSON'),
      }),
    );
    expect(path).toEqual(['Load Order', 'Record Invalid Order', 'Order Rejected']);
    expect(args['Record Invalid Order']).not.toHaveProperty('orderId');
    expect(args['Record Invalid Order']).toMatchObject({
      registered: false,
      reason: 'INVALID',
      details: ['test.json is not valid JSON'],
    });
  });

  it('T02 and an order without orderId: invalid orders never reach Register Order', async () => {
    const t02 = await run(scenarioFor(testOrder('T02-invalid.json')));
    expect(t02.path).toEqual([
      'Load Order',
      'Validate Order',
      'Is Order Valid?',
      'Record Invalid Order',
      'Order Rejected',
    ]);
    expect(t02.args['Record Invalid Order']).toMatchObject({ orderId: 'ORD-1002' });

    const noId = await run(scenarioFor({ customerId: 'CUST-101' }));
    expect(noId.path.at(-2)).toBe('Record Invalid Order');
    expect(noId.args['Record Invalid Order']).not.toHaveProperty('orderId');
  });

  it('T08: a duplicate is ignored even when the earlier status is unknown', async () => {
    const { path, output } = await run(
      scenarioFor(testOrder('T08-duplicate.json'), {
        'Register Order': result({
          isDuplicate: true,
          orderId: 'ORD-1001',
          receivedAt: 'now',
          existingStatus: undefined,
          duplicateEventSK: 'DUP#now#exec-1',
        }),
      }),
    );
    expect(path).toEqual([...happyPath.slice(0, 5), 'Duplicate Ignored']);
    expect(output).toEqual({
      orderId: 'ORD-1001',
      status: 'DUPLICATE_IGNORED',
      duplicateEventSK: 'DUP#now#exec-1',
    });
  });

  it.each([
    [
      'UNKNOWN_CUSTOMER',
      parallel([ok('P100')], { customerId: 'CUST-999', found: false, eligible: false }),
      ['customer CUST-999 does not exist'],
    ],
    [
      'CUSTOMER_BLOCKED',
      parallel([ok('P100')], {
        customerId: 'CUST-666',
        found: true,
        eligible: false,
        status: 'BLOCKED',
      }),
      ['customer CUST-666 is BLOCKED'],
    ],
    [
      'UNKNOWN_PRODUCT',
      parallel([{ productId: 'P100', quantity: 1, found: false, sufficient: false }], active),
      ['unknown product P100'],
    ],
    [
      'OUT_OF_STOCK',
      parallel([{ ...ok('P100', 2), sufficient: false, availableQuantity: 1 }], active),
      ['P100: requested 2, available 1'],
    ],
  ])('%s: a failed check rejects the registered order', async (reason, checks, details) => {
    const { path, args } = await run(
      scenarioFor(testOrder('T06-temporary-payment-failure.json'), {
        'Check Customer And Stock': checks,
      }),
    );
    expect(path).toEqual([...upToChecks, 'Reject Order', 'Order Rejected']);
    expect(args['Reject Order']).toMatchObject({ registered: true, reason, details });
  });

  it('T07: a declined payment rejects the order', async () => {
    const { path, args } = await run(
      scenarioFor(testOrder('T07-permanent-payment-failure.json'), {
        'Process Payment': lambdaError('PermanentPaymentError', 'card declined'),
      }),
    );
    expect(path.slice(-3)).toEqual(['Process Payment', 'Reject Order', 'Order Rejected']);
    expect(args['Reject Order']).toMatchObject({
      reason: 'PAYMENT_FAILED',
      details: ['PermanentPaymentError: card declined'],
    });
  });

  it('stock gone at commit: refund, then reject', async () => {
    const { path, args } = await run(
      scenarioFor(testOrder('T01-valid.json'), {
        'Finalize Order': lambdaError('InventoryConflictError', 'P100 ran out'),
      }),
    );
    expect(path.slice(-4)).toEqual([
      'Finalize Order',
      'Refund Payment',
      'Reject Order',
      'Order Rejected',
    ]);
    expect(args['Reject Order']).toMatchObject({ reason: 'OUT_OF_STOCK_AT_COMMIT' });
  });

  it('commit conflict after the retries: refund, then reject with TRANSACTION_CONFLICT', async () => {
    const { path, args } = await run(
      scenarioFor(testOrder('T01-valid.json'), {
        'Finalize Order': lambdaError(
          'TransactionConflictError',
          'Commit transaction for ORD-1001 conflicted with a concurrent write',
        ),
      }),
    );
    expect(path.slice(-4)).toEqual([
      'Finalize Order',
      'Refund Payment',
      'Reject Order',
      'Order Rejected',
    ]);
    expect(args['Reject Order']).toMatchObject({
      registered: true,
      reason: 'TRANSACTION_CONFLICT',
      details: ['Commit transaction for ORD-1001 conflicted with a concurrent write'],
    });
  });

  it('unexpected errors end in Processing Failed, even without a Cause', async () => {
    const withCause = await run(
      scenarioFor(testOrder('T01-valid.json'), {
        'Process Payment': lambdaError('Lambda.Unknown', 'boom'),
      }),
    );
    expect(withCause.path.at(-1)).toBe('Processing Failed');
    expect(withCause.output).toMatchObject({ error: 'Lambda.Unknown' });

    const noCause = await run(
      scenarioFor(testOrder('T01-valid.json'), {
        'Register Order': { error: { Error: 'States.Timeout' } },
      }),
    );
    expect(noCause.output).toEqual({ error: 'States.Timeout', cause: 'No cause reported' });
  });

  it('the paths above visit every top-level state', () => {
    expect([...visited].sort()).toEqual(Object.keys(top).sort());
  });
});
