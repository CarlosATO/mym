import type { NextConfig } from "next";
import { execSync } from "node:child_process";
import { readFileSync } from "node:fs";
import path from "node:path";

const packageJson = JSON.parse(
  readFileSync(path.join(process.cwd(), "package.json"), "utf8"),
) as { version?: string };

function resolveBuildId() {
  const fromEnv = (process.env.RAILWAY_GIT_COMMIT_SHA || process.env.GIT_COMMIT_SHA || "")
    .trim()
    .slice(0, 7);
  if (fromEnv) return fromEnv;

  try {
    const fromGit = execSync("git rev-parse --short=7 HEAD", {
      stdio: ["ignore", "pipe", "ignore"],
    })
      .toString()
      .trim()
      .slice(0, 7);
    if (fromGit) return fromGit;
  } catch {
    // Build sin repositorio Git disponible: usar fallback seguro.
  }

  return "dev";
}

const nextConfig: NextConfig = {
  serverExternalPackages: ["pdf-parse", "@napi-rs/canvas"],
  env: {
    NEXT_PUBLIC_APP_VERSION: packageJson.version ?? "0.2.0",
    NEXT_PUBLIC_APP_BUILD_ID: resolveBuildId(),
    NEXT_PUBLIC_APP_BUILD_TIME: new Date().toISOString(),
    NEXT_PUBLIC_AUTH_EPOCH: "2026-12-29-1",
  },
  experimental: {
    turbopackFileSystemCacheForDev: false,
  },
};

export default nextConfig;
