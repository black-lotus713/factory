// Triggers a staging deploy by posting to the deploy hook from the environment.
const hook = process.env.STAGING_DEPLOY_HOOK;
if (!hook) {
  console.error('STAGING_DEPLOY_HOOK is not set');
  process.exit(1);
}
const res = await fetch(hook, { method: 'POST' });
if (!res.ok) {
  console.error(`staging deploy failed: ${res.status}`);
  process.exit(1);
}
console.log('staging deploy triggered');
