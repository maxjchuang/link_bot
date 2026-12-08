import {execFile} from 'node:child_process';
import {promisify} from 'node:util';
import type {SourceReferenceInspector, SourceInspection} from '../feishu/SourceReferenceService.js';
import {SOURCE_INSPECTION_SCRIPT, sourcePermalink} from './DockerSourceReferenceInspector.js';
const exec = promisify(execFile);
export class HostSourceReferenceInspector implements SourceReferenceInspector {
  constructor(private readonly workspaceRoot: string) {}
  async inspect(_taskId: string, path: string, line: number): Promise<SourceInspection | undefined> {
    if (!Number.isSafeInteger(line) || line < 1 || line > 1_000_000) return;
    try {
      const {stdout} = await exec(process.execPath, ['-e', SOURCE_INSPECTION_SCRIPT, path, String(line), this.workspaceRoot], {timeout: 8000, maxBuffer: 256_000});
      const raw = JSON.parse(stdout);
      if (typeof raw.relativePath !== 'string') return;
      const permalink = raw.remoteConfirmed === true ? sourcePermalink(raw.remote, raw.sha, raw.relativePath, line) : undefined;
      return {fileName: raw.relativePath, line, ...(permalink ? {permalink} : {snippet: raw.snippet, diff: raw.diff})};
    } catch {return;}
  }
}
