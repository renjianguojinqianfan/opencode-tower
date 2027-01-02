import {
  isCallExpression,
  isExportDeclaration,
  isExternalModuleReference,
  isIdentifier,
  isImportDeclaration,
  isImportEqualsDeclaration,
  isImportTypeNode,
  isLiteralTypeNode,
  isStringLiteral,
  SyntaxKind,
  type Node,
} from "typescript/ast";
import type { API } from "typescript/sync";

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

function moduleSpecifier(node: Node): string | undefined {
  if ((isImportDeclaration(node) || isExportDeclaration(node)) && node.moduleSpecifier && isStringLiteral(node.moduleSpecifier)) {
    return node.moduleSpecifier.text;
  }
  if (
    isImportEqualsDeclaration(node) &&
    isExternalModuleReference(node.moduleReference) &&
    node.moduleReference.expression &&
    isStringLiteral(node.moduleReference.expression)
  ) {
    return node.moduleReference.expression.text;
  }
  if (
    isImportTypeNode(node) &&
    node.argument &&
    isLiteralTypeNode(node.argument) &&
    isStringLiteral(node.argument.literal)
  ) {
    return node.argument.literal.text;
  }
  if (isCallExpression(node)) {
    const expression = node.expression;
    const argument = node.arguments[0];
    if (expression && argument && isStringLiteral(argument)) {
      const isDynamicImport = expression.kind === SyntaxKind.ImportKeyword;
      const isRequire = isIdentifier(expression) && expression.text === "require";
      if (isDynamicImport || isRequire) return argument.text;
    }
  }
  return undefined;
}

export function collectModuleSpecifiers(ts: API, source: string, fileName = "module.ts"): string[] {
  const retained = ts.createSourceFile(fileName, source);
  try {
    const specifiers: string[] = [];
    const visit = (node: Node): void => {
      const specifier = moduleSpecifier(node);
      if (specifier !== undefined) specifiers.push(specifier);
      node.forEachChild(visit);
    };
    retained.sourceFile.forEachChild(visit);
    return specifiers;
  } finally {
    retained.dispose();
  }
}
