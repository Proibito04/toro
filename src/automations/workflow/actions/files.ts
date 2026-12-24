import { randomUUID } from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { z } from "zod";
import {
  checkDirectory,
  ensurePrivateDirectory,
  MAX_DOCUMENT_BYTES,
  readDocument,
  sha256,
  writeAtomicPrivateFile,
} from "../../shared/files.js";
import {
  WorkflowStepError,
  type ActionDefinition,
  type WorkflowActionContext,
} from "../types.js";

const SAFE_SEGMENT = /^[a-zA-Z0-9._ -]{1,180}$/;
const MAX_FILE_REF = 240 + 1 + 180;

function assertSafeRelativeSegments(raw: string, label: string): string[] {
  const cleaned = raw.trim().replaceAll("\\", "/");
  if (!cleaned || cleaned.startsWith("/") || /^[a-zA-Z]:/.test(cleaned) || cleaned.includes("\0")) {
    throw new WorkflowStepError("unsafe_file_path", `${label} must be a relative path inside the automation workspace.`);
  }
  const parts = cleaned.split("/").filter((seg) => seg.length > 0 && seg !== ".");
  if (parts.length === 0) {
    throw new WorkflowStepError("unsafe_file_path", `${label} cannot be empty.`);
  }
  for (const part of parts) {
    if (part.trim() !== part || part === ".." || !SAFE_SEGMENT.test(part)) {
      throw new WorkflowStepError(
        "unsafe_file_path",
        `${label} contains an invalid path segment ("${part}").`,
      );
    }
  }
  return parts;
}

function relativePathSchema(max: number, label: string) {
  return z.string().trim().min(1).max(max).transform((value, ctx) => {
    try {
      return assertSafeRelativeSegments(value, label).join("/");
    } catch (error) {
      if (!(error instanceof WorkflowStepError)) throw error;
      ctx.addIssue({ code: "custom", message: error.message });
      return z.NEVER;
    }
  });
}

export const workflowFolderSchema = relativePathSchema(240, "folder");
const optionalFolder = z.union([z.literal(""), workflowFolderSchema]).optional();
const fileRefSchema = relativePathSchema(MAX_FILE_REF, "fileRef");
const filenameSchema = z.string().trim().regex(SAFE_SEGMENT, "Expected a plain filename.")
  .refine((value) => value !== "." && value !== "..", "Expected a plain filename.");

type FileRef = { folder?: string; filename?: string; fileRef?: string };

/** Pure validation, also used by previews. */
function relativeFile(opts: FileRef) {
  let segments: string[];
  if (opts.fileRef) {
    segments = assertSafeRelativeSegments(opts.fileRef, "fileRef");
  } else {
    const folderSegs = opts.folder ? assertSafeRelativeSegments(opts.folder, "folder") : [];
    if (!opts.filename) {
      throw new WorkflowStepError("invalid_input", "A filename or fileRef is required.");
    }
    const nameSegs = assertSafeRelativeSegments(opts.filename, "filename");
    if (nameSegs.length !== 1 || /[/\\]/.test(opts.filename)) {
      throw new WorkflowStepError("unsafe_file_path", "filename must not contain directory separators.");
    }
    segments = [...folderSegs, ...nameSegs];
  }

  const relativeRef = segments.join("/");
  if (relativeRef.length > MAX_FILE_REF) {
    throw new WorkflowStepError("unsafe_file_path", "File reference is too long.");
  }
  return { relativeRef, filename: segments.at(-1)!, folder: segments.slice(0, -1).join("/") };
}

/** Check every existing component without following links, including dangling links. */
function privateDirectory(root: string, folder: string) {
  let directory = root;
  for (const component of ["", ...folder.split("/").filter(Boolean)]) {
    directory = path.join(directory, component);
    try {
      checkDirectory(directory);
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === "ENOENT") return path.join(root, folder);
      throw new WorkflowStepError("unsafe_file_path", "Workspace folders must be private directories.", { cause: error });
    }
  }
  return directory;
}

/** Resolve a file without creating the workspace or following a link to another file. */
export function safeResolveInFilesRoot(filesRoot: string, opts: FileRef) {
  const ref = relativeFile(opts);
  const root = path.resolve(filesRoot);
  const directory = privateDirectory(root, ref.folder);
  const fullPath = path.join(directory, ref.filename);
  const stat = fs.lstatSync(fullPath, { throwIfNoEntry: false });
  if (stat && (!stat.isFile() || stat.nlink !== 1 || stat.uid !== process.getuid?.() || (stat.mode & 0o077))) {
    throw new WorkflowStepError("unsafe_file_path", "Expected a private regular file in the workspace.");
  }
  return { root, directory, fullPath, ...ref };
}

