#!/usr/bin/env node
/**
 * The command-line tool as an MCP server on standard input and output, so that
 * Claude Code gets frames back as images. `.mcp.json` starts it. It has no
 * dependencies, so it runs from a fresh clone before any install.
 */

import { resolve } from 'node:path';
import { createInterface } from 'node:readline';

import { IMAGE_FORMATS } from '../lib/format.ts';
import { fitToMaxEdge } from '../lib/scale.ts';
import type { FailedFrame } from '../lib/script.ts';
import { DEFAULT_SHEET_FRAMES, MAX_SHEET_FRAMES, SHEET_MAX_EDGE } from '../lib/sheet.ts';
import { formatTimecode } from '../lib/time.ts';
import { type Clip, openClip } from './clip.ts';
import { readFrames, saveFrames } from './frames.ts';
import { type Selection, UsageError, pickFrames } from './pick.ts';
import { contactSheet } from './sheet.ts';

/** The protocol without a handshake, and the latest one with. */
const MODERN = '2026-07-28';
const LEGACY = '2025-11-25';
const VERSION_KEY = 'io.modelcontextprotocol/protocolVersion';
const SERVER = { name: 'gitframe', title: 'GitFrame', version: '1.0.0' };
const INSTRUCTIONS =
  'Look inside video files: clip_info for a video\'s facts, contact_sheet to skim it, view_frames to see chosen frames, save_frames to write them to disk. Frame numbers count from 1 and are the same in every tool and in the GitFrame app.';

/** Images one answer may hold, in tokens. Claude Code allows a tool 25,000 before it cuts the answer short. */
const MAX_IMAGE_TOKENS = 20_000;
/** What an image costs Claude: a token for each square of this many pixels. */
const PATCH = 28;
const VIEW_MAX_EDGE = 1280;
const VIEW_QUALITY = 85;

type Content = { readonly type: 'text'; readonly text: string } | { readonly type: 'image'; readonly data: string; readonly mimeType: string };
type Arguments = Readonly<Record<string, unknown>>;

interface Property {
  readonly type: string | readonly string[];
  readonly description: string;
  readonly enum?: readonly string[];
  readonly minimum?: number;
  readonly maximum?: number;
}

interface Tool {
  readonly description: string;
  readonly properties: Readonly<Record<string, Property>>;
  readonly required: readonly string[];
  readonly readOnly: boolean;
  run(clip: Clip, args: Arguments, signal: AbortSignal, cwd: string): Promise<Content[]>;
}

const VIDEO: Readonly<Record<string, Property>> = {
  video: { type: 'string', description: 'Path to the video file' },
  cutFrame: {
    type: 'string',
    enum: ['dropped', 'counted'],
    description:
      'Numbering for a video trimmed part-way into a frame (clip_info gives a cutFrame): "dropped" (default) as ffmpeg and Chromium number it, "counted" as Safari and the iPhone do, one higher',
  },
};
const SELECTION: Readonly<Record<string, Property>> = {
  frames: { type: ['string', 'integer'], description: 'Frame numbers from 1, and ranges: "1,54,100-120"' },
  times: { type: ['string', 'number'], description: 'Seconds or timecodes, for the frame on show at each: "1.5,0:02.500"' },
  count: { type: 'integer', minimum: 1, description: 'This many frames, spread evenly over the range' },
  interval: { type: 'number', description: 'One frame every so many seconds of the range' },
  everyFrame: { type: 'boolean', description: 'Every frame of the range, which a start or end on its own also means' },
  start: { type: ['string', 'number'], description: 'Start of the range, in seconds or as a timecode; the start of the video if left out' },
  end: { type: ['string', 'number'], description: 'End of the range, whose frame is included; the end of the video if left out' },
};
const WAYS = ['frames', 'times', 'count', 'interval', 'everyFrame'];

