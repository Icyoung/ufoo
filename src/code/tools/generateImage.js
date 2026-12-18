"use strict";

const fs = require("node:fs");
const path = require("node:path");
const { randomUUID } = require("node:crypto");
const { resolveWorkspacePath, ensureParentDir } = require("./common");
const { sniffMediaType, mediaTypeFromPath } = require("./readImage");
const { MAX_IMAGE_BYTES, previewRevision } = require("../../runtime/attachments");

const MAX_REFERENCES = 16;
const MAX_REFERENCE_BYTES = 32 * 1024 * 1024;
const PNG_SIGNATURE = Buffer.from("89504e470d0a1a0a", "hex");
const PNG_END = Buffer.from("0000000049454e44ae426082", "hex");

function pngDimensions(buffer) {
  if (!Buffer.isBuffer(buffer) || buffer.length < 57 || !buffer.subarray(0, 8).equals(PNG_SIGNATURE)
    || buffer.readUInt32BE(8) !== 13 || buffer.toString("ascii", 12, 16) !== "IHDR" || !buffer.subarray(-12).equals(PNG_END)) return null;
  const width = buffer.readUInt32BE(16), height = buffer.readUInt32BE(20);
  if (!width || !height || width * height > 32 * 1024 * 1024) return null;
  let pixels = false;
  for (let offset = 33; offset < buffer.length; ) {
    if (offset + 12 > buffer.length) return null;
    const length = buffer.readUInt32BE(offset);
    const type = buffer.toString("ascii", offset + 4, offset + 8);
    offset += length + 12;
    if (type === "IDAT" && length) pixels = true;
    if (type === "IEND") return pixels && offset === buffer.length ? { width, height } : null;
  }
  return null;
}

// JPEG frames store the dimensions in their Start of Frame segment. Skip
// metadata by length so a thumbnail embedded in EXIF cannot set the size.
function jpegDimensions(buffer) {
  if (buffer.length < 16 || buffer.readUInt16BE(0) !== 0xffd8 || buffer.readUInt16BE(buffer.length - 2) !== 0xffd9) return null;
  let frame = null;
  for (let i = 2; i + 4 < buffer.length;) {
    if (buffer[i++] !== 0xff) return null;
    while (buffer[i] === 0xff) i++;
    if (i + 3 > buffer.length) return null;
    const marker = buffer[i++];
    const length = buffer.readUInt16BE(i);
    if (length < 2 || i + length >= buffer.length - 2) return null;
    if (marker === 0xda) return frame;
    if (marker >= 0xc0 && marker <= 0xcf && ![0xc4, 0xc8, 0xcc].includes(marker)) {
      if (length < 8) return null;
      const width = buffer.readUInt16BE(i + 5), height = buffer.readUInt16BE(i + 3);
      if (!width || !height || width * height > 32 * 1024 * 1024) return null;
      frame = { width, height };
    }
    i += length;
  }
  return null;
}

function readReferences(workspaceRoot, paths) {
  let bytes = 0;
  return paths.map(file => {
    const { resolved } = resolveWorkspacePath(workspaceRoot, file);
    const stat = fs.statSync(resolved);
    bytes += stat.size;
    if (!stat.isFile() || stat.size > MAX_IMAGE_BYTES || bytes > MAX_REFERENCE_BYTES) {
      throw new Error("Reference images must be files up to 10 MiB each and 32 MiB combined.");
    }
    const data = fs.readFileSync(resolved);
    const mime = sniffMediaType(data);
    if (!["image/png", "image/jpeg", "image/webp"].includes(mime) || mime !== mediaTypeFromPath(resolved)
      || (mime === "image/png" && !pngDimensions(data)) || (mime === "image/jpeg" && !jpegDimensions(data))) {
      throw new Error("Use a valid PNG, JPEG or WebP reference with the matching file extension.");
    }
    return `data:${mime};base64,${data.toString("base64")}`;
  });
}

function validSize(size) {
  if (size === "auto") return true;
  if (!/^\d{3,4}x\d{3,4}$/.test(size)) return false;
  const [w, h] = size.split("x").map(Number);
  return w % 16 === 0 && h % 16 === 0 && Math.max(w, h) <= 3840
    && Math.max(w, h) <= 3 * Math.min(w, h) && w * h >= 655360 && w * h <= 8294400;
}

