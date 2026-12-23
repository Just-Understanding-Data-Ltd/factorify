type Env = Readonly<Record<string, string | undefined>>;

/** The R2 bucket for finished files and database backups, from the environment; undefined unless every setting is there. */
export const r2FromEnv = (env: Env) => {
  const { R2_ACCOUNT_ID: accountId, R2_BUCKET: bucket, R2_ACCESS_KEY_ID: accessKeyId, R2_SECRET_ACCESS_KEY: secretAccessKey } = env;
  return accountId && bucket && accessKeyId && secretAccessKey ? { accountId, bucket, accessKeyId, secretAccessKey } : undefined;
};

/** The settings that keep R2 off, when some of them are there and so somebody meant it to be on. */
export const missingR2Settings = (env: Env): ReadonlyArray<string> => {
  const names = ["R2_ACCOUNT_ID", "R2_BUCKET", "R2_ACCESS_KEY_ID", "R2_SECRET_ACCESS_KEY"];
  const missing = names.filter((name) => !env[name]);
  return missing.length < names.length ? missing : [];
};