const TOOLS: Readonly<Record<string, Tool>> = {
  clip_info: {
    description: 'Get a video\'s facts: duration, size, frame rate, number of frames, codec, and whether its frames are evenly spaced.',
    properties: VIDEO,
    required: ['video'],
    readOnly: true,
    run: async (clip) => [json(clip.facts)],
  },
  contact_sheet: {
    description: `Skim a video in one image: a grid of small frames, each marked with its frame number and time. Shows ${DEFAULT_SHEET_FRAMES} frames spread over the video, or the ones asked for, up to ${MAX_SHEET_FRAMES}. Then use view_frames for a closer look.`,
    properties: {
      ...VIDEO,
      ...SELECTION,
      maxEdge: { type: 'integer', minimum: 200, maximum: 2576, description: `Longest edge of the sheet in pixels (default ${SHEET_MAX_EDGE})` },
    },
    required: ['video'],
    readOnly: true,
    run: async (clip, args, signal) => {
      const selection = selectionFrom(args);
      const chosen = WAYS.some((way) => args[way] !== undefined);
      const indices = pickFrames(clip, chosen ? selection : { ...selection, count: DEFAULT_SHEET_FRAMES });
      const sheet = await contactSheet(clip, indices, args.maxEdge === undefined ? {} : { maxEdge: args.maxEdge as number }, signal);
      return [
        image(sheet.bytes, sheet.mime),
        { type: 'text', text: `${sheet.frames.length} of ${clip.facts.frameCount} frames of ${clip.facts.name}, left to right and top to bottom: ${sheet.frames.map(label).join(', ')}` },
        ...missing(sheet.failed),
      ];
    },
  },
  view_frames: {
    description: `See chosen frames of a video, as images. One answer holds about ${Math.floor(MAX_IMAGE_TOKENS / tokensFor({ width: VIEW_MAX_EDGE, height: 720 }))} frames at the default size, and more of them smaller.`,
    properties: {
      ...VIDEO,
      ...SELECTION,
      maxEdge: { type: 'integer', minimum: 0, description: `Longest edge of each image in pixels (default ${VIEW_MAX_EDGE}); 0 keeps the original size` },
    },
    required: ['video'],
    readOnly: true,
    run: async (clip, args, signal) => {
      const maxEdge = (args.maxEdge as number | undefined) ?? VIEW_MAX_EDGE;
      const indices = pickFrames(clip, selectionFrom(args));
      const size = fitToMaxEdge(clip.facts, maxEdge);
      const most = Math.max(1, Math.floor(MAX_IMAGE_TOKENS / tokensFor(size)));
      if (indices.length > most) {
        throw new UsageError(
          `That is ${indices.length} frames, and one answer holds ${most} at ${size.width}×${size.height}. Ask for fewer or a smaller maxEdge, use contact_sheet, or write them to disk with save_frames`,
        );
      }
      const { frames, failed } = await readFrames(clip, indices, { format: 'jpeg', quality: VIEW_QUALITY, maxEdge }, signal);
      return [
        ...frames.flatMap(({ facts, bytes }): Content[] => [
          { type: 'text', text: `Frame ${label(facts)} of ${facts.frameCount}, ${facts.width}×${facts.height}:` },
          image(bytes, facts.mime),
        ]),
        ...missing(failed),
      ];
    },
  },
  save_frames: {
    description:
      'Save frames of a video as image files, as many as asked for, named by video, frame number and time, with a manifest.json describing them. A folder that already has frames from here keeps them.',
    properties: {
      ...VIDEO,
      ...SELECTION,
      folder: { type: 'string', description: 'Where to save them; created if need be' },
      format: { type: 'string', enum: IMAGE_FORMATS.map(({ id }) => id), description: 'Image format (default jpeg)' },
      quality: { type: 'integer', minimum: 1, maximum: 100, description: 'Percent, for jpeg and webp (default 85)' },
      maxEdge: { type: 'integer', minimum: 0, description: 'Longest edge of each image in pixels; 0 (default) keeps the original size' },
    },
    required: ['video', 'folder'],
    readOnly: false,
    run: async (clip, args, signal, cwd) => {
      const settings = {
        format: (args.format as string | undefined) ?? 'jpeg',
        quality: (args.quality as number | undefined) ?? 85,
        maxEdge: (args.maxEdge as number | undefined) ?? 0,
      };
      const folder = resolve(cwd, args.folder as string);
      const { files, failed, ...where } = await saveFrames(clip, pickFrames(clip, selectionFrom(args)), settings, folder, signal);
      return [json({ ...where, saved: files.length, first: files[0]?.file, last: files.at(-1)?.file }), ...missing(failed)];
    },
  },
};

