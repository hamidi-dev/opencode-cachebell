// A portable JSON-schema RPC definition (Rpc.define is an identity helper).
// Keeping it dependency-free also lets OpenCode 1 load the main entrypoint.
const sessionInput = {
  type: "object",
  properties: { sessionIDs: { type: "array", items: { type: "string" } } },
  required: ["sessionIDs"],
  additionalProperties: false,
};

const activeKeepwarm = {
  type: "array",
  items: {
    type: "object",
    properties: {
      sessionID: { type: "string" },
      remainingMs: { type: "number" },
    },
    required: ["sessionID", "remainingMs"],
    additionalProperties: false,
  },
};

export const CacheBellRPC = {
  id: "cachebell",
  methods: {
    keepwarmStatus: {
      input: sessionInput,
      output: activeKeepwarm,
    },
    collect: {
      input: sessionInput,
      output: {
        type: "object",
        properties: {
          warnings: {
            type: "array",
            items: {
              type: "object",
              properties: {
                sessionID: { type: "string" },
                title: { type: "string" },
                message: { type: "string" },
                sound: { anyOf: [{ type: "boolean" }, { type: "string" }] },
                notification: { type: "boolean" },
              },
              required: ["sessionID", "title", "message", "sound", "notification"],
              additionalProperties: false,
            },
          },
          notices: {
            type: "array",
            items: {
              type: "object",
              properties: {
                sessionID: { type: "string" },
                message: { type: "string" },
                variant: { type: "string", enum: ["info", "warning", "error"] },
              },
              required: ["sessionID", "message", "variant"],
              additionalProperties: false,
            },
          },
          keepwarm: activeKeepwarm,
        },
        required: ["warnings"],
        additionalProperties: false,
      },
    },
  },
  events: {},
};