/** Reads a private file from `filesRoot` and returns its bytes, SHA-256 digest, and metadata. */
export function loadWorkflowFile(
  filesRoot: string,
  ref: { fileRef?: string; folder?: string; filename?: string },
): { fullPath: string; relativeRef: string; filename: string; folder: string; bytes: Buffer; sha256: string; sizeBytes: number } {
  const loc = safeResolveInFilesRoot(filesRoot, ref);
  checkDirectory(loc.directory);
  const bytes = readDocument(loc.fullPath, MAX_DOCUMENT_BYTES);
  return {
    fullPath: loc.fullPath,
    relativeRef: loc.relativeRef,
    filename: loc.filename,
    folder: loc.folder,
    bytes,
    sha256: sha256(bytes),
    sizeBytes: bytes.length,
  };
}

function requireFilesRoot(ctx: WorkflowActionContext): string {
  const root = ctx.services.filesRoot;
  if (!root) {
    throw new WorkflowStepError("missing_integration", "Private automation files directory is not configured.");
  }
  return root;
}

const filesSaveSchema = z
  .object({
    folder: optionalFolder,
    filename: filenameSchema,
    content: z.unknown().optional(),
    contentBase64: z.string().optional(),
    encoding: z.enum(["utf8", "base64", "json"]).optional(),
    overwrite: z.boolean().default(false),
  })
  .strict();

const filesReadSchema = z
  .object({
    fileRef: fileRefSchema.optional(),
    folder: optionalFolder,
    filename: filenameSchema.optional(),
    encoding: z.enum(["utf8", "base64", "json"]).default("utf8"),
  })
  .strict()
  .refine((v) => Boolean(v.fileRef || v.filename), {
    message: "Provide either fileRef or filename",
  });

const filesRenameSchema = z
  .object({
    fileRef: fileRefSchema.optional(),
    folder: optionalFolder,
    filename: filenameSchema.optional(),
    newName: filenameSchema,
    targetFolder: optionalFolder,
    overwrite: z.boolean().default(false),
  })
  .strict()
  .refine((v) => Boolean(v.fileRef || v.filename), {
    message: "Provide either fileRef or filename",
  });

const filesOrganizeSchema = z
  .object({
    sourceFolder: optionalFolder,
    files: z
      .array(
        z.union([
          fileRefSchema,
          z.object({
            fileRef: fileRefSchema.optional(),
            folder: optionalFolder,
            filename: filenameSchema.optional(),
          }).refine((v) => Boolean(v.fileRef || v.filename), "Provide either fileRef or filename."),
        ]),
      )
      .optional(),
    targetFolder: workflowFolderSchema,
    groupBy: z.enum(["none", "extension", "date"]).default("none"),
    overwrite: z.boolean().default(false),
  })
  .strict();

export function decodeWorkflowBase64(value: string): Buffer {
  if (value.length > 4 * Math.ceil(MAX_DOCUMENT_BYTES / 3)) {
    throw new WorkflowStepError("file_too_large", "Encoded file exceeds the workspace size limit.");
  }
  const bytes = Buffer.from(value, "base64");
  if (bytes.toString("base64") !== value) {
    throw new WorkflowStepError("invalid_base64", "Expected complete, standard Base64 file content.");
  }
  return bytes;
}

function encodeContentToBuffer(input: z.infer<typeof filesSaveSchema>): Buffer {
  if (input.contentBase64 !== undefined) {
    return decodeWorkflowBase64(input.contentBase64);
  }
  const { content, encoding } = input;
  if (Buffer.isBuffer(content)) return content;
  if (content instanceof Uint8Array) return Buffer.from(content);
  if (typeof content === "string") {
    return encoding === "base64" ? decodeWorkflowBase64(content) : Buffer.from(content, "utf8");
  }
  if (
    content &&
    typeof content === "object" &&
    "contentBase64" in content &&
    typeof (content as { contentBase64?: unknown }).contentBase64 === "string"
  ) {
    return decodeWorkflowBase64((content as { contentBase64: string }).contentBase64);
  }
  return Buffer.from(JSON.stringify(content ?? "", null, 2), "utf8");
}

function checkSize(bytes: Buffer) {
  if (bytes.length > MAX_DOCUMENT_BYTES) {
    throw new WorkflowStepError("file_too_large", `File exceeds ${MAX_DOCUMENT_BYTES} bytes limit.`);
  }
}

