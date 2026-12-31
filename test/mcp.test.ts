import { spawn } from 'node:child_process';
import { mkdtemp, readFile, readdir, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { createInterface } from 'node:readline';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';

import { McpServer } from '../src/cli/mcp.ts';
import { makeClip } from './helpers/clips.ts';

vi.setConfig({ testTimeout: 30_000, hookTimeout: 60_000 });

interface Reply {
  readonly id: number;
  readonly result?: Record<string, unknown> & {
    readonly isError?: boolean;
    readonly content?: ReadonlyArray<{ readonly type: string; readonly text?: string; readonly data?: string; readonly mimeType?: string }>;
  };
  readonly error?: { readonly code: number; readonly message: string; readonly data?: unknown };
}

let dir: string;
let server: McpServer;
beforeAll(async () => {
  dir = await mkdtemp(join(tmpdir(), 'gitframe-test-'));
  await makeClip(dir, 'clip.mp4');
  server = new McpServer(dir);
});
afterAll(() => rm(dir, { recursive: true, force: true }));

const modern = { _meta: { 'io.modelcontextprotocol/protocolVersion': '2026-07-28' } };
const ask = async (method: string, params: object = modern): Promise<Reply> => (await server.handle({ id: 1, method, params: { ...params } })) as Reply;
/** Call a tool: whether it failed, the texts it gave, and the images. */
async function call(name: string, args: object): Promise<{ isError: boolean; texts: string[]; images: Buffer[] }> {
  const { result } = await ask('tools/call', { ...modern, name, arguments: args });
  const content = result?.content ?? [];
  return {
    isError: result?.isError ?? false,
    texts: content.flatMap(({ text }) => text ?? []),
    images: content.flatMap(({ data, mimeType }) => (data && mimeType === 'image/jpeg' ? Buffer.from(data, 'base64') : [])),
  };
}

describe('the protocol', () => {
  it('answers clients with and without a handshake', async () => {
    expect((await ask('server/discover')).result).toMatchObject({ resultType: 'complete', supportedVersions: ['2026-07-28'], capabilities: { tools: {} } });
    expect((await ask('initialize', { protocolVersion: '2025-06-18' })).result).toMatchObject({ protocolVersion: '2025-11-25', serverInfo: { name: 'gitframe' } });
    expect(await server.handle({ method: 'notifications/initialized' })).toBeNull();
    expect((await ask('ping', {})).result).toEqual({ resultType: 'complete' });
  });

  it('lists its tools', async () => {
    const tools = (await ask('tools/list')).result!.tools as Array<{ name: string; inputSchema: { required: string[] }; annotations: { readOnlyHint: boolean } }>;
    expect(tools.map(({ name, inputSchema, annotations }) => [name, inputSchema.required, annotations.readOnlyHint])).toEqual([
      ['clip_info', ['video'], true],
      ['contact_sheet', ['video'], true],
      ['view_frames', ['video'], true],
      ['save_frames', ['video', 'folder'], false],
    ]);
  });

  it('refuses what it doesn\'t know', async () => {
    expect((await ask('resources/list')).error).toMatchObject({ code: -32601 });
    expect((await ask('tools/call', { ...modern, name: 'toString' })).error).toMatchObject({ code: -32602, message: 'Unknown tool: toString' });
    expect((await ask('tools/list', { _meta: { 'io.modelcontextprotocol/protocolVersion': '1900-01-01' } })).error).toMatchObject({
      code: -32022,
      data: { supported: ['2026-07-28', '2025-11-25'], requested: '1900-01-01' },
    });
  });

  it('gives no answer to a request that was cancelled', async () => {
    const answer = server.handle({ id: 7, method: 'tools/call', params: { ...modern, name: 'view_frames', arguments: { video: 'clip.mp4', count: 5 } } });
    await server.handle({ method: 'notifications/cancelled', params: { requestId: 7 } });
    expect(await answer).toBeNull();
  });

  it('works over standard input and output, and ends with it', async () => {
    const child = spawn(process.execPath, [resolve('src/cli/mcp.ts')], { cwd: dir, env: { ...process.env, CLAUDE_PROJECT_DIR: dir } });
    const lines = createInterface({ input: child.stdout })[Symbol.asyncIterator]();
    const next = async (): Promise<Reply> => JSON.parse((await lines.next()).value as string) as Reply;
    child.stdin.write('\nnot json\n');
    expect(await next()).toMatchObject({ id: null, error: { code: -32700 } });
    child.stdin.write(`${JSON.stringify({ jsonrpc: '2.0', id: 3, method: 'tools/call', params: { ...modern, name: 'clip_info', arguments: { video: 'clip.mp4' } } })}\n`);
    expect(JSON.parse((await next()).result!.content![0]!.text!)).toMatchObject({ name: 'clip.mp4', frameCount: 60 });
    const ended = new Promise((done) => child.on('exit', done));
    child.stdin.end();
    expect(await ended).toBe(0);
  });
});

describe('the tools', () => {
  it('shows a sheet, and says what is on it', async () => {
    const { texts, images } = await call('contact_sheet', { video: 'clip.mp4' });
    expect(images).toHaveLength(1);
    expect(texts[0]).toMatch(/^24 of 60 frames of clip\.mp4, .*: #1 at 0:00\.000, #3 at/);
    expect((await call('contact_sheet', { video: 'clip.mp4', frames: '1-3', maxEdge: 200 })).texts[0]).toMatch(/^3 of 60/);
  });

  it('shows frames, each with its number and time', async () => {
    const { texts, images } = await call('view_frames', { video: join(dir, 'clip.mp4'), frames: '1,54' });
    expect(images).toHaveLength(2);
    expect(texts).toEqual(['Frame #1 at 0:00.000 of 60, 64×36:', 'Frame #54 at 0:01.767 of 60, 64×36:']);
    expect((await call('view_frames', { video: 'clip.mp4', frames: 54 })).texts).toHaveLength(1);
    expect((await call('view_frames', { video: 'clip.mp4', times: 1, maxEdge: 0 })).texts[0]).toMatch(/^Frame #31 /);
  });

  it('sends no more images than Claude Code would let through', async () => {
    await makeClip(dir, 'big.mp4', { frames: 20, output: ['-vf', 'scale=1280:720'] });
    const { isError, texts } = await call('view_frames', { video: 'big.mp4', everyFrame: true });
    expect(isError).toBe(true);
    expect(texts[0]).toMatch(/^That is 20 frames, and one answer holds 16 at 1280×720/);
    expect((await call('view_frames', { video: 'big.mp4', everyFrame: true, maxEdge: 640 })).images).toHaveLength(20);
  });

  it('saves frames where it is told to', async () => {
    const { texts } = await call('save_frames', { video: 'clip.mp4', folder: 'out/frames', start: 1, end: '0:01.100', format: 'png' });
    expect(JSON.parse(texts[0]!)).toEqual({
      folder: join(dir, 'out/frames'),
      manifest: join(dir, 'out/frames/manifest.json'),
      saved: 4,
      first: 'clip_031_00h00m01s000.png',
      last: 'clip_034_00h00m01s100.png',
    });
    expect(await readdir(join(dir, 'out/frames'))).toHaveLength(5);
    expect(JSON.parse(await readFile(join(dir, 'out/frames/manifest.json'), 'utf8'))).toMatchObject({ generator: 'GitFrame' });
  });

  it('tells Claude what to change', async () => {
    const refusals: ReadonlyArray<[string, object, RegExp]> = [
      ['clip_info', {}, /^video is missing/],
      ['clip_info', { video: 'none.mp4' }, /^No such file/],
      ['clip_info', { video: 'clip.mp4', path: 'x' }, /^There is no path here: this takes video, cutFrame/],
      ['clip_info', { video: 'clip.mp4', cutFrame: 'both' }, /^cutFrame has to be one of dropped, counted/],
      ['view_frames', { video: 'clip.mp4' }, /^Say which frames/],
      ['view_frames', { video: 'clip.mp4', count: 1.5 }, /^count has to be of type integer/],
      ['view_frames', { video: 'clip.mp4', count: 0 }, /^count has to be 1 or more$/],
      ['contact_sheet', { video: 'clip.mp4', maxEdge: 9000 }, /^maxEdge has to be 200 or more, and 2576 at most/],
      ['save_frames', { video: 'clip.mp4', count: 1 }, /^folder is missing/],
    ];
    for (const [name, args, message] of refusals) {
      const { isError, texts } = await call(name, args);
      expect(isError).toBe(true);
      expect(texts[0]).toMatch(message);
    }
  });
});
