import type { Page } from "@playwright/test";

export interface RecordedApiRequest {
  url: string;
  pathname: string;
  method: string;
  contentType: string;
  bodyBytes: number;
}

export interface OfflineRequestMonitor {
  /** Any HTTP/HTTPS/WS request that attempted to leave the allowed host (localhost or BASE_URL host). */
  externalRequests: string[];
  /** Every request made to `/api/*` on the allowed host. */
  apiRequests: RecordedApiRequest[];
  /** Every request carrying video or binary upload MIME types. */
  videoUploadRequests: RecordedApiRequest[];
}

const LOCAL_HOSTS = new Set(["localhost", "127.0.0.1", "::1", "[::1]"]);

export function getConfiguredBaseUrl(): string {
  return process.env.BASE_URL?.trim() || "http://localhost:5173";
}

export function isRemoteTarget(): boolean {
  const configured = process.env.BASE_URL?.trim();
  if (!configured) return false;
  try {
    return !LOCAL_HOSTS.has(new URL(configured).hostname.toLowerCase());
  } catch {
    return false;
  }
}

function getAllowedHostnames(): Set<string> {
  const configured = process.env.BASE_URL?.trim();
  if (configured) {
    try {
      const host = new URL(configured).hostname.toLowerCase();
      if (!LOCAL_HOSTS.has(host)) {
        // Production target: ONLY the target domain is permitted (zero off-domain leaks)
        return new Set([host]);
      }
    } catch {
      // fall through to local hosts
    }
  }
  return LOCAL_HOSTS;
}

function isAllowedOfflineUrl(rawUrl: string, allowedHosts: ReadonlySet<string>): boolean {
  try {
    const parsed = new URL(rawUrl);
    if (parsed.protocol === "data:" || parsed.protocol === "blob:") return true;
    if (
      parsed.protocol === "http:" ||
      parsed.protocol === "https:" ||
      parsed.protocol === "ws:" ||
      parsed.protocol === "wss:"
    ) {
      return allowedHosts.has(parsed.hostname.toLowerCase());
    }
    return false;
  } catch {
    return false;
  }
}

/**
 * Enforces D-014 offline / single-domain isolation: blocks every request leaving localhost
 * (in local dev) or leaving the `BASE_URL` domain (in `pnpm e2e:prod`), and records all
 * attempted external URLs plus all `/api/*` request sizes and content types.
 */
export async function attachOfflineMonitor(page: Page): Promise<OfflineRequestMonitor> {
  const allowedHosts = getAllowedHostnames();
  const monitor: OfflineRequestMonitor = {
    externalRequests: [],
    apiRequests: [],
    videoUploadRequests: [],
  };

  await page.route("**/*", async (route) => {
    const url = route.request().url();
    if (!isAllowedOfflineUrl(url, allowedHosts)) {
      monitor.externalRequests.push(url);
      await route.abort("internetdisconnected");
      return;
    }
    await route.continue();
  });

  page.on("request", (request) => {
    const url = request.url();
    if (!isAllowedOfflineUrl(url, allowedHosts)) {
      if (!monitor.externalRequests.includes(url)) {
        monitor.externalRequests.push(url);
      }
      return;
    }

    let parsed: URL;
    try {
      parsed = new URL(url);
    } catch {
      return;
    }

    const contentType = request.headers()["content-type"] ?? "";
    const bodyBuf = request.postDataBuffer();
    const record: RecordedApiRequest = {
      url,
      pathname: parsed.pathname,
      method: request.method(),
      contentType,
      bodyBytes: bodyBuf ? bodyBuf.byteLength : 0,
    };

    if (parsed.pathname.startsWith("/api/")) {
      monitor.apiRequests.push(record);
    }

    const lowerCt = contentType.toLowerCase();
    if (
      request.method() !== "GET" &&
      (lowerCt.includes("video/") ||
        lowerCt.includes("octet-stream") ||
        lowerCt.includes("multipart/form-data"))
    ) {
      monitor.videoUploadRequests.push(record);
    }
  });

  return monitor;
}
