#!/usr/bin/env node

import { readFile } from "node:fs/promises";
import { resolve } from "node:path";
import { fileURLToPath } from "node:url";
import ts from "typescript";

const REQUIRED_DECLARATIONS = ["NETWORK_PROFILES", "DEFAULT_PROFILE"];
const APPROVED_DIRECTORIES = {
  suiteDirectories: ["0xf987396475d0a4c96b722e993a95d8720a6292ad", "0xf8844F90887731FFd607E1f59e39a3918F6eAb35"],
  // Injective Testnet deployment block 152141584. Web Mode 1 is pending.
  previewSuiteDirectories: ["0x227B8A511660244a63a896026644397C081eD26f"],
};

function fail(message) {
  throw new Error(message);
}

function unwrapExpression(expression) {
  let current = expression;
  while (
    ts.isParenthesizedExpression(current) ||
    ts.isAsExpression(current) ||
    ts.isTypeAssertionExpression(current) ||
    ts.isSatisfiesExpression(current) ||
    ts.isNonNullExpression(current)
  ) current = current.expression;
  return current;
}

function staticPropertyName(name, context) {
  if (ts.isComputedPropertyName(name)) fail(`${context} must not use a computed property name`);
  if (ts.isIdentifier(name) || ts.isStringLiteral(name) || ts.isNumericLiteral(name)) return name.text;
  fail(`${context} has an unsupported property name`);
}

function stringLiteralValue(expression, context) {
  const value = unwrapExpression(expression);
  if (!ts.isStringLiteral(value)) fail(`${context} must be a string literal`);
  return value.text;
}

function objectLiteralValue(expression, context) {
  const value = unwrapExpression(expression);
  if (!ts.isObjectLiteralExpression(value)) fail(`${context} must be an object literal`);
  return value;
}

function topLevelConst(sourceFile, name) {
  const matches = [];
  for (const statement of sourceFile.statements) {
    if (!ts.isVariableStatement(statement)) continue;
    for (const declaration of statement.declarationList.declarations) {
      if (ts.isIdentifier(declaration.name) && declaration.name.text === name) {
        matches.push({ declaration, declarationList: statement.declarationList });
      }
    }
  }
  if (matches.length !== 1) fail(`${name} must have exactly one top-level declaration`);
  const match = matches[0];
  if ((match.declarationList.flags & ts.NodeFlags.Const) === 0) fail(`${name} must be declared with const`);
  if (!match.declaration.initializer) fail(`${name} must have an initializer`);
  return match.declaration.initializer;
}

function parseSource(source, fileName) {
  const sourceFile = ts.createSourceFile(fileName, source, ts.ScriptTarget.Latest, true, ts.ScriptKind.TS);
  const diagnostics = sourceFile.parseDiagnostics ?? [];
  if (diagnostics.length > 0) {
    fail(`${fileName} has a TypeScript parse error: ${ts.flattenDiagnosticMessageText(diagnostics[0].messageText, "\n")}`);
  }
  return sourceFile;
}

function validateDirectories(expression, context, approvedAddresses) {
  const directories = unwrapExpression(expression);
  if (!ts.isArrayLiteralExpression(directories)) fail(`${context} must be an array literal`);
  const approved = new Set(approvedAddresses);
  for (const element of directories.elements) {
    const directory = objectLiteralValue(element, context);
    const values = new Map();
    for (const field of directory.properties) {
      if (!ts.isPropertyAssignment(field)) fail(`${context} entries may contain only static property assignments`);
      const key = staticPropertyName(field.name, context);
      if (values.has(key)) fail(`${context} entry defines ${key} more than once`);
      values.set(key, stringLiteralValue(field.initializer, `${context}.${key}`));
    }
    if (values.size !== 2 || !values.get("name")?.trim() || !approved.delete(values.get("address"))) {
      fail(`${context} must contain only named, unique, approved deployment addresses`);
    }
  }
}

export function validateReleaseProfileSource(source, fileName = "profile.ts") {
  const sourceFile = parseSource(source, fileName);
  const declarations = new Map(REQUIRED_DECLARATIONS.map((name) => [name, topLevelConst(sourceFile, name)]));
  const defaultProfile = stringLiteralValue(declarations.get("DEFAULT_PROFILE"), "DEFAULT_PROFILE");
  const profileMap = objectLiteralValue(declarations.get("NETWORK_PROFILES"), "NETWORK_PROFILES");
  const profileIds = [];
  const seen = new Set();

  for (const property of profileMap.properties) {
    if (!ts.isPropertyAssignment(property)) {
      fail("NETWORK_PROFILES may contain only static property assignments");
    }
    const profileId = staticPropertyName(property.name, "NETWORK_PROFILES");
    if (seen.has(profileId)) fail(`NETWORK_PROFILES contains duplicate profile ${JSON.stringify(profileId)}`);
    seen.add(profileId);
    profileIds.push(profileId);
    const context = `NETWORK_PROFILES[${JSON.stringify(profileId)}]`;
    const profile = objectLiteralValue(property.initializer, context);
    const directoryFields = new Map();
    for (const field of profile.properties) {
      if (!ts.isPropertyAssignment(field)) fail(`${context} may contain only static property assignments`);
      const key = staticPropertyName(field.name, context);
      if (!Object.hasOwn(APPROVED_DIRECTORIES, key)) continue;
      if (directoryFields.has(key)) fail(`${context}.${key} must be defined exactly once`);
      directoryFields.set(key, field.initializer);
    }
    if (!directoryFields.has("suiteDirectories")) fail(`${context}.suiteDirectories must be defined exactly once`);
    for (const [key, initializer] of directoryFields) {
      validateDirectories(initializer, `${context}.${key}`, profileId === "injective-testnet" ? APPROVED_DIRECTORIES[key] : []);
    }
  }
  if (!seen.has(defaultProfile)) {
    fail(`DEFAULT_PROFILE ${JSON.stringify(defaultProfile)} is not a key in NETWORK_PROFILES`);
  }
  return { defaultProfile, profileIds };
}

export async function validateReleaseProfileFile(path) {
  return validateReleaseProfileSource(await readFile(path, "utf8"), path);
}

async function main() {
  const sourcePath = process.argv[2]
    ? resolve(process.cwd(), process.argv[2])
    : fileURLToPath(new URL("../src/lib/profile.ts", import.meta.url));
  try {
    const result = await validateReleaseProfileFile(sourcePath);
    console.log(`WEB RELEASE PROFILE: PASS (default=${result.defaultProfile}, profiles=${result.profileIds.length})`);
  } catch (error) {
    console.error(`WEB RELEASE PROFILE: FAIL: ${error instanceof Error ? error.message : String(error)}`);
    process.exitCode = 1;
  }
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) await main();
