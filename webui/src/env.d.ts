/// <reference types="vite/client" />

declare module "node:fs" {
  export function readFileSync(path: string, encoding: string): string;
}

declare module "node:path" {
  export function resolve(...paths: string[]): string;
}

declare var process: {
  cwd(): string;
};

declare module "*?raw" {
  const content: string;
  export default content;
}
