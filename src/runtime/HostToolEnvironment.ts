import {access, mkdir, writeFile, realpath} from 'node:fs/promises';
import {constants} from 'node:fs';
import {delimiter, join, resolve} from 'node:path';

const quote = (value: string) => `'${value.replace(/'/g, `'\\''`)}'`;
async function executable(name: string, env: NodeJS.ProcessEnv): Promise<string | undefined> {
  for (const directory of (env.PATH ?? '').split(delimiter)) {
    if (!directory) continue;
    const path = join(directory, name);
    try {await access(path, constants.X_OK); return await realpath(path);} catch { /* Next candidate. */ }
  }
}

/** Controlled tool entrypoints, not a sandbox: inherit native HOME and native credentials. */
export async function hostToolEnvironment(root: string, identity: {appId: string; ownerUserId: string}, inherited: NodeJS.ProcessEnv = process.env): Promise<NodeJS.ProcessEnv> {
  const env = {...inherited};
  delete env.LINK_BOT_HOST_MANAGER;
  const directory = resolve(root, '.link-bot/host-tools'), bin = join(directory, 'bin');
  await mkdir(bin, {recursive: true, mode: 0o700});
  const guard = join(root, 'runtime/bin/public-repository-guard.mjs');
  const write = (name: string, body: string) => writeFile(join(bin, name), `#!/bin/sh\nset -eu\n${body}\n`, {mode: 0o700});
  await write('git', `exec ${quote(process.execPath)} ${quote(guard)} --run-git "$@"`);
  const gh = await executable('gh', env);
  if (gh) {
    env.LINK_BOT_REAL_GH = gh;
    await write('gh', `exec ${quote(process.execPath)} ${quote(guard)} --run-gh "$@"`);
  }
  const lark = await executable('lark-cli', env);
  if (lark) {
    const policy = join(directory, 'agent-identity.json');
    await writeFile(policy, JSON.stringify(identity), {mode: 0o600});
    env.LINK_BOT_AGENT_IDENTITY_FILE = policy;
    env.LINK_BOT_REAL_LARK_CLI = lark;
    env.LINK_BOT_PERSONAL_AGENT = '1';
    await write('lark-cli', `exec 9>${quote(join(directory, 'lark-cli.lock'))}\nflock -w 120 9\n${quote(process.execPath)} ${quote(join(root, 'runtime/bin/link-bot-lark-owner-check.mjs'))} "$@"\nexec ${quote(lark)} "$@"`);
  }
  env.PATH = `${bin}${delimiter}${env.PATH ?? ''}`;
  return env;
}
