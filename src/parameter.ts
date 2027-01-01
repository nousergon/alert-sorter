import { RunError } from './log.ts';

/** One secret setting from the parameter store. Neither its name nor its value reaches an error's text. */
export async function readParameter(Name: string): Promise<string> {
  const { GetParameterCommand, SSMClient } = await import('@aws-sdk/client-ssm');
  const { Parameter } = await new SSMClient().send(new GetParameterCommand({ Name, WithDecryption: true }));
  const value = Parameter?.Value?.trim();
  if (!value) throw new RunError('empty parameter');
  return value;
}
