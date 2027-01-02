declare module 'cloudflare:node' {
  import type { Server } from 'node:http';
  export function httpServerHandler<Env = unknown, Ctx = unknown>(
    server: Server,
  ): { fetch(request: Request, env: Env, ctx: Ctx): Promise<Response> };
}

declare module 'cloudflare:workers' {
  export interface AlarmInvocationInfo {
    retryCount: number;
    isRetry: boolean;
  }

  export interface DurableObjectId {
    toString(): string;
    equals(other: DurableObjectId): boolean;
    readonly name?: string;
  }

  export interface DurableObjectStub<_T = unknown> {
    readonly id: DurableObjectId;
    readonly name?: string;
    fetch(input: RequestInfo | URL, init?: RequestInit): Promise<Response>;
  }

  export interface DurableObjectNamespace<T = unknown> {
    idFromName(name: string): DurableObjectId;
    idFromString(id: string): DurableObjectId;
    newUniqueId(options?: { jurisdiction?: string }): DurableObjectId;
    get(id: DurableObjectId): DurableObjectStub<T> & T;
    getByName(name: string): DurableObjectStub<T> & T;
  }

  export interface DurableObjectStorage {
    get<T = unknown>(key: string): Promise<T | undefined>;
    put<T = unknown>(key: string, value: T): Promise<void>;
    delete(key: string): Promise<boolean>;
    deleteAll(): Promise<void>;
    getAlarm(): Promise<number | null>;
    setAlarm(scheduledTime: number | Date): Promise<void>;
    deleteAlarm(): Promise<void>;
    transaction<T>(closure: (txn: DurableObjectStorage) => Promise<T>): Promise<T>;
  }

  export interface DurableObjectState {
    readonly id: DurableObjectId;
    readonly storage: DurableObjectStorage;
    waitUntil(promise: Promise<unknown>): void;
    blockConcurrencyWhile<T>(callback: () => Promise<T>): Promise<T>;
  }

  export class DurableObject<Env = unknown> {
    protected readonly ctx: DurableObjectState;
    protected readonly env: Env;
    constructor(ctx: DurableObjectState, env: Env);
  }
}
