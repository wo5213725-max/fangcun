import { createHmac, randomBytes, randomUUID, timingSafeEqual } from "node:crypto";
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import type { FastifyReply, FastifyRequest } from "fastify";
import type { GatewayConfig } from "./config.js";
import type { DeviceRecord, GatewayDatabase } from "./state/database.js";

const SESSION_COOKIE = "__Host-fangcun_session";
const DESKTOP_SESSION_COOKIE = "fangcun_desktop_session";
const LAN_SESSION_COOKIE = "fangcun_lan_session";
// Chromium caps persistent cookies at 400 days. Refresh the same cookie on
// authenticated HTTP access while the device's server authorization is permanent.
const SESSION_COOKIE_MAX_AGE_SECONDS = 400 * 24 * 60 * 60;
const DESKTOP_BOOTSTRAP_TTL_MS = 30_000;
const DESKTOP_BOOTSTRAP_RATE_LIMIT_WINDOW_MS = 60_000;
const DESKTOP_BOOTSTRAP_RATE_LIMIT_MAX_ATTEMPTS = 10;

export type AuthContext =
  | { kind: "host"; deviceKey: "host-control-token" }
  | { kind: "device"; deviceKey: string; device: DeviceRecord };

export class AuthService {
  readonly #config: GatewayConfig;
  readonly #database: GatewayDatabase;
  readonly #hostKey: Buffer;
  readonly #contexts = new WeakMap<FastifyRequest, AuthContext>();
  readonly #instanceId = randomUUID();
  readonly #buildId = process.env.FANGCUN_BUILD_ID?.trim() || "0.1.0";
  #desktopBootstrap: { codeHmac: string; expiresAt: number } | null = null;
  readonly #desktopBootstrapAttempts = new Map<string, number[]>();
  readonly #lastTouchAt = new Map<string, number>();

  constructor(config: GatewayConfig, database: GatewayDatabase) {
    this.#config = config;
    this.#database = database;
    this.#hostKey = loadHostKey(config.dataDir);
  }

  get instanceId(): string {
    return this.#instanceId;
  }

  context(request: FastifyRequest): AuthContext {
    const context = this.#contexts.get(request);
    if (context === undefined) {
      throw httpError(401, "AUTH_REQUIRED", "Authentication is required");
    }
    return context;
  }

  requireHost(request: FastifyRequest): void {
    if (this.context(request).kind !== "host") {
      throw httpError(403, "HOST_ADMIN_REQUIRED", "This operation is only available to the local host administrator");
    }
  }

