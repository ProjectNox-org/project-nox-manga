import fs from 'node:fs';
import path from 'node:path';

const root = path.resolve(path.dirname(new URL(import.meta.url).pathname), '..');

const outputs = [
  {
    file: path.join(root, '.svelte-kit/output/server/index.d.ts'),
    content: `import type { SSRManifest } from '@sveltejs/kit';
export class Server {
  constructor(manifest: SSRManifest);
  init(options: { env: Record<string, any>; read: (file: string) => Promise<ReadableStream | null> }): Promise<void>;
  respond(request: Request, options: any): Promise<Response>;
}
`
  },
  {
    file: path.join(root, '.svelte-kit/cloudflare-tmp/manifest.d.ts'),
    content: `import type { SSRManifest } from '@sveltejs/kit';
export const manifest: SSRManifest & {
  appPath: string;
  assets: Set<string>;
  _: { server_assets: Record<string, any>; [key: string]: any };
};
export const prerendered: Set<string>;
export const base_path: string;
`
  }
];

for (const { file, content } of outputs) {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  if (!fs.existsSync(file) || fs.readFileSync(file, 'utf8') !== content) {
    fs.writeFileSync(file, content, 'utf8');
  }
}
