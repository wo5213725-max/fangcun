import { createHash, randomUUID } from "node:crypto";
import { mkdir, open, readdir, realpath, rename, rm, stat } from "node:fs/promises";
import { basename, dirname, isAbsolute, join, relative, resolve } from "node:path";
import type { MultipartFile } from "@fastify/multipart";
import type { ArtifactRecord, GatewayDatabase } from "../state/database.js";

export interface StagedUpload {
  path: string;
  displayName: string;
  mimeType: string;
  sizeBytes: number;
  sha256: string;
}

export class ArtifactStore {
  readonly #database: GatewayDatabase;
  readonly #root: string;
  readonly #staging: string;
  readonly #canonicalRoots = new Set<string>();

  constructor(dataDir: string, database: GatewayDatabase) {
    this.#database = database;
    this.#root = resolve(join(dataDir, "uploads"));
    this.#staging = resolve(join(this.#root, ".staging"));
  }

  async initialize(): Promise<void> {
    await mkdir(this.#root, { recursive: true });
    await rm(this.#staging, { recursive: true, force: true });
    await mkdir(this.#staging, { recursive: true });
    this.#canonicalRoots.clear();
    this.#canonicalRoots.add(await realpath(this.#root));
    // Packaged Windows applications can transparently redirect newly created
    // LocalAppData files into the package's LocalCache while leaving the
    // existing parent visible at its original path. The staging directory is
    // created by this process, so its canonical parent is the authoritative
    // writable upload root for that redirected view.
    this.#canonicalRoots.add(dirname(await realpath(this.#staging)));
    await this.#cleanupExpired();
    const referenced = new Set(this.#database.listArtifacts().map((record) => resolve(record.hostPath)));
    for (const entry of await readdir(this.#root, { withFileTypes: true })) {
      const orphanPath = join(this.#root, entry.name);
      if (entry.isFile() && /^[0-9a-f-]{36}\.upload$/iu.test(entry.name) && !referenced.has(resolve(orphanPath))) {
        await this.#assertWithinRoot(orphanPath, true);
        await rm(orphanPath, { force: true });
      }
    }
  }

  async stage(part: MultipartFile): Promise<StagedUpload> {
    await this.#cleanupExpired();
    await mkdir(this.#staging, { recursive: true });
    const path = join(this.#staging, `${randomUUID()}.part`);
    const handle = await open(path, "wx", 0o600);
    let sizeBytes = 0;
    const hash = createHash("sha256");
    try {
      for await (const chunk of part.file) {
        const buffer = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk as Uint8Array);
        sizeBytes += buffer.length;
        hash.update(buffer);
        await handle.write(buffer);
      }
    } catch (error) {
      await handle.close();
      await rm(path, { force: true });
      throw error;
    }
    await handle.close();
    if (part.file.truncated) {
      await rm(path, { force: true });
      const error = new Error("Upload exceeds the 25 MB limit");
      Object.assign(error, { statusCode: 413, code: "UPLOAD_TOO_LARGE" });
      throw error;
    }
    return {
      path,
      displayName: safeName(part.filename),
      mimeType: safeMime(part.mimetype),
      sizeBytes,
      sha256: hash.digest("hex"),
    };
  }

  async commit(staged: StagedUpload): Promise<ArtifactRecord> {
    const id = randomUUID();
    const destination = join(this.#root, `${id}.upload`);
    await this.#assertWithinRoot(staged.path, true);
    await rename(staged.path, destination);
    const now = new Date();
    const record: ArtifactRecord = {
      id,
      threadId: null,
      hostPath: destination,
      displayName: staged.displayName,
      mimeType: staged.mimeType,
      sizeBytes: staged.sizeBytes,
      createdAt: now.toISOString(),
      expiresAt: new Date(now.getTime() + 10 * 365 * 24 * 60 * 60 * 1_000).toISOString(),
    };
    try {
      this.#database.createArtifact(record);
      return record;
    } catch (error) {
      await rm(destination, { force: true });
      throw error;
    }
  }

  async discard(staged: StagedUpload): Promise<void> {
    await this.#assertWithinRoot(staged.path, false);
    await rm(staged.path, { force: true });
  }

  async get(id: string): Promise<ArtifactRecord> {
    const record = this.#database.getArtifact(id);
    if (record === null) {
      const error = new Error("Artifact was not found or has expired");
      Object.assign(error, { statusCode: 404, code: "ARTIFACT_NOT_FOUND" });
      throw error;
    }
    await this.#assertWithinRoot(record.hostPath, true);
    return record;
  }

  async openStream(record: ArtifactRecord, range?: { start: number; end: number }): Promise<NodeJS.ReadableStream> {
    const handle = await open(record.hostPath, "r");
    try {
      const canonicalPath = await this.#assertWithinRoot(record.hostPath, true);
      const [handleInfo, pathInfo] = await Promise.all([
        handle.stat({ bigint: true }),
        stat(canonicalPath, { bigint: true }),
      ]);
      if (handleInfo.dev !== pathInfo.dev || handleInfo.ino !== pathInfo.ino) {
        throw new Error("Artifact changed during validation");
      }
      return handle.createReadStream({ autoClose: true, ...range });
    } catch (error) {
      await handle.close();
      throw error;
    }
  }

  async #cleanupExpired(): Promise<void> {
    for (const record of this.#database.listExpiredArtifacts()) {
      try {
        await this.#assertWithinRoot(record.hostPath, false);
        await rm(record.hostPath, { force: true });
      } finally {
        this.#database.deleteArtifact(record.id);
      }
    }
  }

  async #assertWithinRoot(path: string, mustExist: boolean): Promise<string> {
    if (!isAbsolute(path)) throw new Error("Artifact path is not absolute");
    const lexicalPath = resolve(path);
    const roots = this.#canonicalRoots.size > 0 ? [...this.#canonicalRoots] : [await realpath(this.#root)];
    const lexicalRoots = [this.#root, ...roots];
    const lexicalContained = lexicalRoots.some((root) => {
      const lexicalRelation = relative(root, lexicalPath);
      return !lexicalRelation.startsWith("..") && !isAbsolute(lexicalRelation);
    });
    if (!lexicalContained) {
      throw new Error("Artifact path escaped the controlled upload directory");
    }
    const canonicalPath = mustExist
      ? await realpath(path)
      : await realpath(path).catch(async () => {
        const parent = await realpath(dirname(lexicalPath)).catch(() => dirname(lexicalPath));
        return join(parent, basename(lexicalPath));
      });
    const contained = roots.some((canonicalRoot) => {
      const relation = relative(canonicalRoot, canonicalPath);
      return !relation.startsWith("..") && !isAbsolute(relation);
    });
    if (!contained) {
      throw new Error("Artifact path escaped the controlled upload directory");
    }
    return canonicalPath;
  }
}

function safeName(value: string): string {
  const name = basename(value).replace(/[\u0000-\u001f\u007f]/gu, "_").trim().slice(0, 255);
  return name === "" ? "upload" : name;
}

function safeMime(value: string): string {
  return /^[a-z0-9.+-]+\/[a-z0-9.+-]+$/iu.test(value) ? value.toLowerCase().slice(0, 200) : "application/octet-stream";
}
