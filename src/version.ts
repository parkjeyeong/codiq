import { createRequire } from "node:module";

// src/version.ts 와 번들 결과인 dist/index.js 모두 package.json 바로 아래 디렉터리에 있다.
const packageJson = createRequire(import.meta.url)("../package.json") as {
  name: string;
  version: string;
};

export const PACKAGE_NAME = packageJson.name;
export const VERSION = packageJson.version;
