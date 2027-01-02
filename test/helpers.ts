import { parse } from "@babel/parser";
import type { Node } from "@babel/types";

const AST_METADATA = new Set(["loc", "start", "end", "extra", "leadingComments", "innerComments", "trailingComments"]);

export function walkAst(node: unknown, visit: (node: Node) => void): void {
  if (node === null || typeof node !== "object" || !("type" in node) || typeof node.type !== "string") return;
  visit(node as Node);
  for (const [key, value] of Object.entries(node)) {
    if (AST_METADATA.has(key)) continue;
    if (Array.isArray(value)) value.forEach((child) => walkAst(child, visit));
    else walkAst(value, visit);
  }
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

function matchesType(type: string, value: unknown): boolean {
  switch (type) {
    case "object":
      return isRecord(value);
    case "array":
      return Array.isArray(value);
    case "string":
      return typeof value === "string";
    case "number":
      return typeof value === "number" && Number.isFinite(value);
    case "boolean":
      return typeof value === "boolean";
    case "null":
      return value === null;
    default:
      return false;
  }
}

function schemaTypes(schema: Record<string, unknown>): unknown[] {
  if (schema.type === undefined) return [];
  return Array.isArray(schema.type) ? schema.type : [schema.type];
}

// Validate the JSON Schema subset used by registered tool inputs and TowerRpc.
export function validateSchema(schema: unknown, value: unknown, path = "$"): string[] {
  if (!isRecord(schema)) return [`${path}: invalid schema`];
  const errors: string[] = [];

  if (schema.enum !== undefined && (!Array.isArray(schema.enum) || !schema.enum.includes(value))) {
    errors.push(`${path}: not in enum`);
  }
  if (Array.isArray(schema.oneOf)) {
    const matches = schema.oneOf.filter((branch) => validateSchema(branch, value, path).length === 0).length;
    if (matches !== 1) errors.push(`${path}: expected exactly one matching schema`);
  }
  if (Array.isArray(schema.anyOf) && !schema.anyOf.some((branch) => validateSchema(branch, value, path).length === 0)) {
    errors.push(`${path}: no matching schema`);
  }

  const types = schemaTypes(schema);
  if (schema.type !== undefined && !types.some((type) => typeof type === "string" && matchesType(type, value))) {
    errors.push(`${path}: type mismatch`);
    return errors;
  }

  const allowsObject = types.length === 0 || types.includes("object");
  if (allowsObject && isRecord(value)) {
    const properties = isRecord(schema.properties) ? schema.properties : {};
    for (const key of Array.isArray(schema.required) ? schema.required : []) {
      if (typeof key === "string" && !Object.prototype.hasOwnProperty.call(value, key)) {
        errors.push(`${path}.${key}: missing required`);
      }
    }
    for (const [key, property] of Object.entries(value)) {
      const propertySchema = properties[key];
      if (propertySchema !== undefined) {
        errors.push(...validateSchema(propertySchema, property, `${path}.${key}`));
      } else if (schema.additionalProperties === false) {
        errors.push(`${path}.${key}: additional property`);
      } else if (schema.additionalProperties !== undefined && schema.additionalProperties !== true) {
        errors.push(...validateSchema(schema.additionalProperties, property, `${path}.${key}`));
      }
    }
  }

  const allowsArray = types.length === 0 || types.includes("array");
  if (allowsArray && Array.isArray(value) && schema.items !== undefined) {
    value.forEach((item, index) => errors.push(...validateSchema(schema.items, item, `${path}[${index}]`)));
  }
  return errors;
}

function stringLiteralValue(node: Node | null | undefined): string | undefined {
  return node?.type === "StringLiteral" ? node.value : undefined;
}

function moduleSpecifier(node: Node): string | undefined {
  if (node.type === "ImportDeclaration") return stringLiteralValue(node.source);
  if (node.type === "ExportNamedDeclaration" || node.type === "ExportAllDeclaration") {
    return stringLiteralValue(node.source);
  }
  if (node.type === "TSImportEqualsDeclaration" && node.moduleReference.type === "TSExternalModuleReference") {
    return stringLiteralValue(node.moduleReference.expression);
  }
  if (node.type === "TSImportType") return stringLiteralValue(node.argument);
  if (node.type === "CallExpression") {
    const argument = stringLiteralValue(node.arguments[0]);
    if (argument !== undefined && (
      (node.callee.type === "Identifier" && node.callee.name === "require") ||
      node.callee.type === "Import"
    )) return argument;
  }
  if (node.type === "ImportExpression") return stringLiteralValue(node.source);
  return undefined;
}

export function collectModuleSpecifiers(source: string, fileName = "module.ts"): string[] {
  const ast = parse(source, { sourceType: "module", sourceFilename: fileName, plugins: ["typescript", "jsx"] });
  const specifiers: string[] = [];
  walkAst(ast.program, (node) => {
    const specifier = moduleSpecifier(node);
    if (specifier !== undefined) specifiers.push(specifier);
  });
  return specifiers;
}
