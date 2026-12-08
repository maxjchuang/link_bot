#!/usr/bin/env node
import {readFileSync, writeFileSync} from 'node:fs';
import {resolve} from 'node:path';
import Database from 'better-sqlite3';
import {planHostMigration, applyHostMigration, verifyHostMigration, rollbackHostMigration} from '../dist/src/runtime/HostWorkspaceMigration.js';
const [mode,...args]=process.argv.slice(2);
const option=key=>{const i=args.indexOf(key);return i<0?undefined:args[i+1];};
const file=option('--manifest');
if(!file||!['inspect','plan','apply','verify','rollback'].includes(mode))throw Error('Usage: migrate-host-workspace <inspect|plan|apply|verify|rollback> --manifest <local.json> [--config <local-config.json>] [--workspace <path>] [--files <mapping.json>] [--offline]');
const write=plan=>writeFileSync(file,JSON.stringify(plan,null,2)+'\n',{mode:0o600});
if(['inspect','plan'].includes(mode)){
 const config=JSON.parse(readFileSync(option('--config')??'.link-bot/config.json','utf8'));
 const workspace=option('--workspace')??config.execution?.workspaceRoot;if(!workspace)throw Error('--workspace is required.');
 const state=resolve(config.runtime.statePath),db=new Database(state,{readonly:true,fileMustExist:true});
 try{const plan=await planHostMigration(db,{ownerId:config.personalAgent.ownerUserId,workspaceRoot:resolve(workspace),statePath:state,
  files:option('--files')?JSON.parse(readFileSync(option('--files'),'utf8')):[], taskIds:option('--tasks')?.split(',')});
 if(mode==='plan')write(plan);console.log(JSON.stringify({mode,tasks:plan.tasks.length,fileMappings:plan.files.length,writes:mode==='plan'?'local manifest only':'none'}));}finally{db.close();}
}else{
 if(mode!=='verify'&&!args.includes('--offline'))throw Error('Stop LinkBot first; then explicitly supply --offline.');
 const plan=JSON.parse(readFileSync(file,'utf8')),db=new Database(plan.statePath,{readonly:mode==='verify',fileMustExist:true});
 try{await ({apply:applyHostMigration,verify:verifyHostMigration,rollback:rollbackHostMigration})[mode](db,plan);if(mode!=='verify')write(plan);console.log(JSON.stringify({mode,status:plan.status}));}finally{db.close();}
}
