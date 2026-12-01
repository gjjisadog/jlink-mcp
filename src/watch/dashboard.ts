import { randomBytes } from "node:crypto";
import { createServer, Server } from "node:http";
import { GDBClient } from "../gdb/gdb-client";
import { ProbeBackend } from "../probe/backend";
import { SvdRegistry } from "../svd";
import { watchPage } from "./page";

export type WatchItem = { kind: "var" | "svd"; name: string };
const variablePath = /^[A-Za-z_]\w*(?:(?:::|\.)[A-Za-z_]\w*|\[\d+\])*$/;
const registerPath = /^[\w-]+\.[\w.\[\]-]+$/;

export class WatchDashboard {
  private http?: Server;
  private opening?: Promise<string>;
  private sampling = false;
  private lastRegisters?: { session: number; time: number; values: Record<string, string> };
  private readonly token = randomBytes(24).toString("hex");

  constructor(private readonly gdb: GDBClient, private readonly probe: ProbeBackend,
    private readonly getSvd: () => SvdRegistry) {}

  open(): Promise<string> {
    if (this.opening) return this.opening;
    this.opening = new Promise<string>((resolve, reject) => {
      const http = this.http = createServer(async (req, res) => {
        const address = http.address();
        if (!address || typeof address === "string") return res.writeHead(503).end();
        const host = "127.0.0.1:" + address.port;
        res.setHeader("Cache-Control", "no-store");
        res.setHeader("Referrer-Policy", "no-referrer");
        res.setHeader("X-Content-Type-Options", "nosniff");
        if (req.headers.host !== host || (req.headers.origin && req.headers.origin !== "http://" + host)) {
          return res.writeHead(403).end();
        }
        if (req.method !== "GET") return res.writeHead(405).end();
        if (req.url === "/") {
          const nonce = randomBytes(16).toString("hex");
          res.setHeader("Content-Security-Policy", `default-src 'none'; script-src 'nonce-${nonce}'; style-src 'nonce-${nonce}'; connect-src 'self'; base-uri 'none'; form-action 'none'`);
          return res.writeHead(200, { "Content-Type": "text/html; charset=utf-8" }).end(watchPage.replaceAll("__NONCE__", nonce));
        }
        if (req.url?.split("?", 1)[0] !== "/sample") return res.writeHead(404).end();
        if (req.headers.authorization !== "Bearer " + this.token) return res.writeHead(403).end();
        const url = new URL(req.url, "http://" + host);
        const items: WatchItem[] = [];
        for (const [kind, name] of url.searchParams) {
          if ((kind !== "var" && kind !== "svd") || name.length > 128 || items.length >= 16 ||
              !(kind === "var" ? variablePath : registerPath).test(name) || /\s/.test(name)) return res.writeHead(400).end();
          items.push({ kind, name });
        }
        if (this.sampling) return res.writeHead(429).end();
        this.sampling = true;
        try {
          const data = await this.sample(items);
          res.writeHead(200, { "Content-Type": "application/json" }).end(JSON.stringify(data));
        } catch (error) {
          res.writeHead(503).end(error instanceof Error ? error.message : "Sample unavailable");
        } finally { this.sampling = false; }
      });
      http.once("error", reject);
      http.listen(0, "127.0.0.1", () => {
        const address = http.address();
        if (address && typeof address !== "string") resolve(`http://127.0.0.1:${address.port}/#${this.token}`);
      });
    }).catch(error => { this.opening = undefined; throw error; });
    return this.opening;
  }

  private async arm(retry: boolean): Promise<GDBClient> {
    if (this.probe.type !== "jlink") throw new Error("运行中采样需要 J-Link GDB Server");
    return this.gdb.prepareWatch(retry);
  }

  async sample(items: WatchItem[], retry = false) {
    const session = this.gdb.watchSession;
    const status = this.gdb.getStatus();
    const values: { kind: string; name: string; value?: string; error?: string; time?: number }[] = [];
    let channel: string | undefined;
    let reader: GDBClient | undefined;
    try { reader = await this.arm(retry); }
    catch (e) { channel = e instanceof Error ? e.message : String(e); }
    for (const item of items) {
      try {
        if (!reader) throw new Error(channel);
        let value: string;
        if (item.kind === "var") {
          if (!status.elfFile) throw new Error("请用 gdb_load 加载匹配的 ELF");
          // File scope avoids accidentally reading a stale stack frame on the observer.
          const result = await reader.command(`-data-evaluate-expression "::${item.name}"`, 2000);
          if (!result.success || !result.output) throw new Error(result.error || "变量读取失败");
          value = result.output.length > 1024 ? result.output.slice(0, 1024) + "…" : result.output;
        } else {
          const svd = this.getSvd();
          const dot = item.name.indexOf(".");
          const reg = svd.findRegister(item.name.slice(0, dot), item.name.slice(dot + 1));
          if (!reg) throw new Error(svd.unavailableReason() || "SVD 中没有这个寄存器");
          if (reg.hasReadAction || /^(write-only|writeOnce)$/i.test(reg.access ?? "")) {
            throw new Error("该寄存器只写或读取会产生副作用");
          }
          const unit = ({ 8: "b", 16: "h", 32: "w" } as Record<number, string>)[reg.size];
          if (!unit || reg.address % (reg.size / 8) !== 0) throw new Error("不支持此寄存器的宽度或对齐方式");
          const result = await reader.command(`x/1x${unit} 0x${reg.address.toString(16)}`, 2000);
          const match = /:\s*(0x[\da-f]+)\s*$/im.exec(result.output);
          if (!result.success || !match) throw new Error(result.error || result.output || "寄存器读取失败");
          value = match[1];
        }
        values.push({ ...item, value, time: Date.now() });
      } catch (e) { values.push({ ...item, error: e instanceof Error ? e.message : String(e) }); }
    }
    let registerError: string | undefined;
    if (this.gdb.getStatus().targetState === "halted") {
      const result = await this.gdb.readStoppedRegisters();
      const values = result.success && this.probe.parseRegisters(result.output);
      if (values) this.lastRegisters = { session, time: Date.now(), values };
      else registerError = result.error || "未读到 CPU 寄存器";
    }
    if (session !== this.gdb.watchSession) throw new Error("调试会话已变更");
    const saved = this.lastRegisters?.session === session ? this.lastRegisters : undefined;
    return { session, device: this.probe.getDeviceName(), gdb: this.gdb.getStatus(), channel, values,
      registers: saved?.values ?? null, registerTime: saved?.time, registerError, time: Date.now() };
  }

  close(): void {
    this.http?.close();
    this.http?.closeAllConnections();
    this.opening = undefined;
  }
}
