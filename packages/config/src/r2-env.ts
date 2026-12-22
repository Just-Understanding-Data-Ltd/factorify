/** A worker's own R2 bucket for finished files, from its environment; undefined unless every setting is there. */
export const r2FromEnv = (env: Readonly<Record<string, string | undefined>>) => {
  const { R2_ACCOUNT_ID: accountId, R2_BUCKET: bucket, R2_ACCESS_KEY_ID: accessKeyId, R2_SECRET_ACCESS_KEY: secretAccessKey } = env;
  return accountId && bucket && accessKeyId && secretAccessKey ? { accountId, bucket, accessKeyId, secretAccessKey } : undefined;
};
