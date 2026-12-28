// What an unattended session or gate command inherits. An agent may run `node`, so a database URL or cloud key left in
// the shell is within its reach. This removes such variables; it cannot hide credential FILES (~/.aws and the like).
const SENSITIVE = [
  /^(DATABASE|DB|POSTGRES|MYSQL|MARIADB|MONGO|MONGODB|REDIS|SUPABASE)_/,
  /(DATABASE|DB|POSTGRES|MYSQL|MONGO|MONGODB|REDIS)_(URL|URI|DSN|PASSWORD)$/,
  /^PG(HOST|HOSTADDR|PORT|USER|PASSWORD|DATABASE|SERVICE|PASSFILE)$/,
  /^(AWS|AZURE|ARM|GOOGLE|GCP|GCLOUD|CLOUDSDK|CLOUDFLARE|DIGITALOCEAN|VERCEL|NETLIFY|FLY|HEROKU)_/,
  /^(GH_TOKEN|GITHUB_TOKEN|KUBECONFIG)$/,
];
// Claude Code itself needs the cloud credentials when it reaches the model through that cloud.
const PROVIDERS = [['CLAUDE_CODE_USE_BEDROCK', /^AWS_/], ['CLAUDE_CODE_USE_VERTEX', /^(GOOGLE|GCP|GCLOUD|CLOUDSDK)_/], ['CLAUDE_CODE_USE_FOUNDRY', /^AZURE_/]];

export function scrubEnv(env, { pass = [], forModel = false } = {}) {
  const needed = forModel ? PROVIDERS.filter(([flag]) => env[flag]).map(([, re]) => re) : [];
  const out = {}, removed = [];
  for (const [k, v] of Object.entries(env)) {
    if (SENSITIVE.some(re => re.test(k)) && !pass.includes(k) && !needed.some(re => re.test(k))) removed.push(k);
    else out[k] = v;
  }
  return { env: out, removed: removed.sort() };
}