/** Publish a complete file exclusively. A concurrent writer must never turn a retry into an overwrite. */
export function saveWorkflowFile(ctx: WorkflowActionContext, ref: FileRef, bytes: Buffer, overwrite = false) {
  checkSize(bytes);
  ctx.guard();
  const loc = safeResolveInFilesRoot(requireFilesRoot(ctx), ref);
  const digest = sha256(bytes);
  const descriptor = {
    fileRef: loc.relativeRef, folder: loc.folder, filename: loc.filename, sizeBytes: bytes.length, sha256: digest,
  };
  const checkExisting = (allowReplacement: boolean) => {
    if (sha256(readDocument(loc.fullPath)) === digest) return { ...descriptor, deduplicated: true };
    if (!allowReplacement) {
      throw new WorkflowStepError("file_exists", `File "${loc.relativeRef}" already exists with different content.`);
    }
  };
  if (fs.existsSync(loc.fullPath)) {
    const same = checkExisting(overwrite);
    if (same) return same;
  }

  // Never claim a user-supplied filename plus ".part" as scratch space.
  const staged = path.join(loc.directory, `.toro-${randomUUID()}`);
  writeAtomicPrivateFile(loc.directory, staged, bytes);
  try {
    if (overwrite) fs.renameSync(staged, loc.fullPath);
    else fs.linkSync(staged, loc.fullPath);
  } catch (error) {
    if (overwrite || (error as NodeJS.ErrnoException).code !== "EEXIST") throw error;
    return checkExisting(false)!;
  } finally {
    fs.rmSync(staged, { force: true });
    const directory = fs.openSync(loc.directory, "r");
    try {
      fs.fsyncSync(directory);
    } finally {
      fs.closeSync(directory);
    }
  }
  return descriptor;
}

export const filesSaveAction: ActionDefinition = {
  id: "files.save",
  category: "files",
  label: "Save file",
  description: "Atomically writes a file inside Toro's private automation workspace.",
  inputSchema: filesSaveSchema,
  inputFields: [
    { name: "folder", type: "string", description: "Relative subfolder inside the private workspace", example: "reports/weekly" },
    { name: "filename", type: "string", required: true, description: "Target filename", example: "summary.txt" },
    { name: "content", type: "any", description: "Text, JSON, or Buffer content to save" },
    { name: "contentBase64", type: "string", description: "Base64-encoded binary content to save" },
    { name: "encoding", type: "enum", enumValues: ["utf8", "base64", "json"], description: "Content encoding" },
    { name: "overwrite", type: "boolean", defaultValue: false, description: "Overwrite if file already exists with different content" },
  ],
  outputDescription: "Saved file descriptor ({ fileRef, folder, filename, sizeBytes, sha256 })",
  requiredIntegrations: ["files"],
  permissions: ["write_files"],
  previewBehavior: "side_effect_preview",
  retryable: false,
  async execute(rawInput, ctx) {
    if (ctx.preview) return this.simulate(rawInput, ctx);
    const input = filesSaveSchema.parse(rawInput);
    const bytes = encodeContentToBuffer(input);
    const output = saveWorkflowFile(ctx, input, bytes, input.overwrite);
    return {
      output,
      outputRef: output.fileRef,
      preview: { action: "files.save", ...output },
    };
  },
  async simulate(rawInput) {
    const input = filesSaveSchema.parse(rawInput);
    const { relativeRef, filename, folder } = relativeFile(input);
    const bytes = encodeContentToBuffer(input);
    checkSize(bytes);
    const digest = sha256(bytes);
    return {
      output: {
        fileRef: relativeRef,
        folder,
        filename,
        sizeBytes: bytes.length,
        sha256: digest,
        simulated: true,
      },
      preview: { action: "files.save", fileRef: relativeRef, sizeBytes: bytes.length, simulated: true },
      dependsOnLiveData: false,
      reviewHints: { expectedFiles: [relativeRef] },
    };
  },
};

