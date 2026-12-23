import fs from "node:fs";

/** Refuse links and shared directories before opening a private document. */
export function checkDirectory(directory: string): void {
  const stat = fs.lstatSync(directory);
  if (!stat.isDirectory() || stat.uid !== process.getuid?.() || (stat.mode & 0o077) !== 0) {
    throw new Error(`Only the user running Toro may have access to ${directory}`);
  }
}

export function readDocument(file: string, limit: number): Buffer {
  const fd = fs.openSync(file, fs.constants.O_RDONLY | fs.constants.O_NOFOLLOW | fs.constants.O_NONBLOCK);
  try {
    const stat = fs.fstatSync(fd);
    if (!stat.isFile() || stat.nlink !== 1 || stat.uid !== process.getuid?.() ||
        (stat.mode & 0o077) !== 0 || stat.size > limit) throw new Error("Unsafe document");
    return fs.readFileSync(fd);
  } finally {
    fs.closeSync(fd);
  }
}
