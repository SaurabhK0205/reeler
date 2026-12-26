declare module 'cloudflare:node' {
  import type { Server } from 'node:http';
  export function httpServerHandler<Env = unknown, Ctx = unknown>(
    server: Server,
  ): { fetch(request: Request, env: Env, ctx: Ctx): Promise<Response> };
}
