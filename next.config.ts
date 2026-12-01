import type { NextConfig } from "next";

/** Hosts used only for remote phone testing through an HTTPS tunnel. */
const TUNNEL_ORIGINS = ["*.ngrok-free.app", "*.trycloudflare.com"];
// Both lists below are development-only. `allowedDevOrigins` is ignored by a
// production build, but `serverActions.allowedOrigins` is NOT: the Server Action
// origin check runs in every environment (staging included, which also builds
// with NODE_ENV=production). Tunnel domains are registrable by anyone, so they
// must never widen the deployed origin check.
const isLocalDev = process.env.NODE_ENV === "development";

const nextConfig: NextConfig = {
  /* config options here */
  // Remote phone testing: Next blocks dev-only assets, HMR sockets and Server
  // Actions from hostnames other than localhost unless they are allowed here
  // (a `*` wildcard matches exactly one label).
  ...(isLocalDev ? { allowedDevOrigins: TUNNEL_ORIGINS } : {}),
  experimental: isLocalDev
    ? { serverActions: { allowedOrigins: TUNNEL_ORIGINS } }
    : {},
  cacheComponents: true,
  partialPrefetching: true,
  // Only the Docker image needs standalone output; enabling it locally makes
  // `next start` unusable, so it is opted into via BUILD_STANDALONE=1.
  output: process.env.BUILD_STANDALONE === "1" ? "standalone" : undefined,
  turbopack: {
    rules: {
      "*.css": {
        loaders: ["@tailwindcss/turbopack"],
        as: "*.css",
      },
    },
  },
};

export default nextConfig;