export const filesReadAction: ActionDefinition = {
  id: "files.read",
  category: "files",
  label: "Read file",
  description: "Reads a file from Toro's private automation workspace.",
  inputSchema: filesReadSchema,
  inputFields: [
    { name: "fileRef", type: "string", description: "Relative file reference inside workspace" },
    { name: "folder", type: "string", description: "Relative subfolder" },
    { name: "filename", type: "string", description: "Filename to read" },
    { name: "encoding", type: "enum", enumValues: ["utf8", "base64", "json"], defaultValue: "utf8", description: "Output encoding" },
  ],
  outputDescription: "File metadata and decoded content ({ fileRef, filename, sizeBytes, sha256, content })",
  requiredIntegrations: ["files"],
  permissions: ["read_files"],
  previewBehavior: "read_only",
  retryable: true,
  async execute(rawInput, ctx) {
    if (ctx.preview) return this.simulate(rawInput, ctx);
    const input = filesReadSchema.parse(rawInput);
    const root = requireFilesRoot(ctx);
    let file;
    try {
      file = loadWorkflowFile(root, input);
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code === "ENOENT") {
        throw new WorkflowStepError("file_not_found", `File not found: ${input.fileRef ?? input.filename}`);
      }
      throw err;
    }
    const content =
      input.encoding === "base64"
        ? file.bytes.toString("base64")
        : input.encoding === "json"
          ? JSON.parse(file.bytes.toString("utf8"))
          : file.bytes.toString("utf8");
    return {
      output: {
        fileRef: file.relativeRef,
        folder: file.folder,
        filename: file.filename,
        sizeBytes: file.sizeBytes,
        sha256: file.sha256,
        content,
      },
      outputRef: file.relativeRef,
      preview: { action: "files.read", fileRef: file.relativeRef, sizeBytes: file.sizeBytes },
    };
  },
  async simulate(rawInput, ctx) {
    const input = filesReadSchema.parse(rawInput);
    const { relativeRef: refLabel, filename } = relativeFile(input);
    const sample = ctx.sampleData?.[ctx.step.id] ?? (ctx.step.output ? ctx.sampleData?.[ctx.step.output] : undefined);
    if (sample !== undefined) {
      return {
        output: sample,
        preview: { action: "files.read", fromSample: true },
        dependsOnLiveData: true,
        reviewHints: { dataAccessed: ["files"] },
      };
    }
    return {
      output: {
        fileRef: refLabel,
        filename,
        content: "",
        simulated: true,
      },
      preview: { action: "files.read", fileRef: refLabel, simulated: true },
      dependsOnLiveData: true,
      reviewHints: { dataAccessed: ["files"] },
    };
  },
};

export const filesRenameAction: ActionDefinition = {
  id: "files.rename",
  category: "files",
  label: "Rename file",
  description: "Renames or moves a file within Toro's private automation workspace.",
  inputSchema: filesRenameSchema,
  inputFields: [
    { name: "fileRef", type: "string", description: "Current relative file reference" },
    { name: "folder", type: "string", description: "Current subfolder" },
    { name: "filename", type: "string", description: "Current filename" },
    { name: "newName", type: "string", required: true, description: "New filename" },
    { name: "targetFolder", type: "string", description: "Optional destination subfolder" },
    { name: "overwrite", type: "boolean", defaultValue: false, description: "Overwrite destination if it exists" },
  ],
  outputDescription: "Renamed file descriptor ({ fromRef, fileRef, folder, filename })",
  requiredIntegrations: ["files"],
  permissions: ["write_files"],
  previewBehavior: "side_effect_preview",
  retryable: false,
  async execute(rawInput, ctx) {
    if (ctx.preview) return this.simulate(rawInput, ctx);
    const input = filesRenameSchema.parse(rawInput);
    const root = requireFilesRoot(ctx);
    const src = safeResolveInFilesRoot(root, {
      fileRef: input.fileRef,
      folder: input.folder,
      filename: input.filename,
    });
    const dest = safeResolveInFilesRoot(root, {
      folder: input.targetFolder ?? (src.folder || undefined),
      filename: input.newName,
    });
    if (!fs.existsSync(src.fullPath)) {
      throw new WorkflowStepError("file_not_found", `Source file not found: ${src.relativeRef}`);
    }
    if (fs.existsSync(dest.fullPath) && !input.overwrite && src.fullPath !== dest.fullPath) {
      throw new WorkflowStepError("file_exists", `Destination already exists: ${dest.relativeRef}`);
    }
    ctx.guard();
    ensurePrivateDirectory(dest.directory);
    fs.renameSync(src.fullPath, dest.fullPath);
    return {
      output: {
        fromRef: src.relativeRef,
        fileRef: dest.relativeRef,
        folder: dest.folder,
        filename: dest.filename,
      },
      outputRef: dest.relativeRef,
      preview: { action: "files.rename", fromRef: src.relativeRef, toRef: dest.relativeRef },
    };
  },
  async simulate(rawInput) {
    const input = filesRenameSchema.parse(rawInput);
    const { relativeRef: srcRef, folder: current } = relativeFile(input);
    const { relativeRef: destRef, folder } = relativeFile({ folder: input.targetFolder ?? current, filename: input.newName });
    return {
      output: { fromRef: srcRef, fileRef: destRef, folder, filename: input.newName, simulated: true },
      preview: { action: "files.rename", fromRef: srcRef, toRef: destRef, simulated: true },
      dependsOnLiveData: false,
      reviewHints: { expectedFiles: [destRef] },
    };
  },
};

