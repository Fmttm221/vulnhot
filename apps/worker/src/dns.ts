/**
 * Termux/Android 的系统解析器会偶发失效（getaddrinfo ENOTFOUND），
 * 但直连公共 DNS 仍然可用。这里把 undici 的全局调度器换成自带
 * resolver 的 Agent，避免抓取任务因为系统 DNS 挂掉而整体失败。
 */
import { lookup as sysLookup } from "node:dns";
import { Resolver } from "node:dns/promises";
import { Agent, setGlobalDispatcher } from "undici";

const SERVERS = (process.env.DNS_SERVERS ?? "1.1.1.1,8.8.8.8")
  .split(",")
  .map((s) => s.trim())
  .filter(Boolean);

const resolver = new Resolver();
resolver.setServers(SERVERS);

type LookupOptions = { all?: boolean; family?: number };
type LookupCallback = (err: NodeJS.ErrnoException | null, address?: unknown, family?: number) => void;

function customLookup(hostname: string, options: LookupOptions, callback: LookupCallback): void {
  if (/^\d+\.\d+\.\d+\.\d+$/.test(hostname) || hostname === "localhost") {
    sysLookup(hostname, options as never, callback as never);
    return;
  }
  resolver.resolve4(hostname).then(
    (addrs) => {
      if (!addrs.length) {
        const err = new Error(`ENOTFOUND ${hostname}`) as NodeJS.ErrnoException;
        err.code = "ENOTFOUND";
        callback(err);
        return;
      }
      if (options?.all) {
        callback(null, addrs.map((a) => ({ address: a, family: 4 })));
      } else {
        callback(null, addrs[0], 4);
      }
    },
    () => {
      // 公共 DNS 也失败时退回系统解析器，保持原行为
      sysLookup(hostname, options as never, callback as never);
    },
  );
}

let installed = false;

export function installDnsDispatcher(): void {
  if (installed) return;
  installed = true;
  setGlobalDispatcher(
    new Agent({
      connect: { lookup: customLookup as never },
      keepAliveTimeout: 30_000,
    }),
  );
  console.log(`[dns] undici dispatcher installed (servers=${SERVERS.join(",")})`);
}