const json = (value: unknown): Content => ({ type: 'text', text: JSON.stringify(value) });
const image = (bytes: Buffer, mimeType: string): Content => ({ type: 'image', data: bytes.toString('base64'), mimeType });
const label = (frame: { frameNumber: number; startTime: number }): string => `#${frame.frameNumber} at ${formatTimecode(frame.startTime)}`;

function missing(failed: readonly FailedFrame[]): Content[] {
  if (failed.length === 0) return [];
  return [{ type: 'text', text: `Could not be decoded: ${failed.map(label).join(', ')} (${failed[0]!.message})` }];
}

function tokensFor({ width, height }: { width: number; height: number }): number {
  return Math.ceil(width / PATCH) * Math.ceil(height / PATCH);
}

function selectionFrom(args: Arguments): Selection {
  const text = (name: string): string | undefined => (args[name] === undefined ? undefined : String(args[name]));
  return {
    frames: text('frames'),
    times: text('times'),
    count: args.count as number | undefined,
    interval: args.interval as number | undefined,
    everyFrame: args.everyFrame as boolean | undefined,
    start: text('start'),
    end: text('end'),
  };
}

function inputSchema({ properties, required }: Tool): object {
  return { type: 'object', properties, required, additionalProperties: false };
}

/** Hold arguments to a tool's schema, as far as these schemas go. */
function checkArguments({ properties, required }: Tool, args: Arguments): void {
  for (const name of required) if (args[name] === undefined) throw new UsageError(`${name} is missing`);
  for (const [name, value] of Object.entries(args)) {
    const property = properties[name];
    if (!property) throw new UsageError(`There is no ${name} here: this takes ${Object.keys(properties).join(', ')}`);
    const types = [property.type].flat();
    const fits = types.some((type) => (type === 'integer' ? Number.isInteger(value) : typeof value === type));
    if (!fits) throw new UsageError(`${name} has to be of type ${types.join(' or ')}`);
    if (property.enum && !property.enum.includes(value as string)) throw new UsageError(`${name} has to be one of ${property.enum.join(', ')}`);
    if (typeof value === 'number' && (value < (property.minimum ?? -Infinity) || value > (property.maximum ?? Infinity))) {
      throw new UsageError(`${name} has to be ${property.minimum} or more${property.maximum === undefined ? '' : `, and ${property.maximum} at most`}`);
    }
  }
}

interface Message {
  readonly id?: string | number;
  readonly method?: string;
  readonly params?: Readonly<Record<string, unknown>> & { readonly _meta?: Readonly<Record<string, unknown>> };
}

class ProtocolError extends Error {
  readonly code: number;
  readonly data: unknown;

  constructor(code: number, message: string, data?: unknown) {
    super(message);
    this.code = code;
    this.data = data;
  }
}

/** Answers messages one at a time or several at once. `cwd` is what relative paths are relative to. */
export class McpServer {
  private readonly cwd: string;
  private readonly running = new Map<string | number, AbortController>();

  constructor(cwd: string) {
    this.cwd = cwd;
  }

