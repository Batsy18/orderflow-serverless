import { afterEach, describe, expect, it, vi } from 'vitest';

describe('hello handler', () => {
  afterEach(() => {
    vi.unstubAllEnvs();
    vi.resetModules();
  });

  it('returns the stage and the region of its S3 client', async () => {
    vi.stubEnv('STAGE', 'test');
    vi.stubEnv('AWS_REGION', 'eu-north-1');
    // Imported after the env stubs because the S3 client is created at module load time.
    const { handler } = await import('../src/functions/hello/handler');

    await expect(handler()).resolves.toEqual({
      message: 'orderflow-serverless is alive',
      stage: 'test',
      s3Region: 'eu-north-1',
    });
  });

  it('falls back to "unknown" when STAGE is not set', async () => {
    vi.stubEnv('STAGE', undefined);
    vi.stubEnv('AWS_REGION', 'eu-north-1');
    const { handler } = await import('../src/functions/hello/handler');

    const result = await handler();

    expect(result.stage).toBe('unknown');
  });
});
