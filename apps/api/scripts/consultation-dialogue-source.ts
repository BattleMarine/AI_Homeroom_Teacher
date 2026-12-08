import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { readFileSync, readdirSync, statSync } from "node:fs";
import { resolve } from "node:path";
import { pathToFileURL } from "node:url";

export const dialogueSourceRoot = process.env.CONSULTATION_DIALOGUE_SOURCE_ROOT ?? "src";
assert.match(dialogueSourceRoot, /^(?:src|test-results\/consultation-dialogue\/baseline-[a-z0-9-]+\/src)$/);

export function importDialogueSource<T>(module: string): Promise<T> {
  return import(pathToFileURL(resolve(dialogueSourceRoot, module)).href);
}

export function fingerprintDialogueSource() {
  const digest = createHash("sha256");
  for (const relative of readdirSync(dialogueSourceRoot, { encoding: "utf8", recursive: true }).sort()) {
    const file = resolve(dialogueSourceRoot, relative);
    if (!statSync(file).isFile()) continue;
    const data = readFileSync(file);
    digest.update(`${relative.replaceAll("\\", "/")}\0${data.length}\0`).update(data);
  }
  return digest.digest("hex");
}
