export interface LockEntry { version?: string; resolved?: string; integrity?: string; link?: boolean; [k: string]: unknown }
export interface RootLock { lockfileVersion: number; packages?: Record<string, LockEntry>; [k: string]: unknown }
export interface FlatPackage { name: string; version?: string; dependencies?: Record<string, string>; devDependencies?: Record<string, string> }
export function stagingLockfile(rootLock: RootLock, flatPkg: FlatPackage): { name: string; version?: string; lockfileVersion: number; requires: true; packages: Record<string, LockEntry> };
