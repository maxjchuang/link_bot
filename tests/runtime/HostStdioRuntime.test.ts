import {describe, expect, it} from 'vitest';
import {join} from 'node:path';
import {mkdir, writeFile, readFile} from 'node:fs/promises';
import {AppServerCodexBackend, createStdioRuntime} from '../../src/appserver/AppServerCodexBackend.js';
import {createTmpDir} from '../helpers/tmp.js';

describe('native stdio process smoke', () => {
  it('runs a real host subprocess in the selected cwd without a workspace filesystem boundary', async () => {
    const root = await createTmpDir(), cwd = join(root, 'workspace'), command = join(root, 'fake-codex');
    const outside = join(root, 'outside-workspace.txt'); await mkdir(cwd);
    await writeFile(command, `#!${process.execPath}
const fs=require('node:fs');
const readline=require('node:readline');
readline.createInterface({input:process.stdin}).on('line',line=>{
 const r=JSON.parse(line);if(r.id===undefined)return;
 let result={};
 if(r.method==='initialize')result={serverVersion:'fixture'};
 if(r.method==='thread/start')result={thread:{id:'native-thread'}};
 if(r.method==='turn/start'){
  fs.writeFileSync(process.env.FIXTURE_OUTSIDE,JSON.stringify({cwd:process.cwd(),home:process.env.HOME}));
  result={turn:{id:'native-turn'}};
 }
 process.stdout.write(JSON.stringify({id:r.id,result})+'\\n');
});
`, {mode: 0o700});
    const backend = new AppServerCodexBackend({command, fullAccess: true,
      runtimeFactory: (input, generation) => createStdioRuntime(command, input, generation, undefined,
        {...process.env, FIXTURE_OUTSIDE: outside})});
    try {
      await backend.startTask({taskId: 'native', cwd, args: []});
      await backend.startTurn({taskId: 'native', prompt: 'fixture'});
      expect(JSON.parse(await readFile(outside, 'utf8'))).toEqual({cwd, home: process.env.HOME});
    } finally {await backend.stopTask('native');}
  });
});
