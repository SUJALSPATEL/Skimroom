/** Facts used on more than one page. The site address is worked out in `resolveSite`. */
export const release = {
  version: "0.1.0-alpha.2",
  /** Set to true once this version is on npm. Until then, the pages say so. */
  onNpm: false,
  /** What `npm install skimroom@alpha` installs while `onNpm` is false. */
  previous: "0.1.0-alpha.1",
};

export const links = {
  github: "https://github.com/SUJALSPATEL/Skimroom",
  npm: "https://www.npmjs.com/package/skimroom",
  issues: "https://github.com/SUJALSPATEL/Skimroom/issues",
  docs: "https://github.com/SUJALSPATEL/Skimroom/blob/main",
  author: "https://sujalspatel.vercel.app",
};

/** Public pages, in navigation order. The sitemap is made from this list. */
export const pages = [
  { path: "/", file: "index", nav: "Home" },
  { path: "/installation", file: "installation", nav: "Installation" },
  { path: "/docs", file: "docs", nav: "Docs" },
  { path: "/integrations", file: "integrations", nav: "Integrations" },
  { path: "/architecture", file: "architecture", nav: "Architecture" },
  { path: "/benchmarks", file: "benchmarks", nav: "Benchmarks" },
  { path: "/faq", file: "faq", nav: "FAQ" },
  { path: "/changelog", file: "changelog", nav: "Changelog" },
  { path: "/privacy", file: "privacy", nav: "Privacy" },
];

/**
 * Works out the site's address and whether search engines may index this build.
 *
 * Vercel sets VERCEL_PROJECT_PRODUCTION_URL to the custom domain once one is attached, so a new
 * domain needs a redeploy but no code change. SITE_URL overrides it. Only production builds may be
 * indexed.
 */
export function resolveSite(env) {
  const host = env.VERCEL_PROJECT_PRODUCTION_URL;
  const url = new URL(
    env.SITE_URL ?? (host ? `https://${host}` : "http://localhost:4173"),
  );
  return { url: url.origin, indexable: env.VERCEL_ENV === "production" };
}
