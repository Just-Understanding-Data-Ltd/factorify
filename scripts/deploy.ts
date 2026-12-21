import selection from '../database.config.json';
import { readFile } from 'node:fs/promises';
import { spawn } from 'node:child_process';
import { stripJsonc } from '@tx-agent-kit/runtime/json';
import { command } from './process';
const target = process.argv[2];
if (!['staging','prod'].includes(target)) throw new Error('Expected staging or prod');
for (const app of ['api','worker']) {
  const config = JSON.parse(stripJsonc(await readFile(`apps/${app}/wrangler.jsonc`,'utf8'))); const environment = config.env?.[target];
  if (!environment || environment.vars.ENVIRONMENT !== target || (selection.provider === 'd1' ? !environment.d1_databases?.length || environment.d1_databases.some((db: { database_id: string }) => db.database_id.startsWith('00000000-')) : !environment.hyperdrive?.length || environment.hyperdrive.some((db: { id: string }) => /^0{31}[123]$/.test(db.id)))) throw new Error('Provision real environment bindings before deployment');
}
await command('pnpm',['build']); await command('pnpm',['exec','tsx','scripts/migrate.ts',target]);
for (const app of ['worker','api','mcp']) {
  const config = `apps/${app}/wrangler.jsonc`;
  await command('pnpm',['exec','wrangler','deploy','--config',config,'--env',target]);
  if (app === 'mcp') continue;
  // Secrets flow directly from op inject into wrangler stdin. No plaintext file is created.
  await new Promise<void>((resolve,reject) => {
    const inject = spawn('op',['inject','-i',`.env.${target}`],{stdio:['ignore','pipe','pipe']});
    const upload = spawn('pnpm',['exec','wrangler','secret','bulk','--config',config,'--env',target],{stdio:['pipe','inherit','inherit']});
    upload.stdin.on('error', () => {});
    inject.stdout.pipe(upload.stdin);
    const stderrChunks: Buffer[] = [];
    inject.stderr.on('data', (chunk: Buffer) => {
      stderrChunks.push(chunk);
    });
    let injectCode: number | null = null;
    let uploadCode: number | null = null;
    let settled = false;
    const settle = (err?: Error) => {
      if (settled) return;
      settled = true;
      if (err) reject(err);
      else resolve();
    };
    const maybeFinish = () => {
      if (injectCode === null || uploadCode === null) return;
      if (injectCode !== 0) {
        const detail = Buffer.concat(stderrChunks).toString('utf8').trim();
        settle(new Error(detail ? `1Password injection failed: ${detail}` : '1Password injection failed'));
        return;
      }
      if (uploadCode !== 0) {
        settle(new Error('Secret upload failed'));
        return;
      }
      settle();
    };
    inject.once('error', settle);
    upload.once('error', settle);
    inject.once('close', (code) => {
      injectCode = code ?? 1;
      if (injectCode !== 0) upload.kill();
      maybeFinish();
    });
    upload.once('close', (code) => {
      uploadCode = code ?? 1;
      maybeFinish();
    });
  });
}
console.log(`Deployment commands finished for ${target}. Run the smoke checks against the configured domain.`);
