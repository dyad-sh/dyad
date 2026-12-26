import { describe, expect, it } from "vitest";
import { expandToolPath } from "./tool_paths";

describe("expandToolPath", () => {
  const posix = { home: "/home/ana", platform: "linux" as const };
  const windows = { home: "C:\\Users\\ana", platform: "win32" as const };

  it("expands ~ to the home folder", () => {
    expect(expandToolPath("~", posix)).toBe("/home/ana");
    expect(expandToolPath(" ~/dyad-apps/x/.env ", posix)).toBe(
      "/home/ana/dyad-apps/x/.env",
    );
    expect(expandToolPath("~\\dyad-apps\\x", windows)).toBe(
      "C:\\Users\\ana\\dyad-apps\\x",
    );
    expect(expandToolPath("~/dyad-apps/x", windows)).toBe(
      "C:\\Users\\ana\\dyad-apps\\x",
    );
  });

  it("leaves a ~ that is part of a name alone", () => {
    expect(expandToolPath("~backup/x", posix)).toBe("~backup/x");
    expect(expandToolPath("src/~/x", posix)).toBe("src/~/x");
  });

  it("turns Git Bash drive paths into Windows paths on Windows only", () => {
    expect(expandToolPath("/c/Users/ana/app/.env", windows)).toBe(
      "C:\\Users\\ana\\app\\.env",
    );
    expect(expandToolPath("/cygdrive/d/work", windows)).toBe("D:\\work");
    expect(expandToolPath("/c", windows)).toBe("C:\\");
    expect(expandToolPath("/c/Users/ana", posix)).toBe("/c/Users/ana");
    // Not a drive letter.
    expect(expandToolPath("/src/app", windows)).toBe("/src/app");
  });

  it("drops trailing dots and spaces the way Windows opens the path", () => {
    expect(expandToolPath(".env.", windows)).toBe(".env");
    expect(expandToolPath("C:\\app\\.env. . ", windows)).toBe("C:\\app\\.env");
    expect(expandToolPath(".git./config", windows)).toBe(".git/config");
    expect(expandToolPath("/c/app/.git.", windows)).toBe("C:\\app\\.git");
    expect(expandToolPath("~/app/.env.", windows)).toBe(
      "C:\\Users\\ana\\app\\.env",
    );
    // Not trailing dots of a name.
    for (const same of [".", "..", "./", "../x", "..\\..", "a/./b", "a/.../b"])
      expect(expandToolPath(same, windows)).toBe(same);
    // Nothing is left of a path of only dots: it is the current folder, and
    // must not become an empty path, which is not checked.
    for (const dots of ["...", "....", ". .", ".. ."])
      expect(expandToolPath(dots, windows)).toBe(".");
    expect(expandToolPath("C:\\app\\...", windows)).toBe("C:\\app\\");
    // Windows opens a \\?\ path exactly as written.
    expect(expandToolPath("\\\\?\\C:\\app\\x.", windows)).toBe(
      "\\\\?\\C:\\app\\x.",
    );
    // Other systems keep them: `.env.` is a different file there.
    expect(expandToolPath(".env.", posix)).toBe(".env.");
  });

  it("leaves other paths as written", () => {
    expect(expandToolPath("src/App.tsx", posix)).toBe("src/App.tsx");
    expect(expandToolPath("C:\\app\\x", windows)).toBe("C:\\app\\x");
  });
});
