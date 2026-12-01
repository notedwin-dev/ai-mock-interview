import type { NextConfig } from "next";

const nextConfig: NextConfig = {
  /* config options here */
  // Remote phone testing through HTTPS tunnels: Next blocks dev-only assets,
  // HMR sockets and Server Actions from hostnames other than localhost unless
  // they are explicitly allowed (wildcard matches exactly one label).
  allowedDevOrigins: ["*.ngrok-free.app", "*.trycloudflare.com"],
  experimental: {
    serverActions: {
      allowedOrigins: ["*.ngrok-free.app", "*.trycloudflare.com"],
    },
  },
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
