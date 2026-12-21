import metadataSchema from "../schemas/metadata.schema.json" with { type: "json" };
import resultSchema from "../schemas/result.schema.json" with { type: "json" };
import submissionSchema from "../schemas/submission.schema.json" with { type: "json" };
import taskSchema from "../schemas/task.schema.json" with { type: "json" };
import { TriggerError } from "./types.ts";

type Schema = Record<string, unknown>;

export const SCHEMAS = {
  task: taskSchema as Schema,
  result: resultSchema as Schema,
  submission: submissionSchema as Schema,
  metadata: metadataSchema as Schema,
};

const ANNOTATIONS = new Set(["$schema", "$id", "$defs", "title", "description"]);

function typeMatches(type: unknown, value: unknown): boolean {
  if (type === "object") return typeof value === "object" && value !== null && !Array.isArray(value);
  if (type === "array") return Array.isArray(value);
  if (type === "integer") return Number.isSafeInteger(value);
  return typeof value === type;
}

/** Checks the JSON Schema keywords our schemas use. Throws on any other keyword, so none is silently skipped. */
function check(schema: Schema, value: unknown, path: string, root: Schema): string | null {
  const isObject = typeMatches("object", value);
  const record = value as Record<string, unknown>;
  for (const [keyword, rule] of Object.entries(schema)) {
    if (ANNOTATIONS.has(keyword)) continue;
    let error: string | null = null;
    switch (keyword) {
      case "$ref": {
        const name = String(rule).replace("#/$defs/", "");
        error = check((root.$defs as Record<string, Schema>)[name], value, path, root);
        break;
      }
      case "type":
        if (!typeMatches(rule, value)) return `${path} must be ${String(rule)}`;
        break;
      case "const":
        if (value !== rule) error = `${path} must be ${JSON.stringify(rule)}`;
        break;
      case "enum":
        if (!(rule as unknown[]).includes(value)) error = `${path} must be one of ${JSON.stringify(rule)}`;
        break;
      case "pattern":
        if (typeof value === "string" && !new RegExp(rule as string, "u").test(value)) error = `${path} has the wrong format`;
        break;
      case "minLength":
        if (typeof value === "string" && [...value].length < (rule as number)) error = `${path} is too short`;
        break;
      case "maxLength":
        if (typeof value === "string" && [...value].length > (rule as number)) error = `${path} is too long`;
        break;
      case "minimum":
        if (typeof value === "number" && value < (rule as number)) error = `${path} is too small`;
        break;
      case "maximum":
        if (typeof value === "number" && value > (rule as number)) error = `${path} is too large`;
        break;
      case "minItems":
        if (Array.isArray(value) && value.length < (rule as number)) error = `${path} has too few items`;
        break;
      case "maxItems":
        if (Array.isArray(value) && value.length > (rule as number)) error = `${path} has too many items`;
        break;
      case "uniqueItems":
        if (rule && Array.isArray(value) && new Set(value.map((item) => JSON.stringify(item))).size !== value.length) {
          error = `${path} has repeated items`;
        }
        break;
      case "maxProperties":
        if (isObject && Object.keys(record).length > (rule as number)) error = `${path} has too many properties`;
        break;
      case "items":
        if (Array.isArray(value)) {
          for (let i = 0; i < value.length && !error; i += 1) error = check(rule as Schema, value[i], `${path}[${i}]`, root);
        }
        break;
      case "required":
        if (isObject) {
          const missing = (rule as string[]).find((key) => !Object.hasOwn(record, key));
          if (missing) error = `${path}.${missing} is missing`;
        }
        break;
      case "properties":
        if (isObject) {
          for (const [key, sub] of Object.entries(rule as Record<string, Schema>)) {
            if (!error && Object.hasOwn(record, key)) error = check(sub, record[key], `${path}.${key}`, root);
          }
        }
        break;
      case "additionalProperties":
        if (isObject) {
          const known = (schema.properties ?? {}) as Record<string, Schema>;
          for (const key of Object.keys(record)) {
            if (error || Object.hasOwn(known, key)) continue;
            error = rule === false ? `${path}.${key} is not allowed` : check(rule as Schema, record[key], `${path}.${key}`, root);
          }
        }
        break;
      case "oneOf": {
        const matches = (rule as Schema[]).filter((option) => check(option, value, path, root) === null);
        if (matches.length !== 1) error = `${path} does not match exactly one allowed form`;
        break;
      }
      default:
        throw new Error(`Schema keyword "${keyword}" is not supported`);
    }
    if (error) return error;
  }
  return null;
}

export function assertSchema(name: keyof typeof SCHEMAS, value: unknown): void {
  const error = check(SCHEMAS[name], value, name, SCHEMAS[name]);
  if (error) throw new TriggerError("ERR_SCHEMA", error);
}
