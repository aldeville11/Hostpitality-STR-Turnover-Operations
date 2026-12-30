import type { Metadata } from "next";
import { preload } from "react-dom";
import "./fonts.css";
import "./globals.css";

export const metadata: Metadata = {
  title: "Hostpitality — Turnover Operations",
  description:
    "AI-powered turnover operations for short-term rental cleaning teams and managers.",
};

export default function RootLayout({ children }: Readonly<{ children: React.ReactNode }>) {
  preload("/fonts/outfit-latin.woff2", { as: "font", type: "font/woff2", crossOrigin: "anonymous" });
  preload("/fonts/source-sans-3-latin.woff2", { as: "font", type: "font/woff2", crossOrigin: "anonymous" });

  return (
    <html lang="en" className="h-full">
      <body className="min-h-full antialiased">{children}</body>
    </html>
  );
}
