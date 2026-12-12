// @vitest-environment node
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import {
  appendAttachmentManifestEntries,
  getDyadMediaDir,
} from "@/ipc/utils/media_path_utils";
import {
  nativeAttachmentReminder,
  readsAttachment,
  withNativeAttachmentPaths,
} from "./attachments";

const directories: string[] = [];
afterEach(async () => {
  await Promise.all(
    directories.splice(0).map((d) => rm(d, { recursive: true, force: true })),
  );
});

async function appWithAttachment() {
  const appPath = await mkdtemp(path.join(tmpdir(), "dyad-native-attach-"));
  directories.push(appPath);
  await mkdir(getDyadMediaDir(appPath), { recursive: true });
  await writeFile(path.join(getDyadMediaDir(appPath), "stored-1.pdf"), "pdf");
  await appendAttachmentManifestEntries(appPath, [
    {
      logicalName: "spec.pdf",
      originalName: "spec.pdf",
      storedFileName: "stored-1.pdf",
      mimeType: "application/pdf",
      sizeBytes: 3,
      createdAt: new Date().toISOString(),
    },
  ]);
  return appPath;
}

describe("native attachment access", () => {
  it("maps mentioned attachments to their files on disk", async () => {
    const appPath = await appWithAttachment();
    const reminder = await nativeAttachmentReminder(
      appPath,
      "Attachments available on disk:\n- attachments:spec.pdf (3 B, application/pdf)",
    );
    expect(reminder).toContain("attachments:spec.pdf → ");
    expect(reminder).toContain(
      JSON.stringify(path.join(getDyadMediaDir(appPath), "stored-1.pdf")),
    );
  });

  it("maps the attachments of a slash command and keeps the command first", async () => {
    const appPath = await appWithAttachment();
    const prompt = await withNativeAttachmentPaths(
      appPath,
      "/review\n\nAttachments available on disk:\n- attachments:spec.pdf (3 B, application/pdf)",
    );
    expect(prompt.startsWith("/review\n")).toBe(true);
    expect(prompt).toContain(
      `attachments:spec.pdf → ${JSON.stringify(path.join(getDyadMediaDir(appPath), "stored-1.pdf"))}`,
    );
  });

  it("adds nothing when the prompt mentions no attachments", async () => {
    const appPath = await appWithAttachment();
    expect(await nativeAttachmentReminder(appPath, "Hello")).toBe("");
    expect(
      await nativeAttachmentReminder(appPath, "see attachments:other.png"),
    ).toBe("");
    // A longer name that starts with the attachment's is another file.
    expect(
      await nativeAttachmentReminder(appPath, "see attachments:spec.pdf.bak"),
    ).toBe("");
    // Punctuation after the name still mentions it.
    expect(
      await nativeAttachmentReminder(appPath, "Read attachments:spec.pdf."),
    ).toContain("attachments:spec.pdf → ");
  });

  it("leaves uploaded .env files out", async () => {
    const appPath = await appWithAttachment();
    await writeFile(path.join(getDyadMediaDir(appPath), "hash1"), "A=1\n");
    await appendAttachmentManifestEntries(appPath, [
      {
        logicalName: ".env",
        originalName: ".env",
        storedFileName: "hash1",
        mimeType: "text/plain",
        sizeBytes: 4,
        createdAt: new Date().toISOString(),
      },
    ]);
    expect(
      await nativeAttachmentReminder(appPath, "see attachments:.env"),
    ).toBe("");
  });

  it("recognizes reads of stored attachments", () => {
    const appPath = path.resolve("/apps/a");
    const media = getDyadMediaDir(appPath);
    expect(
      readsAttachment(appPath, "Read", {
        file_path: path.join(media, "stored-1.pdf"),
      }),
    ).toBe(true);
    expect(readsAttachment(appPath, "Read", { file_path: "src/App.tsx" })).toBe(
      false,
    );
    expect(
      readsAttachment(appPath, "Bash", {
        command: "cp .dyad/media/stored-1.png public/hero.png",
      }),
    ).toBe(true);
    expect(readsAttachment(appPath, "Bash", { command: "ls" })).toBe(false);
    expect(
      readsAttachment(appPath, "Grep", { pattern: "x", path: media }),
    ).toBe(true);
    expect(readsAttachment(appPath, "Grep", { pattern: "x" })).toBe(false);
  });
});
