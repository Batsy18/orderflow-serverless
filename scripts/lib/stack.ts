import { CloudFormationClient, DescribeStacksCommand } from '@aws-sdk/client-cloudformation';

// Scripts never hard-code table or bucket names: CloudFormation generates them, and the stack
// publishes them as Outputs. The AWS profile comes from the AWS_PROFILE environment variable.

export const DEFAULT_STACK_NAME = 'orderflow-dev';
export const DEFAULT_REGION = 'eu-north-1';

export const region = (): string => process.env.AWS_REGION ?? DEFAULT_REGION;
export const stackName = (): string => process.env.STACK_NAME ?? DEFAULT_STACK_NAME;

export async function getStackOutputs(
  name: string = stackName(),
  client: CloudFormationClient = new CloudFormationClient({ region: region() }),
): Promise<Record<string, string>> {
  const { Stacks } = await client.send(new DescribeStacksCommand({ StackName: name }));
  const stack = Stacks?.[0];
  if (!stack) throw new Error(`Stack ${name} not found`);
  const outputs: Record<string, string> = {};
  for (const { OutputKey, OutputValue } of stack.Outputs ?? []) {
    if (OutputKey && OutputValue !== undefined) outputs[OutputKey] = OutputValue;
  }
  return outputs;
}

export function requireOutput(outputs: Record<string, string>, key: string): string {
  const value = outputs[key];
  if (!value) throw new Error(`Stack output ${key} is missing. Was the stack deployed?`);
  return value;
}

/** Turns common AWS errors into an actionable message for the person running the script. */
export function explainAwsError(error: unknown): string {
  const name = error instanceof Error ? error.name : '';
  const message = error instanceof Error ? error.message : String(error);
  if (
    /ExpiredToken|CredentialsProviderError|Could not load credentials|security token|session has expired/i.test(
      `${name} ${message}`,
    )
  ) {
    return `${message}\n-> AWS credentials are missing or expired. Run: aws login --profile <your-profile>, and set AWS_PROFILE.`;
  }
  if (name === 'ValidationError' && /does not exist/.test(message)) {
    return `${message}\n-> Deploy the stack first (sam deploy), or set STACK_NAME.`;
  }
  return message;
}
