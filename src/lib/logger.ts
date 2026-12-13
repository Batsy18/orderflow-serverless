import { Logger } from '@aws-lambda-powertools/logger';

// Structured JSON logs (Powertools for AWS Lambda). Every line is one JSON object, so
// CloudWatch Logs Insights can filter on fields, e.g.:
//   fields @timestamp, message, orderId | filter orderId = "ORD-1001" | sort @timestamp
// Log level comes from POWERTOOLS_LOG_LEVEL (default INFO); service name from POWERTOOLS_SERVICE_NAME.

export const logger = new Logger({
  serviceName: process.env.POWERTOOLS_SERVICE_NAME ?? 'orderflow',
});

/**
 * Call at the start of every invocation. Clears the keys of the previous invocation (the logger
 * outlives a single call in a warm Lambda) and attaches the order context to every following line.
 */
export function startInvocation(keys: { orderId?: string | undefined; [key: string]: unknown }) {
  logger.resetKeys();
  const defined = Object.fromEntries(Object.entries(keys).filter(([, v]) => v !== undefined));
  logger.appendKeys(defined);
}
