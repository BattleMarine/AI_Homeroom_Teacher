import { spawn } from "node:child_process";
import { copyFile, mkdir, readdir, unlink } from "node:fs/promises";
import { createRequire } from "node:module";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const require = createRequire(import.meta.url);
const apiDirectory = fileURLToPath(new URL("../", import.meta.url));
const compiler = spawn(process.execPath, [require.resolve("typescript/bin/tsc"), "-p", "tsconfig.json"], {
  cwd: apiDirectory, stdio: "inherit", windowsHide: true,
});
for (const signal of ["SIGINT", "SIGTERM"]) process.once(signal, () => compiler.kill(signal));
const code = await new Promise((resolve, reject) => { compiler.once("error", reject); compiler.once("exit", (status) => resolve(status ?? 1)); });
if (code !== 0) process.exit(Number(code));

// 서버는 실행 파일 옆의 migration 목록도 검사하므로 빌드에 같은 SQL 원본을 포함한다.
const source = join(apiDirectory, "src", "db", "migrations");
const destination = join(apiDirectory, "dist", "db", "migrations");
const sqlFiles = (await readdir(source)).filter(name => name.endsWith(".sql")).sort();
await mkdir(destination, { recursive: true });
for (const name of sqlFiles) await copyFile(join(source, name), join(destination, name));
// 생성된 migration 폴더의 오래된 SQL만 정리한다. DB나 소스 파일은 대상이 아니다.
for (const name of await readdir(destination)) {
  const target = join(destination, name);
  if (name.endsWith(".sql") && !sqlFiles.includes(name) && dirname(target) === destination) await unlink(target);
}
