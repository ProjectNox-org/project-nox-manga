// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 Project Nox Contributors & Awerkori

export type AuthState = 'ANONYMOUS' | 'AUTH_PENDING' | 'AUTHENTICATED' | 'AUTH_ERROR';

export interface AppUser {
  id: string;
  email?: string;
  role?: string;
  [key: string]: any;
}

declare global {
  const __APP_COMMIT__: string;
  const __APP_BUILT_AT__: string;
  namespace App {
    interface Locals {
      user: AppUser | null;
      role: string | null;
      authState: AuthState;
      authError?: string;
      sessionCache?: any;
      profile?: any;
    }
    interface Platform {
      env?: Record<string, any>;
      context?: { waitUntil?(promise: Promise<unknown>): void };
      ctx?: { waitUntil?(promise: Promise<unknown>): void };
      caches?: CacheStorage & { default?: Cache };
    }
  }
  interface CacheStorage {
    default?: Cache;
  }
  interface Cache {
    purge?(opts: { tags?: string[]; pathPrefixes?: string[] }): Promise<any>;
  }
  interface ExecutionContext {
    waitUntil(promise: Promise<any>): void;
    passThroughOnException?(): void;
    cache?: {
      purge?(opts: { tags?: string[]; pathPrefixes?: string[] }): Promise<any>;
    };
  }
  interface Request {
    cf?: Record<string, any>;
  }
}
export {};
