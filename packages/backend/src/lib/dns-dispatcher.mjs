// 统一的出站 DNS 补丁。
//
// Termux 的系统解析器会整片失效（getaddrinfo ENOTFOUND），但公共 DNS 仍可用。
// 这里把 undici 的全局 dispatcher 换成自带 resolver 的 Agent：先问公共 DNS，
// 失败再回落系统解析。worker 与 llm-gateway 都 import 本文件，不要各自再写一份。
import { lookup as sysLookup } from "node:dns";
import { Resolver } from "node:dns/promises";
import { Agent, setGlobalDispatcher } from "undici";

const SERVERS = (process.env.DNS_SERVERS ?? "1.1.1.1,8.8.8.8")
  .split(",")
  .map((s) => s.trim())
  .filter(Boolean);

// setServers 只能在模块初始化时调一次：并发解析时再调会抛
// "c-ares failed to set servers: There are pending queries."
const resolver = new Resolver();
resolver.setServers(SERVERS);

const isIPv4 = (h) => /^\d+\.\d+\.\d+\.\d+$/.test(h);

function lookup(hostname, options, callback) {
  if (isIPv4(hostname) || hostname === "localhost") {
    sysLookup(hostname, options, callback);
    return;
  }
  resolver.resolve4(hostname).then(
    (addrs) => {
      if (!addrs.length) {
        const err = Object.assign(new Error(`ENOTFOUND ${hostname}`), { code: "ENOTFOUND" });
        callback(err);
        return;
      }
      if (options && options.all) callback(null, addrs.map((address) => ({ address, family: 4 })));
      else callback(null, addrs[0], 4);
    },
    () => sysLookup(hostname, options, callback),
  );
}

let installed = false;

export function installDnsDispatcher() {
  if (installed) return;
  installed = true;
  setGlobalDispatcher(new Agent({ connect: { lookup }, keepAliveTimeout: 30_000 }));
  console.log(`[dns] undici dispatcher installed (servers=${SERVERS.join(",")})`);
}

export { resolver as dnsResolver };
