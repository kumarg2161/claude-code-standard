// What an unattended session or gate command inherits. An agent may run `node`, so any secret left in the shell is
// within its reach. Only the variables below are passed on; a project adds its own with "passEnv". This does not
// hide credential FILES: that is what the container is for.
const BASIC = /^(PATH|HOME|USER|LOGNAME|SHELL|TERM|COLORTERM|TMPDIR|TEMP|TMP|LANG|LANGUAGE|TZ|CI|PWD|SHLVL|HOSTNAME|NO_COLOR|FORCE_COLOR|SYSTEMROOT|COMSPEC|PATHEXT|USERPROFILE|APPDATA|LOCALAPPDATA)$/i;
const TOOLING = /^(LC_|XDG_|NODE_|npm_config_|PNPM_|COREPACK_|NVM_|VOLTA_|SSL_CERT_|GIT_(AUTHOR|COMMITTER)_)|^(HTTPS?|NO|ALL)_PROXY$/i;
const SECRETISH = /TOKEN|SECRET|PASSWORD|AUTH|_KEY$/i; // NODE_AUTH_TOKEN, npm_config_//registry/:_authToken
const MODEL = /^(ANTHROPIC_|CLAUDE_|DISABLE_)/;
const PROVIDERS = [['CLAUDE_CODE_USE_BEDROCK', /^AWS_/], ['CLAUDE_CODE_USE_VERTEX', /^(GOOGLE|GCP|GCLOUD|CLOUDSDK|CLOUD_ML|VERTEX)_/], ['CLAUDE_CODE_USE_FOUNDRY', /^AZURE_/]];
const CODEX = /^(OPENAI_|CODEX_)/;

// who: 'gate' (test commands), 'model' (Claude sessions) or 'codex'. A `pass` entry may end in * to match a prefix.
export function scrubEnv(env, { pass = [], who = 'gate' } = {}) {
  const passed = k => pass.some(p => (p.endsWith('*') ? k.startsWith(p.slice(0, -1)) : k === p));
  const providers = who === 'model' ? PROVIDERS.filter(([flag]) => env[flag]).map(([, re]) => re) : [];
  const out = {}, removed = [];
  for (const [k, v] of Object.entries(env)) {
    const keep = passed(k) || BASIC.test(k) || (TOOLING.test(k) && !SECRETISH.test(k))
      || (who === 'model' && (MODEL.test(k) || providers.some(re => re.test(k)))) || (who === 'codex' && CODEX.test(k));
    if (keep) out[k] = v; else removed.push(k);
  }
  return { env: out, removed: removed.sort() };
}
