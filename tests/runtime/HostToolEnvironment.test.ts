import {describe, expect, it} from 'vitest';
import {join, resolve} from 'node:path';
import {mkdir, cp, writeFile} from 'node:fs/promises';
import {spawnSync} from 'node:child_process';
import {hostToolEnvironment} from '../../src/runtime/HostToolEnvironment.js';
import {createTmpDir} from '../helpers/tmp.js';

describe('native tool environment', () => {
  it('keeps native HOME and identities, enforces the owner guard, and quotes executable paths', async () => {
    const root = join(await createTmpDir(), "agent's tools");
    await mkdir(join(root, 'runtime/bin'), {recursive: true});
    const cli = join(root, 'native'); await mkdir(cli);
    await cp(resolve('runtime/bin/link-bot-lark-owner-check.mjs'), join(root, 'runtime/bin/link-bot-lark-owner-check.mjs'));
    await cp(resolve('runtime/bin/public-repository-guard.mjs'), join(root, 'runtime/bin/public-repository-guard.mjs'));
    await writeFile(join(cli, 'lark-cli'), `#!${process.execPath}\nconst args=process.argv.slice(2);console.log(JSON.stringify(args[0]==='auth'?{appId:'app_test',identities:{user:{openId:'ou_owner',verified:true,available:true,status:'ready',tokenStatus:'valid'}}}:{home:process.env.HOME,args}));\n`, {mode: 0o700});
    const inherited = {...process.env, HOME: join(root, 'native-home'), PATH: `${cli}:${process.env.PATH}`, LINK_BOT_HOST_MANAGER: '1'};
    const env = await hostToolEnvironment(root, {appId: 'app_test', ownerUserId: 'ou_owner'}, inherited);
    expect(env.HOME).toBe(inherited.HOME); expect(env.LINK_BOT_HOST_MANAGER).toBeUndefined();
    const ok = spawnSync(join(root, '.link-bot/host-tools/bin/lark-cli'), ['docs', '+create', '--as', 'user'], {env, encoding: 'utf8'});
    expect(ok.status, ok.stderr).toBe(0);
    expect(JSON.parse(ok.stdout).home).toBe(inherited.HOME);
    const bad = spawnSync(join(root, '.link-bot/host-tools/bin/lark-cli'), ['docs', '+create'], {env, encoding: 'utf8'});
    expect(bad.status).toBe(77); expect(bad.stderr).toContain('explicit_user_identity_required');
    const git = spawnSync(join(root, '.link-bot/host-tools/bin/git'), ['--version'], {env, encoding: 'utf8'});
    expect(git.status, git.stderr).toBe(0);
  });
});
