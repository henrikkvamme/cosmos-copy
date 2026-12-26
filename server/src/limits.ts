// How much one person may store, and how much of the disk stays free.
//
//   VAULT_LIMIT_MB         the limit of one vault, default 1024
//   VAULT_LIMIT_OVERRIDES  other limits, as "<owner id>=<MB>", separated by commas
//   VAULT_MIN_FREE_GB      nothing is saved while the disk has less than this free, default 20

import { statfs } from "node:fs/promises";

type Log = (fields: Record<string, unknown>) => void;

const MB = 1024 * 1024;

export interface VaultLimits {
  defaultBytes: number;
  overrides: Map<string, number>;
  minFreeBytes: number;
}

function positive(value: string | undefined, fallback: number): number {
  const number = value === undefined || value.trim() === "" ? Number.NaN : Number(value);
  return Number.isFinite(number) && number >= 0 ? number : fallback;
}

export function readLimits(env: NodeJS.ProcessEnv, log: Log): VaultLimits {
  const overrides = new Map<string, number>();
  for (const part of (env.VAULT_LIMIT_OVERRIDES ?? "").split(",").map((text) => text.trim()).filter(Boolean)) {
    const match = /^([A-Za-z0-9_-]{1,64})\s*[=:]\s*(\d+)$/.exec(part);
    // A typing error must not stop the server, but it must be seen: that person gets the default limit.
    if (match) overrides.set(match[1]!, Number(match[2]) * MB);
    else log({ level: "error", event: "vault_limit_override_ignored", length: part.length });
  }
  return {
    defaultBytes: positive(env.VAULT_LIMIT_MB, 1024) * MB,
    overrides,
    minFreeBytes: positive(env.VAULT_MIN_FREE_GB, 20) * 1024 * MB,
  };
}

/** Tells whether the disk of a directory still has room. It writes one log line when that changes. */
export class DiskGuard {
  private low = false;

  constructor(
    dir: string,
    private readonly minFreeBytes: number,
    private readonly log: Log,
    private readonly freeBytes: () => Promise<number> = async () => {
      const { bavail, bsize } = await statfs(dir);
      return bavail * bsize;
    },
  ) {}

  async hasRoom(): Promise<boolean> {
    if (this.minFreeBytes <= 0) return true;
    let free: number;
    try {
      free = await this.freeBytes();
    } catch (error) {
      // No number is no reason to refuse: a full disk also fails the write itself.
      this.log({ level: "error", event: "disk_check_failed", error: (error as Error).message });
      return true;
    }
    const low = free < this.minFreeBytes;
    if (low !== this.low) {
      this.low = low;
      const gb = (bytes: number) => Math.round((bytes / 1024 / MB) * 10) / 10;
      this.log({ ...(low ? { level: "error" } : {}), event: low ? "vault_disk_low" : "vault_disk_ok", freeGb: gb(free), minFreeGb: gb(this.minFreeBytes) });
    }
    return !low;
  }
}
