"use strict";

function describeImageGeneration({ label = "the image provider", format = "png", maxReferences = 16 } = {}) {
  return [
    "Generate an image or edit references when the user requests an image or their task requires a new image asset. Use read_image for analysis.",
    `Send only the image prompt and up to ${maxReferences} relevant references to ${label}. Its quota and charges apply. Exclude secrets and unrelated context.`,
    format === "png" ? "Use a new .png path. Transparency is available when supported by the image model."
      : `Use an opaque background. ${format === "jpeg" ? "Use a .jpg path." : "The output may be PNG or JPEG."} Size sets a preferred aspect ratio and resolution.`,
    "Describe the desired result in prompt. For edits supply workspace paths in reference_images, in order. For a new image omit reference_images.",
    "Omit path for a unique file under generated-images/ unless the task specifies a destination. Existing files are preserved.",
    "Do not repeat an uncertain request. Report the actual returned path only on success. Use read_image to inspect it when needed.",
  ].join("\n");
}

module.exports = { describeImageGeneration };
