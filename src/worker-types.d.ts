declare module 'cloudflare:workers' {
  export const env: Record<string, any>;
  export const cache:
    | { purge?(opts: { tags?: string[]; pathPrefixes?: string[] }): Promise<any> }
    | undefined;
}
