import type { Metadata } from "next";
import { Geist, Geist_Mono } from "next/font/google";
import Link from "next/link";
import "./globals.css";

const geistSans = Geist({
  variable: "--font-geist-sans",
  subsets: ["latin"],
});

const geistMono = Geist_Mono({
  variable: "--font-geist-mono",
  subsets: ["latin"],
});

export const metadata: Metadata = {
  title: "Cache Consistency Lab",
  description:
    "Published in Drupal, stale on the website — a headless caching demo.",
};

export default function RootLayout({ children }: LayoutProps<"/">) {
  return (
    <html lang="en" className={`${geistSans.variable} ${geistMono.variable}`}>
      <body>
        <header className="site-header">
          <Link href="/" className="brand">
            Cache Consistency Lab
          </Link>
          <nav>
            <Link href="/articles">Articles</Link>
          </nav>
        </header>
        <div className="site-content">{children}</div>
      </body>
    </html>
  );
}
