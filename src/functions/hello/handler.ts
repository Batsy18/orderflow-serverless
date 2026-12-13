import { S3Client } from '@aws-sdk/client-s3';

// Phase 0 smoke-test function. It proves that `sam build` can bundle a TypeScript handler
// together with the AWS SDK v3 into a working ESM file. It makes no network calls.

// Created once per execution environment (outside the handler), so warm invocations reuse it.
const s3 = new S3Client({});

export interface HelloResult {
  message: string;
  stage: string;
  s3Region: string;
}

export const handler = async (): Promise<HelloResult> => {
  // Resolving the region only reads configuration (AWS_REGION, set by Lambda); nothing is sent to AWS.
  const s3Region = await s3.config.region();

  return {
    message: 'orderflow-serverless is alive',
    stage: process.env.STAGE ?? 'unknown',
    s3Region,
  };
};
