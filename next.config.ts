import type { NextConfig } from "next";

const nextConfig: NextConfig = {
  // Allow cloud-agent / preview hosts to load Next.js HMR assets in development.
  allowedDevOrigins: [
    "*.agent.cvm.dev",
    "*.cursor.sh",
    "localhost",
    "127.0.0.1",
  ],
  // Self-hosted fonts are fixed files; rename them if they are ever replaced.
  async headers() {
    return [
      {
        source: "/fonts/:file*.woff2",
        headers: [{ key: "Cache-Control", value: "public, max-age=31536000, immutable" }],
      },
    ];
  },
};

export default nextConfig;
