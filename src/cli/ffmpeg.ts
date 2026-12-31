/** Running ffmpeg and ffprobe. */

import { spawn } from 'node:child_process';

export interface RunOptions {
  /** Given to the program on its standard input. */
  readonly input?: Uint8Array;
  readonly cwd?: string;
  readonly signal?: AbortSignal;
  /** Exit codes that aren't a failure, besides 0. */
  readonly accept?: readonly number[];
}

export interface RunResult {
  readonly stdout: Buffer;
  /** The last line it had to say about what went wrong, if anything. */
  readonly complaint: string;
}

/** Run a program to its end. Rejects if it can't be started or fails. */
export function run(program: 'ffmpeg' | 'ffprobe', args: readonly string[], options: RunOptions = {}): Promise<RunResult> {
  return new Promise((resolve, reject) => {
    const child = spawn(program, args, { cwd: options.cwd, signal: options.signal });
    const stdout: Buffer[] = [];
    let stderr = '';
    child.stdout.on('data', (chunk: Buffer) => stdout.push(chunk));
    child.stderr.on('data', (chunk: Buffer) => {
      // Only the end is ever used, and a damaged file can fill this.
      stderr = (stderr + chunk.toString()).slice(-4000);
    });
    child.on('error', (error: NodeJS.ErrnoException) => {
      reject(
        error.code === 'ENOENT'
          ? new Error(`${program} is not installed: get ffmpeg 5.1 or later (apt install ffmpeg, or brew install ffmpeg)`)
          : error,
      );
    });
    child.on('close', (code) => {
      const complaint = explain(stderr);
      if (code === 0 || options.accept?.includes(code ?? -1)) resolve({ stdout: Buffer.concat(stdout), complaint });
      else reject(new Error(`${program} failed: ${complaint || `exit code ${code}`}`));
    });
    // It can exit without reading everything; what it has to say about that is in its exit code.
    child.stdin.on('error', () => {});
    child.stdin.end(options.input);
  });
}

function explain(stderr: string): string {
  if (stderr.includes("Unrecognized option 'fps_mode'")) return 'this needs ffmpeg 5.1 or later';
  if (stderr.includes("No such filter: 'zscale'")) return 'this video needs an ffmpeg built with zscale (libzimg) for its colours';
  return stderr.trim().split('\n').at(-1) ?? '';
}