function organizeSources(input: z.infer<typeof filesOrganizeSchema>) {
  const refs = input.files?.map((item) => relativeFile(typeof item === "string" ? { fileRef: item } : item).relativeRef);
  return { sourceFolder: input.sourceFolder, refs, target: input.targetFolder };
}

export const filesOrganizeAction: ActionDefinition = {
  id: "files.organize",
  category: "files",
  label: "Organize files",
  description: "Moves files into a target folder inside Toro's private automation workspace, optionally grouped by extension or date.",
  inputSchema: filesOrganizeSchema,
  inputFields: [
    { name: "sourceFolder", type: "string", description: "Source subfolder to scan when files list is omitted" },
    { name: "files", type: "array", description: "Explicit list of file references to organize" },
    { name: "targetFolder", type: "string", required: true, description: "Destination subfolder" },
    { name: "groupBy", type: "enum", enumValues: ["none", "extension", "date"], defaultValue: "none", description: "Subfolder grouping strategy" },
    { name: "overwrite", type: "boolean", defaultValue: false, description: "Overwrite existing files in destination" },
  ],
  outputDescription: "List of moved files ({ moved: Array<{ fromRef, toRef }>, count })",
  requiredIntegrations: ["files"],
  permissions: ["write_files"],
  previewBehavior: "side_effect_preview",
  retryable: false,
  async execute(rawInput, ctx) {
    if (ctx.preview) return this.simulate(rawInput, ctx);
    const input = filesOrganizeSchema.parse(rawInput);
    const root = requireFilesRoot(ctx);
    const { sourceFolder, refs, target } = organizeSources(input);
    const fileRefs = refs ?? [];
    if (!refs && sourceFolder) {
      const srcDir = privateDirectory(path.resolve(root), sourceFolder);
      if (fs.existsSync(srcDir)) {
        for (const entry of fs.readdirSync(srcDir, { withFileTypes: true })) {
          if (entry.isFile() && !entry.name.startsWith(".toro-") && !entry.name.endsWith(".part")) {
            fileRefs.push(relativeFile({ folder: sourceFolder, filename: entry.name }).relativeRef);
          }
        }
      }
    }

    const moved: Array<{ fromRef: string; toRef: string }> = [];
    const today = new Date().toISOString().slice(0, 10);

    for (const ref of fileRefs) {
      const src = safeResolveInFilesRoot(root, { fileRef: ref });
      if (!fs.existsSync(src.fullPath)) continue;
      let destFolder = target;
      if (input.groupBy === "extension") {
        const ext = path.extname(src.filename).replace(/^\./, "").toLowerCase() || "other";
        destFolder = `${destFolder}/${ext}`;
      } else if (input.groupBy === "date") {
        destFolder = `${destFolder}/${today}`;
      }
      const dest = safeResolveInFilesRoot(root, { folder: destFolder, filename: src.filename });
      if (fs.existsSync(dest.fullPath) && !input.overwrite && src.fullPath !== dest.fullPath) {
        throw new WorkflowStepError("file_exists", `Destination already exists: ${dest.relativeRef}`);
      }
      ctx.guard();
      ensurePrivateDirectory(dest.directory);
      fs.renameSync(src.fullPath, dest.fullPath);
      moved.push({ fromRef: src.relativeRef, toRef: dest.relativeRef });
    }

    return {
      output: { moved, count: moved.length },
      preview: { action: "files.organize", targetFolder: input.targetFolder, count: moved.length },
    };
  },
  async simulate(rawInput) {
    const input = filesOrganizeSchema.parse(rawInput);
    const { refs, target } = organizeSources(input);
    const count = refs?.length ?? 0;
    return {
      output: { moved: [], plannedCount: count, targetFolder: target, simulated: true },
      preview: { action: "files.organize", targetFolder: target, plannedCount: count, simulated: true },
      dependsOnLiveData: !refs,
      reviewHints: { expectedFiles: [target] },
    };
  },
};

export const fileActions: ActionDefinition[] = [
  filesSaveAction,
  filesReadAction,
  filesRenameAction,
  filesOrganizeAction,
];