  /** The reply to a message, or null when it gets none. */
  async handle(message: Message): Promise<object | null> {
    const { id, method, params = {} } = message;
    if (method === 'notifications/cancelled') this.running.get(params.requestId as string | number)?.abort();
    // A notification, or a reply to a request this server never makes.
    if (id === undefined || method === undefined) return null;

    const controller = new AbortController();
    this.running.set(id, controller);
    try {
      const result = await this.answer(method, params, controller.signal);
      return controller.signal.aborted ? null : { jsonrpc: '2.0', id, result: { resultType: 'complete', ...result } };
    } catch (error) {
      if (controller.signal.aborted) return null;
      const { code = -32603, message: text, data } = error as Partial<ProtocolError>;
      return { jsonrpc: '2.0', id, error: { code: typeof code === 'number' ? code : -32603, message: text, ...(data ? { data } : {}) } };
    } finally {
      this.running.delete(id);
    }
  }

  /** Stop everything under way. */
  close(): void {
    for (const controller of this.running.values()) controller.abort();
  }

  private async answer(method: string, params: NonNullable<Message['params']>, signal: AbortSignal): Promise<object> {
    const version = params._meta?.[VERSION_KEY];
    if (version !== undefined && version !== MODERN) {
      throw new ProtocolError(-32022, 'Unsupported protocol version', { supported: [MODERN, LEGACY], requested: version });
    }
    const cacheable = { ttlMs: 3_600_000, cacheScope: 'public' };
    switch (method) {
      case 'server/discover':
        return {
          supportedVersions: [MODERN],
          capabilities: { tools: {} },
          instructions: INSTRUCTIONS,
          _meta: { 'io.modelcontextprotocol/serverInfo': SERVER },
          ...cacheable,
        };
      // From clients that still open with a handshake.
      case 'initialize':
        return { protocolVersion: LEGACY, capabilities: { tools: {} }, serverInfo: SERVER, instructions: INSTRUCTIONS };
      case 'ping':
        return {};
      case 'tools/list':
        return {
          tools: Object.entries(TOOLS).map(([name, tool]) => ({
            name,
            description: tool.description,
            inputSchema: inputSchema(tool),
            annotations: { readOnlyHint: tool.readOnly, destructiveHint: false, openWorldHint: false },
          })),
          ...cacheable,
        };
      case 'tools/call':
        return this.call(params, signal);
      default:
        throw new ProtocolError(-32601, `Method not found: ${method}`);
    }
  }

  private async call({ name, arguments: args = {} }: Readonly<Record<string, unknown>>, signal: AbortSignal): Promise<object> {
    const tool = Object.hasOwn(TOOLS, String(name)) ? TOOLS[String(name)] : undefined;
    if (!tool) throw new ProtocolError(-32602, `Unknown tool: ${name}`);
    try {
      checkArguments(tool, args as Arguments);
      const { video, cutFrame } = args as { video: string; cutFrame?: 'dropped' | 'counted' };
      const clip = await openClip(resolve(this.cwd, video), cutFrame);
      return { content: await tool.run(clip, args as Arguments, signal, this.cwd) };
    } catch (error) {
      // For Claude to read and act on, unlike an error in the protocol.
      return { content: [{ type: 'text', text: (error as Error).message }], isError: true };
    }
  }
}

/* c8 ignore start -- the process around McpServer, run for real in test/mcp.test.ts */
if (import.meta.main) {
  const server = new McpServer(process.env.CLAUDE_PROJECT_DIR ?? process.cwd());
  const send = (reply: object | null): void => {
    if (reply) process.stdout.write(`${JSON.stringify(reply)}\n`);
  };
  const lines = createInterface({ input: process.stdin });
  lines.on('line', (line) => {
    if (line.trim() === '') return;
    let message: Message;
    try {
      message = JSON.parse(line) as Message;
    } catch {
      send({ jsonrpc: '2.0', id: null, error: { code: -32700, message: 'Parse error' } });
      return;
    }
    void server.handle(message).then(send);
  });
  // The client closes standard input when it is done with the server.
  lines.on('close', () => {
    server.close();
    process.exitCode = 0;
  });
}
/* c8 ignore stop */
