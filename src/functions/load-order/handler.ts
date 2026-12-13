import { GetObjectCommand, S3Client } from '@aws-sdk/client-s3';
import { InvalidOrderFileError } from '../../lib/errors';
import { logger, startInvocation } from '../../lib/logger';

// Step 1: read the uploaded order file from S3 and parse it. Validation happens in the next step.

/**
 * Step Functions passes at most 256 KB between states; a valid order (<= 49 lines) is far below
 * this, so anything bigger is rejected as an invalid file instead of failing the execution.
 */
export const MAX_ORDER_FILE_BYTES = 200_000;

const s3 = new S3Client({});

export interface LoadOrderInput {
  bucket: string;
  key: string;
}

export interface LoadOrderOutput {
  bucket: string;
  sourceKey: string;
  /** Parsed JSON, still unvalidated. */
  order: unknown;
}

export const handler = async (event: LoadOrderInput): Promise<LoadOrderOutput> => {
  startInvocation({ sourceKey: event.key });

  const object = await s3.send(new GetObjectCommand({ Bucket: event.bucket, Key: event.key }));
  if ((object.ContentLength ?? 0) > MAX_ORDER_FILE_BYTES) {
    throw new InvalidOrderFileError(
      `${event.key} is ${object.ContentLength} bytes, the limit is ${MAX_ORDER_FILE_BYTES}`,
    );
  }

  const text = (await object.Body?.transformToString('utf-8')) ?? '';
  let order: unknown;
  try {
    order = JSON.parse(text);
  } catch (error) {
    throw new InvalidOrderFileError(`${event.key} is not valid JSON`, { cause: error });
  }

  const orderId = (order as { orderId?: unknown } | null)?.orderId;
  if (typeof orderId === 'string') logger.appendKeys({ orderId });
  logger.info('Order file loaded', { bytes: text.length });

  return { bucket: event.bucket, sourceKey: event.key, order };
};
