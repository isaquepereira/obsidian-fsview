// Minimal ambient declarations for the subset of Node's fs/path/os APIs this
// plugin uses. Obsidian's own review environment doesn't install @types/node
// (Node/Electron access is desktop-only, not every plugin needs it), which
// otherwise makes every fs/path/os-derived value resolve as `any`. These
// declarations merge harmlessly with the real @types/node when it IS present
// (e.g. in local dev) since the signatures match.

declare module "fs" {
  export interface Dirent {
    name: string;
    isDirectory(): boolean;
    isFile(): boolean;
  }

  export interface Stats {
    size: number;
    mtime: Date;
    birthtime: Date;
    isDirectory(): boolean;
    isFile(): boolean;
  }

  export function existsSync(path: string): boolean;
  export function statSync(path: string): Stats;
  export function readdirSync(path: string, options: { withFileTypes: true }): Dirent[];
}

declare module "path" {
  export function join(...paths: string[]): string;
  export function basename(path: string): string;
  export function extname(path: string): string;
}

declare module "os" {
  export function homedir(): string;
}
