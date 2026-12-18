"use strict";

const { describeImageGeneration } = require("../../prompts/native/toolDescriptions/generateImage");
const { runGenerateImageTool, MAX_REFERENCES } = require("../../../code/tools/generateImage");

function createImageGenerationCapability() {
  return {
    id: "image-generation", version: "1.0",
    tools: [{
      name: "generate_image", binding: "generate_image",
      describeBinding: generate => describeImageGeneration(generate.profile),
      permissions: ["workspace.read", "workspace.write"],
      inputSchema: {
        type: "object", additionalProperties: false, required: ["prompt"],
        properties: {
          prompt: { type: "string", minLength: 1, maxLength: 32000 },
          path: { type: "string", minLength: 1, description: "New workspace-relative image path. Use the service's file extension." },
          reference_images: { type: "array", items: { type: "string", minLength: 1 }, maxItems: MAX_REFERENCES,
            description: "Local PNG, JPEG or WebP paths for edits. Maximum 10 MiB each and 32 MiB total." },
          size: { type: "string", description: "auto or WIDTHxHEIGHT such as 1024x1024, 1536x1024, 1024x1536 or 1536x864. Use multiples of 16." },
          quality: { type: "string", enum: ["auto", "low", "medium", "high"] },
          background: { type: "string", enum: ["opaque", "transparent"] },
        },
      },
      async handler(args, context, generate) {
        const emit = (event) => {
          try { context.onToolEvent?.({ tool: "generate_image", args: { path: args.path }, ...event }); }
          catch { /* A display observer must never cause another request. */ }
        };
        emit({ phase: "start" });
        const result = await runGenerateImageTool(args, context, generate);
        emit({ phase: result.ok ? "end" : "error", result, error: result.error || "" });
        return result;
      },
    }],
  };
}

module.exports = { createImageGenerationCapability };