  hostInfo(request: FastifyRequest): { protocol: "gateway.v1"; buildId: string; instanceId: string } {
    this.requireHost(request);
    return { protocol: "gateway.v1", buildId: this.#buildId, instanceId: this.#instanceId };
  }

  assertPairingOrigin(request: FastifyRequest): void {
    this.assertAllowedBrowserOrigin(request);
  }

  assertAllowedBrowserOrigin(request: FastifyRequest): void {
    const origin = request.headers.origin;
    if (origin === undefined || origin === "null" || !this.#config.allowedOrigins.has(origin)) {
      throw httpError(403, "ORIGIN_DENIED", "This operation requires an explicitly allowed browser origin");
    }
  }

  assertDesktopBootstrapOrigin(request: FastifyRequest): void {
    this.assertAllowedBrowserOrigin(request);
    const origin = request.headers.origin;
    try {
      const parsed = new URL(origin!);
      if (parsed.protocol === "http:" && parsed.hostname === "127.0.0.1") return;
    } catch {
      // Fall through to the same stable error used for a non-loopback origin.
    }
    throw httpError(403, "ORIGIN_DENIED", "Desktop bootstrap is only available to the trusted loopback page");
  }

  async authenticate(request: FastifyRequest, reply: FastifyReply): Promise<void> {
    const origin = request.headers.origin;
    if (origin !== undefined && (origin === "null" || !this.#config.allowedOrigins.has(origin))) {
      throw httpError(403, "ORIGIN_DENIED", "Origin is not allowed");
    }

    const bearer = readBearer(request.headers.authorization);
    if (bearer !== null && constantTimeEqual(bearer, this.#config.controlToken)) {
      this.#contexts.set(request, { kind: "host", deviceKey: "host-control-token" });
      return;
    }

    const cookies = parseCookies(request.headers.cookie);
    const cookieToken = cookies[SESSION_COOKIE] ?? cookies[DESKTOP_SESSION_COOKIE] ?? cookies[LAN_SESSION_COOKIE];
    if (cookieToken !== undefined) {
      const device = this.#database.findActiveDeviceByTokenHmac(this.#hmac(cookieToken));
      if (device !== null) {
        if (isStateChanging(request.method)) {
          if (origin === undefined) {
            throw httpError(403, "ORIGIN_REQUIRED", "Device mutations require an allowed Origin header");
          }
          const csrf = request.headers["x-csrf-token"];
          if (typeof csrf !== "string" || !constantTimeEqual(this.#hmac(csrf), device.csrfHmac)) {
            throw httpError(403, "CSRF_DENIED", "The CSRF token is missing or invalid");
          }
        }
        const nowMs = Date.now();
        if (nowMs - (this.#lastTouchAt.get(device.id) ?? 0) >= 60_000) {
          if (this.#lastTouchAt.size > 5_000) this.#lastTouchAt.clear();
          this.#lastTouchAt.set(device.id, nowMs);
          this.#database.touchDevice(device.id);
        }
        this.#contexts.set(request, { kind: "device", deviceKey: device.id, device });
        reply.header("Set-Cookie", cookies[SESSION_COOKIE] !== undefined
          ? this.sessionCookie(cookieToken, "")
          : cookies[DESKTOP_SESSION_COOKIE] !== undefined
            ? this.desktopSessionCookie(cookieToken)
            : this.lanSessionCookie(cookieToken));
        return;
      }
    }

    await reply.code(401).send({
      error: {
        code: "AUTH_REQUIRED",
        message: "A valid host token or paired device session is required",
        requestId: request.id,
        retryable: false,
      },
    });
  }

  createPairingCode(): { code: string; expiresAt: string } {
    const code = randomBytes(9).toString("base64url");
    const expiresAt = new Date(Date.now() + 5 * 60 * 1_000).toISOString();
    this.#database.createPairingCode(this.#hmac(code), expiresAt);
    return { code, expiresAt };
  }

  createDesktopBootstrapCode(request: FastifyRequest): { code: string; expiresAt: string } {
    this.requireHost(request);
    const code = randomBytes(32).toString("base64url");
    const expiresAt = Date.now() + DESKTOP_BOOTSTRAP_TTL_MS;
    this.#desktopBootstrap = { codeHmac: this.#hmac(code), expiresAt };
    return { code, expiresAt: new Date(expiresAt).toISOString() };
  }

  completeDesktopBootstrap(code: string, remoteAddress: string): { sessionToken: string; csrfToken: string } {
    this.#assertDesktopBootstrapRateLimit(remoteAddress);
    const bootstrap = this.#desktopBootstrap;
    if (bootstrap === null || bootstrap.expiresAt <= Date.now() || !constantTimeEqual(this.#hmac(code), bootstrap.codeHmac)) {
      if (bootstrap !== null && bootstrap.expiresAt <= Date.now()) this.#desktopBootstrap = null;
      throw httpError(401, "DESKTOP_BOOTSTRAP_INVALID", "The desktop bootstrap code is invalid, expired, or already used");
    }
    this.#desktopBootstrap = null;
    const sessionToken = randomBytes(32).toString("base64url");
    const csrfToken = randomBytes(32).toString("base64url");
    this.#database.revokeDevicesByName("Windows desktop");
    this.#database.createDevice(
      randomUUID(),
      "Windows desktop",
      this.#hmac(sessionToken),
      this.#hmac(csrfToken),
    );
    return { sessionToken, csrfToken };
  }

  completePairing(code: string, deviceName: string): {
    device: DeviceRecord;
    sessionToken: string;
    csrfToken: string;
  } {
    if (!this.#database.consumePairingCode(this.#hmac(code))) {
      throw httpError(401, "PAIRING_INVALID", "The pairing code is invalid, expired, consumed, or locked");
    }
    const sessionToken = randomBytes(32).toString("base64url");
    const csrfToken = randomBytes(32).toString("base64url");
    const device = this.#database.createDevice(
      randomUUID(),
      deviceName,
      this.#hmac(sessionToken),
      this.#hmac(csrfToken),
    );
    return { device, sessionToken, csrfToken };
  }

  listDevices(request: FastifyRequest): DeviceRecord[] {
    this.requireHost(request);
    return this.#database.listDevices();
  }

  revokeDevice(request: FastifyRequest, deviceId: string): boolean {
    this.requireHost(request);
    return this.#database.revokeDevice(deviceId);
  }

  logout(request: FastifyRequest): void {
    const context = this.context(request);
    if (context.kind === "device") {
      this.#database.revokeDevice(context.device.id);
    }
  }

  refreshDeviceCsrf(request: FastifyRequest): { csrfToken: string } {
    const fetchSite = request.headers["sec-fetch-site"];
    if (typeof fetchSite === "string" && fetchSite !== "same-origin" && fetchSite !== "none") {
      throw httpError(403, "CSRF_DENIED", "Cross-site CSRF token refresh is forbidden");
    }
    const context = this.context(request);
    if (context.kind !== "device") {
      throw httpError(401, "AUTH_REQUIRED", "A paired device session is required");
    }
    const csrfToken = randomBytes(32).toString("base64url");
    if (!this.#database.rotateDeviceCsrf(context.device.id, this.#hmac(csrfToken))) {
      throw httpError(401, "AUTH_REQUIRED", "Device session is no longer active");
    }
    return { csrfToken };
  }

  authenticateWebSocket(
    authorization: string | undefined,
    cookieHeader: string | undefined,
    protocolHeader: string | undefined,
    origin: string | undefined,
  ): boolean {
    if (origin === undefined || origin === "null" || !this.#config.allowedOrigins.has(origin)) {
      return false;
    }
    const bearer = readBearer(authorization) ?? readProtocolValue(protocolHeader, "bearer.");
    if (bearer !== null && constantTimeEqual(bearer, this.#config.controlToken)) {
      return true;
    }
    const cookies = parseCookies(cookieHeader);
    const sessionToken = cookies[SESSION_COOKIE] ?? cookies[DESKTOP_SESSION_COOKIE] ?? cookies[LAN_SESSION_COOKIE];
    const csrfToken = readProtocolValue(protocolHeader, "csrf.");
    if (sessionToken === undefined || csrfToken === null) return false;
    const device = this.#database.findActiveDeviceByTokenHmac(this.#hmac(sessionToken));
    if (device === null || !constantTimeEqual(this.#hmac(csrfToken), device.csrfHmac)) return false;
    this.#database.touchDevice(device.id);
    return true;
  }

  sessionCookie(token: string, origin: string): string {
    if (this.#config.lanOrigins.has(origin)) return this.lanSessionCookie(token);
    return `${SESSION_COOKIE}=${token}; Path=/; Secure; HttpOnly; SameSite=Strict; Max-Age=${SESSION_COOKIE_MAX_AGE_SECONDS}`;
  }

  lanSessionCookie(token: string): string {
    return `${LAN_SESSION_COOKIE}=${token}; Path=/; HttpOnly; SameSite=Strict; Max-Age=${SESSION_COOKIE_MAX_AGE_SECONDS}`;
  }

  desktopSessionCookie(token: string): string {
    // The desktop WebView is served from a fixed HTTP loopback origin. A
    // Secure cookie is rejected there, and the __Host- prefix also requires
    // Secure. Use a separate host-only cookie name for this local transport;
    // HttpOnly + SameSite=Strict remain enforced, and bootstrap itself only
    // accepts an explicitly allowed 127.0.0.1 origin.
    return `${DESKTOP_SESSION_COOKIE}=${token}; Path=/; HttpOnly; SameSite=Strict; Max-Age=${SESSION_COOKIE_MAX_AGE_SECONDS}`;
  }

  clearSessionCookies(): string[] {
    return [
      `${SESSION_COOKIE}=; Path=/; Secure; HttpOnly; SameSite=Strict; Max-Age=0`,
      `${DESKTOP_SESSION_COOKIE}=; Path=/; HttpOnly; SameSite=Strict; Max-Age=0`,
      `${LAN_SESSION_COOKIE}=; Path=/; HttpOnly; SameSite=Strict; Max-Age=0`,
    ];
  }

  #hmac(value: string): string {
    return createHmac("sha256", this.#hostKey).update(value).digest("hex");
  }

  #assertDesktopBootstrapRateLimit(remoteAddress: string): void {
    const now = Date.now();
    const recent = (this.#desktopBootstrapAttempts.get(remoteAddress) ?? [])
      .filter((attemptedAt) => attemptedAt > now - DESKTOP_BOOTSTRAP_RATE_LIMIT_WINDOW_MS);
    if (recent.length >= DESKTOP_BOOTSTRAP_RATE_LIMIT_MAX_ATTEMPTS) {
      this.#desktopBootstrapAttempts.set(remoteAddress, recent);
      throw httpError(429, "DESKTOP_BOOTSTRAP_RATE_LIMITED", "Too many desktop bootstrap attempts; try again shortly");
    }
    recent.push(now);
    this.#desktopBootstrapAttempts.set(remoteAddress, recent);
  }
}

function loadHostKey(dataDir: string): Buffer {
  mkdirSync(dataDir, { recursive: true });
  const path = join(dataDir, "host-key.bin");
  try {
    const existing = readFileSync(path);
    if (existing.length === 32) return existing;
    throw new Error("Gateway host key has an unexpected length");
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
  }
  const key = randomBytes(32);
  writeFileSync(path, key, { mode: 0o600, flag: "wx" });
  return key;
}

function readBearer(authorization: string | undefined): string | null {
  return authorization?.startsWith("Bearer ") === true ? authorization.slice("Bearer ".length) : null;
}

function readProtocolValue(header: string | undefined, prefix: string): string | null {
  if (header === undefined) return null;
  const value = header.split(",").map((item) => item.trim()).find((item) => item.startsWith(prefix));
  return value === undefined ? null : value.slice(prefix.length);
}

function parseCookies(header: string | undefined): Record<string, string> {
  if (header === undefined) return {};
  return Object.fromEntries(header.split(";").flatMap((part) => {
    const separator = part.indexOf("=");
    if (separator <= 0) return [];
    return [[part.slice(0, separator).trim(), part.slice(separator + 1).trim()]];
  }));
}

function isStateChanging(method: string): boolean {
  return ["POST", "PUT", "PATCH", "DELETE"].includes(method);
}

function constantTimeEqual(left: string, right: string): boolean {
  const leftBuffer = Buffer.from(left);
  const rightBuffer = Buffer.from(right);
  return leftBuffer.length === rightBuffer.length && timingSafeEqual(leftBuffer, rightBuffer);
}

function httpError(statusCode: number, code: string, message: string): Error {
  const error = new Error(message);
  Object.assign(error, { statusCode, code });
  return error;
}