function withImageType(file, type) {
  if (mediaTypeFromPath(file) === type) return file;
  return file.slice(0, -path.extname(file).length) + (type === "image/jpeg" ? ".jpg" : ".png");
}

function checkOutputParent(resolved) {
  // Avoid starting a billable request when the path is already unusable.
  let dir = path.dirname(resolved);
  while (!fs.lstatSync(dir, { throwIfNoEntry: false })) {
    const parent = path.dirname(dir);
    if (parent === dir) throw new Error("The output directory is unavailable.");
    dir = parent;
  }
  if (!fs.statSync(dir).isDirectory()) throw new Error("The output parent must be a directory.");
  fs.accessSync(dir, fs.constants.W_OK | fs.constants.X_OK);
}

async function runGenerateImageTool(args, context, generate) {
  const { workspaceRoot, signal, turnId, deadlineMs } = context;
  const { reference_images = [], size = "auto", quality = "auto", background = "opaque" } = args;
  const prompt = args.prompt.trim();
  if (!prompt || !validSize(size)) {
    return { ok: false, code: "image_invalid_input", error: "Provide a prompt and use auto or a supported image size such as 1024x1024." };
  }
  const { format = "png", label = "This service", maxReferences = MAX_REFERENCES } = generate.profile || {};
  const extension = format === "jpeg" ? ".jpg" : ".png";
  const requested = args.path == null ? `generated-images/${randomUUID()}${extension}` : args.path.trim();
  let resolved, images;
  try {
    const requestedType = mediaTypeFromPath(requested);
    if (!["image/png", "image/jpeg"].includes(requestedType)) throw new Error("Use a .png, .jpg or .jpeg output path.");
    if (format !== "auto" && requestedType !== `image/${format}`) {
      throw new Error(`The active image provider uses ${extension}. Choose that extension or omit path.`);
    }
    if (reference_images.length > maxReferences) {
      throw new Error(`${label} accepts up to ${maxReferences} references.`);
    }
    ({ resolved } = resolveWorkspacePath(workspaceRoot, requested));
    const outputs = [resolved];
    if (format === "auto") outputs.push(withImageType(resolved, requestedType === "image/png" ? "image/jpeg" : "image/png"));
    if (outputs.some(file => fs.lstatSync(file, { throwIfNoEntry: false }))) {
      return { ok: false, code: "image_exists", error: "The output already exists. Choose a new path to preserve the original." };
    }
    checkOutputParent(resolved);
    images = readReferences(workspaceRoot, reference_images);
  } catch (error) {
    return { ok: false, code: "image_invalid_input", error: error.message };
  }
  const result = await generate({ prompt, images, size, quality, background }, { signal, turnId, deadlineMs });
  if (signal?.aborted) return { ok: false, code: "cancelled", error: "Image request cancelled." };
  if (!result.ok) return result;
  const mediaType = sniffMediaType(result.bytes);
  const dimensions = mediaType === "image/jpeg" ? jpegDimensions(result.bytes) : pngDimensions(result.bytes);
  if (!dimensions) return { ok: false, code: "image_invalid_response", error: "The provider returned an invalid or incomplete image. No file was saved. Do not retry automatically." };
  resolved = withImageType(resolved, mediaType);
  try {
    // Revalidate after the network round trip. Never replace a file created
    // by a concurrent worker, even when the first existence check succeeded.
    resolveWorkspacePath(workspaceRoot, resolved);
    ensureParentDir(resolved);
    resolveWorkspacePath(workspaceRoot, resolved);
    const temp = path.join(path.dirname(resolved), `.ufoo-${randomUUID()}.tmp`);
    const fd = fs.openSync(temp, "wx", 0o600);
    try {
      fs.writeFileSync(fd, result.bytes);
      fs.linkSync(temp, resolved);
    } finally {
      fs.closeSync(fd);
      fs.unlinkSync(temp);
    }
    return { ok: true, kind: "generated_image", path: path.relative(workspaceRoot, resolved),
      revision: previewRevision(fs.statSync(resolved)),
      mediaType, ...dimensions, bytes: result.bytes.length, model: result.model,
      action: images.length ? "edit" : "generate" };
  } catch (error) {
    return { ok: false, code: "image_save_failed", error: `The provider rendered an image but saving failed (${error.code || "invalid path"}). Do not regenerate automatically.` };
  }
}

module.exports = { runGenerateImageTool, MAX_REFERENCES };
