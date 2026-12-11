import { describe, expect, test } from "bun:test";
import { spawnSync } from "node:child_process";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import {
  ORBIT_CONNECT_TIMEOUT_MS,
  ORBIT_DEFAULT_HTTP_IDLE_TIMEOUT_MS,
  ORBIT_POOL_KEEP_ALIVE_MAX_TIMEOUT_MS,
  ORBIT_POOL_KEEP_ALIVE_TIMEOUT_MS,
  ORBIT_TCP_KEEP_ALIVE_DELAY_MS,
  createOrbitHttpDispatcher,
  installOrbitHttpDispatcher,
  parseMacSystemProxy,
  parseWindowsSystemProxy,
} from "../scripts/pi-runtime/http.ts";
import { configureHttpDispatcher } from "../node_modules/@earendil-works/pi-coding-agent/dist/core/http-dispatcher.js";
import { SettingsManager } from "../node_modules/@earendil-works/pi-coding-agent/dist/core/settings-manager.js";

describe("Orbit Pi runtime HTTP and proxy hardening", () => {
  test("parses Windows Internet Settings registry proxy formats", () => {
    const enabled = `
HKEY_CURRENT_USER\\Software\\Microsoft\\Windows\\CurrentVersion\\Internet Settings
    ProxyEnable    REG_DWORD    0x1
    ProxyServer    REG_SZ    127.0.0.1:7897
    ProxyOverride    REG_SZ    localhost;127.*;192.168.*;*.local;<local>
`;
    expect(parseWindowsSystemProxy(enabled)).toEqual({
      httpProxy: "http://127.0.0.1:7897",
      httpsProxy: "http://127.0.0.1:7897",
      noProxy: "localhost,127.0.0.1,::1,.local",
    });

    const disabled = enabled.replace("0x1", "0x0");
    expect(parseWindowsSystemProxy(disabled)).toBeUndefined();

    const perScheme = `
    ProxyEnable    REG_DWORD    0x1
    ProxyServer    REG_SZ    http=127.0.0.1:7890;https=127.0.0.1:7891;socks=127.0.0.1:7892
`;
    expect(parseWindowsSystemProxy(perScheme)).toEqual({
      httpProxy: "http://127.0.0.1:7890",
      httpsProxy: "http://127.0.0.1:7891",
      noProxy: "localhost,127.0.0.1,::1",
    });

    const socksOnly = `
    ProxyEnable    REG_DWORD    0x1
    ProxyServer    REG_SZ    socks=127.0.0.1:1080
`;
    expect(parseWindowsSystemProxy(socksOnly)).toBeUndefined();
  });

  test("parses macOS scutil --proxy output", () => {
    const scutil = `
<dictionary> {
  ExceptionsList : <array> {
    0 : 127.0.0.1
    1 : localhost
    2 : *.local
    3 : corp.internal
  }
  HTTPEnable : 1
  HTTPPort : 7897
  HTTPProxy : 127.0.0.1
  HTTPSEnable : 1
  HTTPSPort : 7897
  HTTPSProxy : 127.0.0.1
}
`;
    expect(parseMacSystemProxy(scutil)).toEqual({
      httpProxy: "http://127.0.0.1:7897",
      httpsProxy: "http://127.0.0.1:7897",
      noProxy: "localhost,127.0.0.1,::1,.local,corp.internal",
    });

    const off = scutil.replace("HTTPEnable : 1", "HTTPEnable : 0").replace("HTTPSEnable : 1", "HTTPSEnable : 0");
    expect(parseMacSystemProxy(off)).toBeUndefined();
  });

  test("raises unset HTTP idle timeout to 15 minutes while respecting explicit user settings", () => {
    const dir = mkdtempSync(join(tmpdir(), "orbit-pi-http-test-"));
    try {
      installOrbitHttpDispatcher({ agentDir: dir });

      const unsetSettings = SettingsManager.create(dir, dir, { projectTrusted: false });
      expect(unsetSettings.getHttpIdleTimeoutMs()).toBe(ORBIT_DEFAULT_HTTP_IDLE_TIMEOUT_MS);
      expect(ORBIT_DEFAULT_HTTP_IDLE_TIMEOUT_MS).toBe(900_000);

      writeFileSync(join(dir, "settings.json"), JSON.stringify({ httpIdleTimeoutMs: 120_000 }));
      const explicitSettings = SettingsManager.create(dir, dir, { projectTrusted: false });
      expect(explicitSettings.getHttpIdleTimeoutMs()).toBe(120_000);

      writeFileSync(join(dir, "settings.json"), JSON.stringify({ httpIdleTimeoutMs: "disabled" }));
      const disabledSettings = SettingsManager.create(dir, dir, { projectTrusted: false });
      expect(disabledSettings.getHttpIdleTimeoutMs()).toBe(0);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test("preserves Orbit fetch wrapper across Pi configureHttpDispatcher calls and builds hardened dispatcher", async () => {
    const dir = mkdtempSync(join(tmpdir(), "orbit-pi-http-fetch-"));
    try {
      installOrbitHttpDispatcher({ agentDir: dir });
      const orbitFetch = globalThis.fetch;
      configureHttpDispatcher(300_000);
      expect(globalThis.fetch).toBe(orbitFetch);

      const dispatcher = createOrbitHttpDispatcher(ORBIT_DEFAULT_HTTP_IDLE_TIMEOUT_MS, {
        httpProxy: "http://127.0.0.1:7897",
        httpsProxy: "http://127.0.0.1:7897",
        noProxy: "localhost,127.0.0.1,::1",
      });
      expect(ORBIT_CONNECT_TIMEOUT_MS).toBe(30_000);
      expect(ORBIT_TCP_KEEP_ALIVE_DELAY_MS).toBe(15_000);
      expect(ORBIT_POOL_KEEP_ALIVE_TIMEOUT_MS).toBe(10_000);
      expect(ORBIT_POOL_KEEP_ALIVE_MAX_TIMEOUT_MS).toBe(15_000);
      await (dispatcher as { close?: () => Promise<void> }).close?.();
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test("routes Node globalThis.fetch through settings.json httpProxy in a real Node subprocess", () => {
    const dir = mkdtempSync(join(tmpdir(), "orbit-pi-http-e2e-"));
    try {
      const httpModuleUrl = new URL("../scripts/pi-runtime/http.ts", import.meta.url).href;
      const script = `
        import http from "node:http";
        import net from "node:net";
        import { writeFileSync } from "node:fs";
        import { join } from "node:path";
        import { installOrbitHttpDispatcher } from ${JSON.stringify(httpModuleUrl)};

        const agentDir = process.argv[1];
        const target = http.createServer((_req, res) => {
          res.writeHead(200, { "content-type": "application/json" });
          res.end(JSON.stringify({ ok: true, via: "tunneled-origin" }));
        });
        await new Promise(resolve => target.listen(0, "127.0.0.1", resolve));
        const targetAddr = target.address();
        const targetPort = typeof targetAddr === "object" && targetAddr ? targetAddr.port : 0;

        let connectedAuthority = "";
        const proxy = http.createServer();
        proxy.on("connect", (req, clientSocket, head) => {
          connectedAuthority = req.url ?? "";
          const upstream = net.connect(targetPort, "127.0.0.1", () => {
            clientSocket.write("HTTP/1.1 200 Connection Established\\r\\n\\r\\n");
            if (head.length > 0) upstream.write(head);
            upstream.pipe(clientSocket);
            clientSocket.pipe(upstream);
          });
        });
        await new Promise(resolve => proxy.listen(0, "127.0.0.1", resolve));
        const proxyAddr = proxy.address();
        const proxyPort = typeof proxyAddr === "object" && proxyAddr ? proxyAddr.port : 0;

        writeFileSync(join(agentDir, "settings.json"), JSON.stringify({ httpProxy: \`http://127.0.0.1:\${proxyPort}\` }));
        installOrbitHttpDispatcher({ agentDir });

        try {
          const res = await globalThis.fetch("http://orbit-proxy-probe.example/v1beta/interactions");
          const body = await res.json();
          process.stdout.write(JSON.stringify({ mode: "tunneled", status: res.status, body, connectedAuthority }));
        } catch (err) {
          const cause = err && typeof err === "object" && "cause" in err ? err.cause : undefined;
          // Network-isolated sandboxes block outbound TCP connect() with EACCES/EPERM;
          // dialing 127.0.0.1:<proxyPort> instead of DNS-resolving orbit-proxy-probe.example
          // still proves settings.json httpProxy was applied to globalThis.fetch.
          if (cause && (cause.code === "EACCES" || cause.code === "EPERM") && cause.address === "127.0.0.1" && cause.port === proxyPort) {
            process.stdout.write(JSON.stringify({ mode: "sandbox-dialed-proxy", port: cause.port, proxyPort }));
          } else {
            throw err;
          }
        } finally {
          proxy.close();
          target.close();
        }
      `;
      const result = spawnSync(
        "node",
        ["--input-type=module", "-e", script, dir],
        {
          cwd: resolve(import.meta.dirname, ".."),
          env: {
            ...process.env,
            HTTP_PROXY: "",
            HTTPS_PROXY: "",
            ALL_PROXY: "",
            http_proxy: "",
            https_proxy: "",
            all_proxy: "",
            NO_PROXY: "localhost,127.0.0.1",
            ORBIT_DISABLE_SYSTEM_PROXY: "1",
          },
          encoding: "utf8",
          timeout: 15_000,
        },
      );
      if (result.status !== 0) {
        throw new Error(`Node proxy e2e failed (${result.status}): ${result.stderr || result.stdout}`);
      }
      const output = JSON.parse(result.stdout.trim()) as
        | { mode: "tunneled"; status: number; body: { ok: boolean; via: string }; connectedAuthority: string }
        | { mode: "sandbox-dialed-proxy"; port: number; proxyPort: number };
      if (output.mode === "tunneled") {
        expect(output.status).toBe(200);
        expect(output.body).toEqual({ ok: true, via: "tunneled-origin" });
        expect(output.connectedAuthority).toBe("orbit-proxy-probe.example:80");
      } else {
        expect(output.port).toBe(output.proxyPort);
        expect(output.proxyPort).toBeGreaterThan(0);
      }
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
